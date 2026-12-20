"""Version 1 numeric decision traces. No captions or raw media are accepted."""
from collections import defaultdict
from itertools import product
from statistics import median
from datetime import datetime
import json
import re

SIGNALS = 'domAdShowing hardPhrase breakCue brandDetected adContext ctaDetected offerDetected urlOrPhone textFeatures caseShift imperativeVoice shortPunchyLines captionLoss captionGapReturn captionBottomed testimonialAd programAllow returnFromBreak anchorName guestIntro segmentName speakerMarker conversational correction mildGate'.split()
REASONS = 'START_PLAYER START_REPEAT corroborated CC_EXTENSION HOLD_WAIT HOLD_CONFIRMED HOLD_TIMEOUT PLAYER_AD AD_LOCK CC_UNAVAILABLE returnFromBreak programAllow correction anchorOrSpeaker CONFIDENCE_HIGH PROGRAM_QUORUM_MET CHECKING_RETURN CHECKING_AD LOW_CONFIDENCE'.split()
# Flags, in bit order, followed by the prediction mask in the userscript's modes order.
BITS = ('fresh newLine unavailable mild captions bottom playByPlay fingerprint manual paused '
        'unmuteOverride muteOverride active requestedMute startLive conservativeLive playerMarker').split()
MODES = ('production aggressive conservative adaptive breakHold legacy516 legacy520 hold30 '
         'confirmedBreak adaptiveSports commentaryGuard hold15 adEvidence breakStart').split()
MAX_GAP = 2500


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS traces(
        source TEXT NOT NULL, channel TEXT NOT NULL, sid TEXT NOT NULL, seq INTEGER NOT NULL,
        start INTEGER NOT NULL, end INTEGER NOT NULL, version INTEGER NOT NULL, frames TEXT NOT NULL,
        PRIMARY KEY(source,sid,seq)) WITHOUT ROWID""")
    db.execute('CREATE INDEX IF NOT EXISTS trace_time ON traces(end)')


def valid_ref(ref):
    return (type(ref) is list and len(ref)==3 and type(ref[0]) is str and
            re.fullmatch('[0-9a-f]{16}', ref[0]) is not None and
            type(ref[1]) is int and 0<=ref[1]<2**31 and type(ref[2]) is int and 0<=ref[2]<128)


def accept(db, source, channel, stamp, packet):
    if type(packet) is not dict or set(packet) != {'v','sid','seq','start','rows'}:
        raise ValueError()
    sid,seq,start,rows = (packet[k] for k in ('sid','seq','start','rows'))
    if (type(packet['v']) is not int or packet['v']!=1 or not valid_ref([sid,seq,0]) or
            type(start) is not int or type(rows) is not list or not 1<=len(rows)<=128):
        raise ValueError()
    # Offset, flags, score, live threshold, caption gap, lock, votes, rolling
    # caption count, production reason, predictions, then (signal ID, weight).
    limits=(60000,131071,100,100,60000,120,6,41,len(REASONS)-1,(1<<len(MODES))-1)
    prev=0
    for i,row in enumerate(rows):
        if (type(row) is not list or not 10<=len(row)<=10+2*len(SIGNALS) or len(row)%2 or
                any(type(v) is not int for v in row) or
                any(not 0<=v<=limit for v,limit in zip(row,limits)) or
                (i==0 and row[0]!=0) or not 0<=row[0]-prev<=MAX_GAP):
            raise ValueError()
        ids=row[10::2]
        live=(row[1]>>14)&3
        live_index=(11,13,2)[live] if live<3 else None
        if (live_index is None or (live and channel!='TNT') or
                row[9]&1 != (row[9]>>live_index)&1 or
                len(ids)!=len(set(ids)) or any(not 0<=n<len(SIGNALS) for n in ids) or
                any(not -100<=w<=10000 for w in row[11::2])):
            raise ValueError()
        prev=row[0]
    end=start+prev
    if end//1000!=stamp:
        raise ValueError()
    db.execute('INSERT OR IGNORE INTO traces VALUES(?,?,?,?,?,?,?,?)',
               (source,channel,sid,seq,start,end,1,json.dumps(rows,separators=(',',':'))))


# Offline hypotheses use observed signal weights, never recorded mute decisions,
# post-click locks or the flag label as an input. These are not exact reruns of
# the browser scorer. Some weights themselves depend on prior detector state.
GRID=list(product((60,65,70,75),(0,900),(0,6000,15000,30000),('score','supported')))


def evidence(row):
    signals={SIGNALS[i]:w for i,w in zip(row[10::2],row[11::2]) if SIGNALS[i]!='correction'}
    flags=row[1]
    direct='domAdShowing' in signals or bool(flags&65536)
    explicit='hardPhrase' in signals or 'breakCue' in signals
    sale=('urlOrPhone' in signals and
          ('ctaDetected' in signals or 'offerDetected' in signals or 'adContext' in signals))
    support=sale or any(k in signals for k in ('brandDetected','offerDetected','ctaDetected','adContext','urlOrPhone'))
    program='returnFromBreak' in signals or (flags&64 and flags&1 and not support)
    score=50+sum(signals.values())
    if flags&4:
        score=-1
    return direct,explicit,sale,support,program,score


# Prediction bit order is part of wire format 1. Never use the manual hold
# or the requested audio state as a detector prediction.
MODE_NAMES = ('Recorded live detector', 'Aggressive', 'Conservative', 'Adaptive',
              'Break Hold 6s', 'Legacy 5.1.6', 'Legacy 5.2.0', 'Break Hold 30s',
              'Confirmed Break', 'Adaptive Sports', 'Commentary Guard',
              'Break Hold 15s', 'Ad Evidence', 'Break Start')


class Timing:
    """Integrate detector decisions over [time, next time) inside one stream."""
    def __init__(self):
        self.spans = self.partial = self.ad_ms = self.covered_ms = 0
        self.already = self.interrupted = self.reopens = self.leak_ms = 0
        self.entries, self.releases, self.censored = [], [], []
        self.false_count = 0
        self.false_lengths = []
        self._clear()

    def _clear(self):
        self.pending = self.last = self.start = self.wait = None
        self.marked = self.muted = self.flagged = False
        self.mute_start = None

    def observe(self, at, marked, muted, show=False):
        # Consecutive observations can share a millisecond. Only the final
        # decision at that time owns the following interval.
        if self.pending:
            if self.pending[0] != at:
                self._event(*self.pending)
            else:
                show = show or self.pending[3]
        self.pending = (at, marked, muted, show)

    def finish(self, at):
        if self.pending:
            self._event(*self.pending)
        if self.marked:
            self.partial += 1
        if self.wait is not None:
            self.censored.append(at - self.wait)
        self._clear()

    def _event(self, at, marked, muted, show):
        # A marked interval is eligible only with observed edges on both
        # sides. Accumulate locally until the closing edge is established.
        if self.start is not None:
            duration = at - self.last
            if self.muted:
                if self.first is None:
                    self.first = self.last
                self.covered += duration
            elif self.first is not None:
                self.leak += duration
            if not marked:
                self.spans += 1
                self.ad_ms += at - self.start
                self.covered_ms += self.covered
                if self.first is not None:
                    self.entries.append(self.first - self.start)
                    self.already += self.pre_muted
                    self.interrupted += self.leak > 0
                    self.reopens += self.gaps
                    self.leak_ms += self.leak
                    if self.muted:
                        self.wait = at
                self.start = None
            elif self.muted and not muted:
                self.gaps += 1
        elif self.marked and not marked:
            self.partial += 1
        if self.wait is not None:
            # A later ad marker cannot establish a program return.
            if marked or not muted:
                (self.censored if marked else self.releases).append(at - self.wait)
                self.wait = None
        if marked and not self.marked and self.last is not None:
            self.start = at
            self.first = None
            self.pre_muted = self.muted and muted
            self.covered = self.leak = self.gaps = 0

        # Show flags are point labels. Count the surrounding prediction once,
        # even if the viewer flags it twice. Do not impute a show boundary.
        if muted and not self.muted:
            self.mute_start = at if self.last is not None else None
            self.flagged = False
        if muted and show and not self.flagged:
            self.false_count += 1
            self.flagged = True
        if self.muted and not muted and self.flagged and self.mute_start is not None:
            self.false_lengths.append(at - self.mute_start)
        self.last, self.marked, self.muted = at, marked, muted


class Run:
    def __init__(self, config=None, mode=0):
        self.mode=mode
        self.timing=Timing()
        self.config=config
        self.muted_ms=self.short=self.starts=0
        self.labels=[]
        self.reset()

    def reset(self):
        self.since=self.first=self.until=None
        self.on=False

    def step(self, at, dt, signals, live, label):
        if self.on:
            self.muted_ms+=dt
        if self.config is None:
            on=live
        else:
            threshold,dwell,hold,gate=self.config
            direct,explicit,sale,support,program,score=signals
            if direct or explicit or sale:
                on=True
                self.first=None
                self.until=at+hold
            elif program:
                on=False
                self.first=self.until=None
            elif score>=threshold and (gate=='score' or support):
                if self.first is None:
                    self.first=at
                on=at-self.first>=dwell or (self.until is not None and at<self.until)
                if at-self.first>=dwell:
                    self.until=at+hold
            else:
                self.first=None
                on=self.until is not None and at<self.until
        if on and not self.on:
            self.starts+=1
            self.since=at
        elif self.on and not on and 0<at-self.since<=3000:
            self.short+=1
        self.on=on
        if label is not None:
            self.labels.append((at,label,on==label))

    def name(self):
        if not self.config:
            return MODE_NAMES[self.mode]
        threshold,dwell,hold,gate=self.config
        return f'{gate} · {threshold} · {dwell/1000:g}s · {hold/1000:g}s'

    def results(self, lo=0, hi=2**63):
        counts=[0,0,0,0]
        for at,ad,correct in self.labels:
            if lo<=at<hi:
                i=0 if ad else 2
                counts[i]+=int(correct)
                counts[i+1]+=1
        return counts


def compare(db,source,channel,lo,hi,*,include_modes=False):
    # Index explicit labels by the exact pre-feedback frame. Late cutout clicks
    # reference the earlier muted sample, including across packet boundaries.
    labels=defaultdict(list)
    for raw, in db.execute('SELECT payload FROM snapshots WHERE source=? AND channel=? AND stamp BETWEEN ? AND ?',
                           (source,channel,lo//1000,hi//1000+64)):
        f=json.loads(raw)
        if 'frame' not in f or f['age']<0 or f['override'] not in ('auto','manual'):
            continue
        at=f.get('endedAt',f['at'])-f['age']
        if lo<=at<hi:
            labels[tuple(f['frame'])].append((at,f['expected']=='ad',f['modes']['production']['mute']))
    runs=[Run()]+[Run(c) for c in GRID]
    if include_modes:
        runs.extend(Run(mode=i) for i in range(1,len(MODES)))
    last=None
    first_at=last_at=None
    samples=span=segments=manual=active=0
    for sid,seq,start,raw in db.execute(
            'SELECT sid,seq,start,frames FROM traces WHERE source=? AND channel=? AND end>=? AND start<? ORDER BY sid,seq',
            (source,channel,lo,hi)):
        for i,row in enumerate(json.loads(raw)):
            at=start+row[0]
            if not lo<=at<hi:
                continue
            if first_at is None or at<first_at:
                first_at=at
            if last_at is None or at>last_at:
                last_at=at
            live=bool(row[9]&1)
            dt=at-last[2] if last else 0
            if not last or last[:2]!=(sid,seq if i else seq-1) or not 0<=dt<=MAX_GAP:
                segments+=1
                dt=0
                for r in runs:
                    if last:
                        r.timing.finish(last[2])
                    r.reset()
                last_marker=None
            if dt:
                span+=dt
                if last[3]&256:
                    manual+=dt
                if last[3]&4096:
                    active+=dt
            last=(sid,seq,at,row[1])
            samples+=1
            marks=set(labels.get((sid,seq,i),()))
            label=None
            if len(marks)==1:
                t,ad,muted=next(iter(marks))
                if t==at and muted==live:
                    label=ad
            inputs=evidence(row)
            marked=inputs[0]
            edge=marked!=last_marker
            for r in runs:
                before=r.on
                prediction=bool(row[9] & (1 << r.mode)) if r.mode else live
                r.step(at,dt,inputs,prediction,label)
                if edge or before!=r.on or label is False:
                    r.timing.observe(at,marked,r.on,label is False)
            last_marker=marked
    if last:
        for r in runs:
            r.timing.finish(last[2])
    return runs,dict(samples=samples,span=span,segments=segments,manual=manual,active=active,
                     first_at=first_at,last_at=last_at,unlinked=len(labels)-len(runs[0].labels))


def seconds(values):
    if not values:
        return '—'
    return f'{median(values)/1000:.3f} / {max(values)/1000:.3f}'


def timing_row(run):
    t=run.timing
    num=len(t.entries)
    detected=f'{num}/{t.spans}' if t.spans else '—'
    if t.already:
        detected+=f' ({t.already} already muted)'
    coverage='—'
    if t.ad_ms:
        # Avoid rounding a partially covered interval up to 100%.
        percent=t.covered_ms*1000//t.ad_ms/10
        coverage=f'{percent:.1f}% ({t.covered_ms/1000:.3f}s)'
    gaps='—' if not num else f'{t.interrupted}/{num} · {t.reopens} · {t.leak_ms/1000:.3f}s'
    release=seconds(t.releases)
    if t.releases:
        release+=f' (n={len(t.releases)})'
    if t.censored:
        release=(release+' · ' if t.releases else '')+f'{len(t.censored)} open · ≥{max(t.censored)/1000:.3f}s longest'
    _,_,played,shows=run.results()
    false='—'
    if shows:
        false=f'{shows-played}/{shows} flags · {t.false_count} mute'+('' if t.false_count==1 else 's')
        if t.false_lengths:
            false+=f' · {seconds(t.false_lengths)}s'
        if t.false_count>len(t.false_lengths):
            false+=f' · {t.false_count-len(t.false_lengths)} incomplete'
    return (f'| {run.name()} | {detected} | {seconds(t.entries)} | {coverage} | '
            f'{gaps} | {release} | {false} |')


def timing_table(runs):
    t=runs[0].timing
    lines=['','#### Commercial timing and show interruptions','',
           f'Complete player-marked intervals · {t.spans} ({t.ad_ms/1000:.3f}s). '
           f'Partial intervals excluded · {t.partial}. Times show median / maximum in seconds. '
           'A dash means no eligible observation.','',
           '| Detector | Detected | First mute (s) | Marked time muted | Early returns | Release (s) | False mutes at show flags |',
           '|---|---:|---:|---:|---:|---:|---:|']
    lines.extend(timing_row(r) for r in runs)
    return lines


def summary(runs,stats):
    live=runs[0]
    samples=stats['samples']
    lines=[f"{samples:,} decisions · {stats['span']/60000:.1f} min in {stats['segments']} continuous segments · "
           f"{stats['manual']/60000:.1f} min manually muted · {stats['active']/60000:.1f} min active tuning",
           f"{len(live.labels)} linked flag moments · {stats['unlinked']} unavailable or ambiguous references"]
    if stats.get('first_at') is not None:
        def local(ms):
            return datetime.fromtimestamp(ms/1000).strftime('%Y-%m-%d %H:%M:%S')
        lines.insert(0,f"Observed from {local(stats['first_at'])} to {local(stats['last_at'])} local time.")
    recorded=[r for r in runs if r.config is None]
    simulated=[r for r in runs if r.config is not None]
    lines+=timing_table(recorded+simulated)
    lines+=['','#### Flag accuracy and predicted mute totals','']
    times=sorted(t for t,_,_ in live.labels)
    # Reserve later observations for checking the choice. Leave a two-minute
    # gap so adjacent corrections from one break do not dominate both sides.
    split=times[len(times)*2//3] if times else 0
    stop=split-120000
    def enough(result):
        return result[1]>=2 and result[3]>=2
    held_out=enough(live.results(hi=stop)) and enough(live.results(lo=split))
    end=stop if held_out else 2**63
    def rank(r):
        a,n,s,m=r.results(hi=end)
        return -(a/max(1,n)+s/max(1,m))/2
    a,n,s,m=live.results(hi=end)
    if not n or not m:
        lines+=['No ranking yet. Both ad and show labels are needed.']
    elif held_out:
        lines+=['Ranked on earlier labels. Later labels are held out with a two-minute gap.']
    else:
        lines+=['Exploratory only. Too few separated ad and show labels for a later check.']
    lines+=['','| Entry rule · score · wait · hold | Ad flags caught | Show flags audible | Later ads | Later shows | Mute (s) | Starts | ≤3s |',
            '|---|---:|---:|---:|---:|---:|---:|---:|']
    def rate(a,n):
        return f'{a}/{n}' if n else '—'
    candidates=sorted(simulated,key=rank) if n and m else simulated
    for r in recorded+candidates:
        a,n,s,m=r.results(hi=end)
        b,k,p,q=r.results(lo=split) if held_out else [0]*4
        lines.append(f'| {r.name()} | {rate(a,n)} | {rate(s,m)} | {rate(b,k)} | {rate(p,q)} | '
                     f'{r.muted_ms/1000:.1f} | {r.starts} | {r.short} |')
    return lines


def report(db,lo,hi,labels):
    lines=['## Offline backtest', '',
           f'{len(MODES)} recorded modes and {len(GRID)} simulated rules per device and channel. '
           'These are predictions, even during a manual mute. The live row includes effects of earlier corrections. '
           'Simulations never use labels as inputs. Recorded signal weights can retain effects of earlier browser state.',
           'Only explicit labels are scored. Flags select difficult moments and cannot measure overall accuracy. '
           'Mute durations, starts and completed short intervals describe all observed playback, including passive time.',
           'Ranking weights the ad and show match rates equally. Ties retain grid order. No changes are applied.',
           '', '### Reading the timing results','',
           '- **Detection and first mute** use complete player ad markers, which can cover only part of a commercial. '
           'A hit needs positive muted time. A zero means muted on the first marked sample, including existing mutes. '
           'Misses have no entry latency.',
           '- **Coverage** weights marked time by duration. **Early returns** show affected hits / hits, '
           'reopenings and audible seconds after the first mute. Markers also feed some detectors, '
           'so this cannot measure unmarked ads or independent accuracy.',
           '- **Release** measures time from marker end to the first play prediction for hits still muted at the boundary. '
           'A new marker, data gap or recording end leaves an open lower bound, excluded from the median and maximum. '
           'The actual program may resume later than the marker ends.',
           '- **False mutes** show muted show flags / linked show flags, distinct mute episodes touching those flags, '
           'and median / maximum full episode lengths when both ends are observed. Only the flagged moment '
           'is confirmed as show. Unmarked time is unknown.']
    pairs=db.execute('SELECT DISTINCT source,channel FROM traces WHERE end>=? AND start<? ORDER BY source,channel',
                     (lo,hi)).fetchall()
    for source,channel in pairs:
        name=labels.get(source,'LAN '+source[:8])
        lines+=['',f'### {name} · {channel}','']
        lines+=summary(*compare(db,source,channel,lo,hi,include_modes=True))
    if not pairs:
        lines+=['','No decision traces received in this period.']
    return lines
