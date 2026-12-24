"""LAN-only collector and daily summary. Requires Python 3.10+ and cryptography."""
import argparse
import datetime as dt
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

# The service runs under python -I, which omits the script directory.
if __package__:
    from . import replay
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import replay

ROOT = Path(os.getenv('YTTV_HOME', Path.home() / '.local/share/yttv'))
MODES = ['production', 'aggressive', 'conservative', 'adaptive']
FIELDS = ['watched', 'matches', 'flags'] + [
    m + suffix for m in MODES for suffix in ['Muted', 'Diff', 'Changes', 'Correct']
]


STATUS_FIELDS = ['manualHold','playerMuted','manualMs','corrections','softFlags','manualFlags']


ACTIVITY_FIELDS = ['activeTuning','activeMs'] + [
    m + suffix for m in MODES for suffix in ['ActiveMuted','ActiveDiff']
]


ALL_MODES = MODES + ['breakHold']
HOLD_FIELDS = ['bridged','delayed','delayMs'] + [
    'breakHold'+suffix for suffix in ('Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff')
]

EXTRA_MODES = ['legacy516', 'hold15', 'hold30']
MODES52 = ALL_MODES + EXTRA_MODES
FIELDS52 = [m + suffix for m in EXTRA_MODES
            for suffix in ('Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff')] + [
    m + suffix for m in ('hold15','hold30') for suffix in ('Bridged','Delayed','DelayMs')
]
MODES53 = ['legacy520' if m == 'hold15' else m for m in MODES52]
# Keep hold15 delay and bridge counters, now measured for production.
FIELDS53 = [k.replace('hold15','legacy520') if k.startswith('hold15') and
            k not in ('hold15Bridged','hold15Delayed','hold15DelayMs') else k for k in FIELDS52]
MODES541 = MODES53 + ['confirmedBreak']
FIELDS541 = FIELDS53 + ['confirmedBreak'+suffix for suffix in
                        ('Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff')]
MODES542 = MODES541 + ['adaptiveSports']
FIELDS542 = FIELDS541 + ['adaptiveSports'+suffix for suffix in
                        ('Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff')]
MODES543 = MODES542 + ['commentaryGuard']
FIELDS543 = FIELDS542 + ['shortMutes', 'shortAvoided'] + ['commentaryGuard'+suffix for suffix in
                        ('Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff')]
FIELDS546 = FIELDS543 + ['cutoutOffers', 'cutoutReady']
FIELDS547 = FIELDS546 + ['cutoutResumes', 'cutoutSkips']
FIELDS548 = FIELDS547 + ['cutoutPlayerReturns']
MODES55 = MODES543 + ['hold15']
MODE_SUFFIXES = ('Muted','Diff','Changes','Correct','ActiveMuted','ActiveDiff')
FIELDS55 = FIELDS548 + ['tntLive'] + ['hold15'+k for k in MODE_SUFFIXES]
MODES551 = MODES55 + ['adEvidence']
EVIDENCE_FIELDS = ['evidenceStarts','evidenceShort'] + ['adEvidence'+k for k in MODE_SUFFIXES]
FIELDS551 = FIELDS55 + EVIDENCE_FIELDS
MODES56 = MODES551 + ['breakStart']
START_FIELDS = ['startLive','startLearned','startPlayer','startRepeat','startShort'] + ['breakStart'+k for k in MODE_SUFFIXES]
FIELDS56 = FIELDS551 + START_FIELDS
CUTOUT_REASONS = {
    'manualHold': 'Manual mute was active',
    'automationOff': 'Automation was paused',
    'correctionMute': 'An ad correction controlled the mute',
    'unmuteOverride': 'Temporary unmute was active',
    'corrected': 'Show already corrected',
    'alreadyFlagged': 'Show already flagged',
    'nativeMuted': 'Player was already muted',
    'zeroVolume': 'Volume was zero',
    'lowVolume': 'Volume was already at or below the reduced level',
    'playerUnmuted': 'Player released the mute outside the script',
    'volumeChanged': 'Player volume changed outside the script',
    'controlLost': 'Script lost control of the mute',
    'alreadyOwned': 'Mute started before tracking began',
    'noOwnedMute': 'Script did not acquire the mute',
    'stillMuted': 'Player remained muted at release',
    'paused': 'Playback paused',
    'channelChanged': 'Channel changed',
    'unknownChannel': 'Could not confirm the channel',
    'watchChanged': 'Watch URL changed',
    'pageClosed': 'Playback page closed or left',
    'settingsReset': 'Detector settings or history reset',
    'resetTimeout': 'Player reset exceeded 2.5 seconds or clock changed',
    'timelineJump': 'Playback position jumped',
    'sampleGap': 'Gap between playback samples',
    'noSample': 'Missing or stale prediction',
    'duration': 'Invalid mute duration',
}
LABELS = {'commentaryGuard':'Commentary Guard', 'adaptiveSports':'Adaptive Sports', 'confirmedBreak':'Confirmed Break', 'legacy520':'v5.2.0', 'legacy516':'v5.1.6', 'hold15':'Break Hold 15s', 'hold30':'Break Hold 30s',
          'breakHold':'Break Hold', 'production':'Production'}

SPORTS_REASONS = {
    'SPORTS_WARMUP': 'Waiting for 12 rolling caption updates in 40 seconds',
    'SPORTS_TRACKING': 'Rolling captions established, watching for a change',
    'SPORTS_BREAK': 'Rolling updates stopped for over 10 seconds with two recent replacements',
    'SPORTS_RETURN': 'First rolling update after the break prediction',
    'SPORTS_LIMIT': 'Four-minute safety limit reached',
}
EVIDENCE_REASONS = {
    'AD_REPEAT': 'Recent commercial fingerprint match',
    'AD_TERMS': 'Recent strong commercial phrase',
    'AD_PAIR': 'Offer or contact details plus another sales cue within 8 seconds',
}
LABELS['adEvidence'] = 'Ad Evidence'
LABELS['breakStart'] = 'Break Start'
START_REASONS = {
    'START_PLAYER': 'Player interruption or visible ad controls',
    'START_REPEAT': 'Opening matched an earlier ad flag on this channel',
}
REASONS = {
    **START_REASONS,
    **EVIDENCE_REASONS,
    **SPORTS_REASONS,
    'COMMENTARY_GAP': 'Live commentary, ignoring caption loss alone for up to 10 seconds',
    'COMMENTARY_RETURN': 'Captions resumed without the production mute after a gap',
    'CONFIRMED_BREAK': 'User marked ad, waiting for explicit return or two specific program lines',
    'corroborated': 'Multiple program cues during lock',
    'CC_EXTENSION': 'Caption outage grace period',
    'HOLD_WAIT': 'Waiting for return confirmation',
    'HOLD_CONFIRMED': 'Two distinct program lines',
    'HOLD_TIMEOUT': 'Hold expired',
    'PLAYER_AD': 'Player marked an ad',
    'AD_LOCK': 'Ad lock still active',
    'CC_UNAVAILABLE': 'Captions unavailable',
    'returnFromBreak': 'Return phrase',
    'programAllow': 'Recognized program phrase',
    'correction': 'Previous correction',
    'anchorOrSpeaker': 'Anchor or speaker broke lock',
    'CONFIDENCE_HIGH': 'Score reached threshold',
    'PROGRAM_QUORUM_MET': 'Enough program votes',
    'CHECKING_RETURN': 'Holding mute pending return',
    'CHECKING_AD': 'Waiting for stronger ad evidence',
    'HYBRID_RELEASE': 'Hybrid delayed or released the Guarded mute',
    'HYBRID_HOLD': 'Waiting for a 4.5.2 release',
    'LOW_CONFIDENCE': 'Score below ad range',
}
SIGNALS = set("""domAdShowing hardPhrase breakCue brandDetected adContext ctaDetected offerDetected
urlOrPhone textFeatures caseShift imperativeVoice shortPunchyLines captionLoss captionGapReturn
captionBottomed testimonialAd programAllow returnFromBreak anchorName guestIntro segmentName
speakerMarker conversational correction mildGate""".split())


def validate_snapshot(s, stamp, channel='Unknown'):
    def number(v, lo, hi):
        return type(v) is int and lo <= v <= hi

    cutout = isinstance(s, dict) and s.get('kind') == 'cutout'
    fields = set('at kind expected reviewing hold player override age modes signals'.split())
    if isinstance(s, dict) and 'frame' in s:
        fields.add('frame')
        if (not replay.valid_ref(s['frame']) or not isinstance(s.get('modes'),dict) or
                set(s['modes'])!=set(MODES56) or 'liveMode' not in s):
            raise ValueError()
    if isinstance(s, dict) and 'liveMode' in s:
        fields.add('liveMode')
        if s['liveMode']=='hybrid':
            if channel!='CNBC':
                raise ValueError()
        elif s['liveMode']=='guarded':
            if channel not in ('CNBC','TNT'):
                raise ValueError()
        elif s['liveMode'] not in ('conservative','hold15','breakStart') or (s['liveMode']!='hold15' and channel!='TNT'):
            raise ValueError()
    if cutout:
        fields.update(('endedAt', 'durationMs', 'mutedMs'))
    if (not isinstance(s, dict) or
            set(s) != fields or
            not number(s['at'], stamp*1000, stamp*1000+999) or
            s['kind'] not in ('correction', 'flag', 'cutout') or s['expected'] not in ('ad', 'show') or
            type(s['reviewing']) is not bool or type(s['hold']) is not bool or
            not number(s['player'], -1, 1) or s['override'] not in ('manual','paused','unmute','mute','auto') or
            not number(s['age'], -1, 3000) or not isinstance(s['modes'], dict) or
            not isinstance(s['signals'], list) or len(s['signals']) > len(SIGNALS)):
        raise ValueError()
    if cutout:
        # The click time is separate from the historical prediction. Age is
        # measured at release, just before the new unmuted decision took effect.
        ms = s['mutedMs']
        if (s['expected'] != 'show' or s['hold'] or s['override'] != 'auto' or s['player'] == -1 or
                not number(s['endedAt'], s['at']-60000, s['at']) or
                not number(s['durationMs'], 1, 86400000) or not 0 <= s['age'] <= s['durationMs'] or
                set(s['modes']) not in (set(MODES543),set(MODES55),set(MODES551),set(MODES56)) or not isinstance(ms, dict) or set(ms) != set(s['modes']) or
                any(not number(v, 0, s['durationMs']) for v in ms.values()) or
                ms['production'] != s['durationMs']):
            raise ValueError()
    if s['age'] == -1:
        if s['modes'] or s['signals']:
            raise ValueError()
        return
    if 'liveMode' in s:
        live = s['liveMode']
        if live in ('guarded','hybrid'):
            if set(s['modes'])!=set(MODES56) or (cutout and ms['adEvidence']!=ms['production']):
                raise ValueError()
        elif (set(s['modes']) not in (set(MODES55),set(MODES551),set(MODES56)) or live not in s['modes'] or
                s['modes']['production'] != s['modes'][live] or
                (cutout and any(ms[n] != ms['production'] for n in (live,'adEvidence','breakStart') if n in ms))):
            raise ValueError()
    elif set(s['modes']) not in (set(MODES), set(ALL_MODES), set(MODES52), set(MODES53), set(MODES541), set(MODES542), set(MODES543)):
        raise ValueError()
    live_row = s['modes']['production']
    if s.get('liveMode') in ('guarded','hybrid'):
        base = s['modes']['conservative' if channel=='TNT' else 'hold15']
        conservative = s['modes']['conservative']
        if (not isinstance(conservative,dict) or not isinstance(live_row,dict) or
                any(live_row.get(k)!=conservative.get(k) for k in ('score','threshold'))):
            raise ValueError()
    else:
        base = s['modes']['conservative'] if s.get('liveMode')=='breakStart' else live_row
    if any(not isinstance(row,dict) or 'mute' not in row for row in (base,live_row)):
        raise ValueError()
    for name, m in s['modes'].items():
        if (not isinstance(m, dict) or set(m) != set('mute score threshold reason bonus lock votes'.split()) or
                type(m['mute']) is not bool or not number(m['score'], -1, 100) or
                not number(m['threshold'], 0, 100) or not isinstance(m['reason'], str) or
                m['reason'] not in REASONS or not number(m['lock'], 0, 240 if name == 'adaptiveSports' else 120) or
                not number(m['votes'], 0, 6) or not number(m['bonus'], 0, 20) or
                m['bonus'] not in (0, 20 if name == 'adaptive' else 0)):
            raise ValueError()
        if cutout and ((name == 'production' and not m['mute']) or
                       (m['mute'] and ms[name] < s['age']) or
                       (not m['mute'] and ms[name] > s['durationMs'] - s['age'])):
            raise ValueError()
        if m['reason'] in replay.HYBRID_REASONS and (
                s.get('liveMode')!='hybrid' or name not in ('production','adEvidence','confirmedBreak') or
                m!=live_row or m['mute']!=(m['reason']=='HYBRID_HOLD') or m['lock'] or m['votes']):
            raise ValueError()
        if (m['reason'] in SPORTS_REASONS) != (name == 'adaptiveSports'):
            raise ValueError()
        if name == 'adaptiveSports' and (m['threshold'] != 12 or not 0 <= m['score'] <= 41 or
                m['votes'] or m['mute'] != (m['reason'] == 'SPORTS_BREAK') or
                m['mute'] != bool(m['lock'])):
            raise ValueError()
        if m['reason'] in ('COMMENTARY_GAP', 'COMMENTARY_RETURN') and (
                name != 'commentaryGuard' or m['mute'] or m['lock'] or
                not s['modes']['hold15' if 'liveMode' in s else 'production']['mute']):
            raise ValueError()
        if m['reason'] == 'CONFIRMED_BREAK' and (
                name != 'confirmedBreak' or not m['mute'] or not 1 <= m['lock'] <= 90 or m['votes'] > 1):
            raise ValueError()
        if name == 'breakStart' and m != base:
            if (base['mute'] or m['reason'] not in START_REASONS or
                    (m['reason']=='START_PLAYER' and m['lock']!=0) or
                    (m['reason']=='START_REPEAT' and (channel=='Unknown' or not 1<=m['lock']<=12)) or
                    m != dict(base,mute=True,reason=m['reason'],lock=m['lock'],votes=0)):
                raise ValueError()
        elif m['reason'] in START_REASONS:
            # Ad Evidence and Confirmed Break can inherit a live start unchanged.
            if (s.get('liveMode') not in ('breakStart','guarded','hybrid') or
                    name not in ('production','adEvidence','confirmedBreak') or m != live_row or
                    not m['mute'] or m['votes'] or
                    (m['lock']!=0 if m['reason']=='START_PLAYER' else not 1<=m['lock']<=12)):
                raise ValueError()
        if m['reason'] in EVIDENCE_REASONS:
            if (name != 'adEvidence' or live_row['mute'] or not 1 <= m['lock'] <= 12 or
                    m != dict(live_row,mute=True,reason=m['reason'],lock=m['lock'],votes=0)):
                raise ValueError()
        elif name == 'adEvidence' and m != s['modes']['production']:
            raise ValueError()
    for pair in s['signals']:
        if (not isinstance(pair, list) or len(pair) != 2 or not isinstance(pair[0], str) or
                pair[0] not in SIGNALS or not number(pair[1], -100, 10000)):
            raise ValueError()


def flag_lines(s):
    when = dt.datetime.fromtimestamp(s['at']/1000).strftime('%H:%M:%S.%f')[:-3]
    player = {-1:'unknown', 0:'unmuted', 1:'muted'}[s['player']]
    status = 'active' if s['reviewing'] else 'passive'
    cutout = s['kind'] == 'cutout'
    label = 'Missed cutout' if cutout else s['kind']
    lines = ['', f"### {when} · {label} · labeled {s['expected']}", '']
    if cutout:
        ended = dt.datetime.fromtimestamp(s['endedAt']/1000).strftime('%H:%M:%S.%f')[:-3]
        lines += [f"Automatic mute lasted {s['durationMs']/1000:.3f}s · ended {ended} · "
                  f"flagged {(s['at']-s['endedAt'])/1000:.1f}s later",
                  "Only the last muted sample is labeled. Durations cover the entire mute."]
    moment = 'Before release' if cutout else 'Before feedback'
    lines.append(f"{moment} · {status} · player {player} · audio control {s['override']}")
    if s['age'] == -1:
        return lines + ['No recent playback decision. Excluded from comparisons.']
    lines += [f"Prediction age {s['age']} ms", '',
              '| Mode | Prediction | Matches label | Score / threshold | Why |',
              '|---|---|---|---|---|']
    if cutout:
        lines[-2] += ' Muted during interval (s) |'
        lines[-1] += '---|'
    for mode in s['modes']:
        m = s['modes'][mode]
        duration = f" {s['mutedMs'][mode]/1000:.3f} |" if cutout else ''
        if mode == 'production' and s.get('liveMode') == 'hybrid':
            mode = 'Production (Hybrid)'
        elif mode == 'production' and s.get('liveMode') == 'guarded':
            mode = 'Production (Guarded)'
        elif mode == 'production' and s.get('liveMode') == 'breakStart':
            mode = 'Production (TNT Break Start)'
        elif mode == 'production' and s.get('liveMode') == 'conservative':
            mode = 'Production (TNT Conservative)'
        elif mode == 'production' and 'legacy520' in s['modes']:
            mode = 'Production (15s)'
        elif mode != 'production':
            mode = LABELS.get(mode, mode)
        prediction = 'mute' if m['mute'] else 'play'
        match = 'yes' if m['mute'] == (s['expected'] == 'ad') else 'no'
        why = [REASONS[m['reason']]]
        if m['reason'] in SPORTS_REASONS:
            why.append('score counts rolling updates in the last 40s')
        if m['bonus']:
            why.append(f"fingerprint +{m['bonus']}")
        if m['lock']:
            why.append(f"lock {m['lock']}s")
        if m['reason'] == 'CONFIRMED_BREAK':
            why.append(f"{m['votes']}/2 return lines")
        elif m['votes']:
            why.append(f"program votes {m['votes']}")
        lines.append(f"| {mode} | {prediction} | {match} | {m['score']} / {m['threshold']} | {', '.join(why)} |{duration}")
    cues = ', '.join(f'{name} {weight:+}' for name, weight in s['signals'])
    return lines + ['', 'Production cues · ' + (cues or 'none')]


def source_id(address):
    """Group direct LAN uploads without retaining an address or exposing the pairing key."""
    if address is None:
        return 'unassigned'
    salt = (ROOT / 'source.key').read_bytes()
    return hmac.digest(salt, ipaddress.ip_address(address).packed, 'sha256').hex()[:16]


def source_labels():
    path = ROOT / 'sources.json'
    if not path.exists():
        return {}
    labels = json.loads(path.read_text())
    return {k: v for k, v in labels.items() if isinstance(v, str) and
            re.fullmatch(r'[A-Za-z0-9 ._-]{1,48}', v)}


CHANNELS = frozenset('Unknown|ABC|ABC News Live|ACC Network|AMC|Animal Planet|BBC America|BBC News|BET|Big Ten Network|Bloomberg TV|Bravo|CBS|CBS News|CBS Sports Network|CNBC|CNBC World|CNN|CNN International|Cartoon Network|Cheddar News|Comedy Central|Court TV|Discovery|Disney Channel|Disney Junior|Disney XD|E!|ESPN|ESPN2|ESPNews|ESPNU|ESPN Deportes|ESPN 4K|FOX|FOX 4K|FS1|FS2|FX|FXM|FXX|Food Network|Fox Business|Fox News|Fox Weather|Freeform|Golf Channel|HGTV|HLN|Hallmark Channel|ID|ION|MLB Network|MSNBC|MS NOW|MTV|MotorTrend|NBA TV|NBC|NBC 4K|NBC News NOW|NBC Sports|NFL Network|NFL RedZone|NHL Network|Nat Geo Wild|National Geographic|NewsNation|Nick Jr|Nickelodeon|OWN|Oxygen|PBS|PBS Kids|Paramount Network|SEC Network|SNY|SYFY|Smithsonian Channel|TBS|TCM|TLC|TNT|TV Land|Telemundo|Tennis Channel|The CW|The Weather Channel|Travel Channel|USA Network|Univision|VH1|We TV|truTV|beIN Sports|NFL Sunday Ticket'.split('|'))


def initialize():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    salt = ROOT / 'source.key'
    if not salt.exists():
        with salt.open('xb') as f:
            salt.chmod(0o600)
            f.write(secrets.token_bytes(32))
    key = ROOT / 'pairing.txt'
    if not key.exists():
        with key.open('x') as f:
            f.write(secrets.token_hex(32) + '\n')
    with sqlite3.connect(ROOT / 'stats.sqlite') as db:
        replay.initialize(db)
        db.execute('CREATE TABLE IF NOT EXISTS snapshots(id TEXT PRIMARY KEY, stamp INTEGER, payload TEXT)')
        db.execute('CREATE INDEX IF NOT EXISTS snapshot_time ON snapshots(stamp)')
        db.execute('CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, stamp INTEGER, metrics TEXT)')
        for table in ('batches', 'snapshots'):
            if 'channel' not in {row[1] for row in db.execute(f'PRAGMA table_info({table})')}:
                db.execute(f"ALTER TABLE {table} ADD COLUMN channel TEXT NOT NULL DEFAULT 'Unknown'")
            if 'source' not in {row[1] for row in db.execute(f'PRAGMA table_info({table})')}:
                db.execute(f"ALTER TABLE {table} ADD COLUMN source TEXT NOT NULL DEFAULT 'unassigned'")
        # Keep the existing metrics object numeric for earlier analysis tools.
        if 'cutout_skips' not in {row[1] for row in db.execute('PRAGMA table_info(batches)')}:
            db.execute("ALTER TABLE batches ADD COLUMN cutout_skips TEXT NOT NULL DEFAULT '[]'")


def hold_field(mode, key):
    return key if mode == 'breakHold' else mode + key[0].upper() + key[1:]


def accept(data, address=None):
    key = bytes.fromhex((ROOT / 'pairing.txt').read_text().strip())
    raw = AESGCM(key).decrypt(data[:12], data[12:], b'yttv-1')
    batch = json.loads(raw)
    if not isinstance(batch, dict):
        raise ValueError()
    channel = batch.pop('channel', 'Unknown')
    if not isinstance(channel, str) or channel not in CHANNELS:
        raise ValueError()
    if set(batch) not in ({'id','stamp','metrics'}, {'id','stamp','snapshot'}, {'id','stamp','trace'}):
        raise ValueError()
    uid, stamp, counts = batch['id'], batch['stamp'], batch.get('metrics')
    if not isinstance(uid, str) or not re.fullmatch('[a-f0-9]{32}', uid):
        raise ValueError()
    if type(stamp) is not int or not -60 <= time.time() - stamp <= 86400:
        raise ValueError()
    if 'trace' in batch:
        with sqlite3.connect(ROOT / 'stats.sqlite') as db:
            replay.accept(db,source_id(address),channel,stamp,batch['trace'])
        return uid
    if 'snapshot' in batch:
        validate_snapshot(batch['snapshot'], stamp, channel)
        with sqlite3.connect(ROOT / 'stats.sqlite') as db:
            db.execute('INSERT OR IGNORE INTO snapshots(id,stamp,payload,source,channel) VALUES(?,?,?,?,?)',
                       (uid, stamp, json.dumps(batch['snapshot']), source_id(address), channel))
        return uid
    if not isinstance(counts, dict) or set(counts) not in (set(FIELDS), set(FIELDS + STATUS_FIELDS),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS52),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS53),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS541),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS542),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS543),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS546),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS547),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS548),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS55),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS551),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS56),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS56 + ['guardedLive']),
            set(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS56 + ['hybridLive'])):
        raise ValueError()
    skips = counts.pop('cutoutSkips', [])
    if 'cutoutResumes' in counts:
        if not isinstance(skips, list) or len(skips) > 16:
            raise ValueError()
        for entry in skips:
            if not isinstance(entry, list) or len(entry) != 3:
                raise ValueError()
            at, duration, reason = entry
            if (type(at) is not int or not (stamp-86400)*1000 <= at <= stamp*1000+999 or
                    type(duration) is not int or not 0 <= duration <= 86400000 or
                    not isinstance(reason, str) or reason not in CUTOUT_REASONS):
                raise ValueError()
        counts['cutoutSkipped'] = len(skips)
    if any(type(v) is not int or not (-1 if k == 'playerMuted' else 0) <= v <= 86400000
           for k, v in counts.items()):
        raise ValueError()
    if 'manualHold' in counts:
        if (counts['manualHold'] not in (0,1) or counts['playerMuted'] not in (-1,0,1) or
                counts['manualMs'] > counts['watched'] or counts['manualFlags'] > counts['flags'] or
                counts['corrections'] + counts['softFlags'] != counts['flags']):
            raise ValueError()
    if 'cutoutReady' in counts:
        # Player releases can precede a detector transition by a whole upload.
        ordinary = counts['cutoutOffers'] - counts.get('cutoutPlayerReturns', 0)
        if counts['cutoutReady'] not in (0,1) or not 0 <= ordinary <= counts['productionChanges'] + counts.get('cutoutResumes',0):
            raise ValueError()
    modes = MODES52 if 'legacy516Muted' in counts else ALL_MODES if 'bridged' in counts else MODES
    if 'legacy520Muted' in counts:
        if 'commentaryGuardMuted' in counts:
            modes = MODES56 if 'startLive' in counts else MODES551 if 'adEvidenceMuted' in counts else MODES55 if 'tntLive' in counts else MODES543
            if not counts['shortAvoided'] <= counts['shortMutes'] <= counts['productionChanges']:
                raise ValueError()
        elif 'adaptiveSportsMuted' in counts:
            modes = MODES542
        else:
            modes = MODES541 if 'confirmedBreakMuted' in counts else MODES53
        independent = 'guardedLive' in counts or 'hybridLive' in counts
        if 'tntLive' in counts:
            if counts['tntLive'] not in (0,1) or (counts['tntLive'] and channel != 'TNT'):
                raise ValueError()
            live = 'conservative' if counts['tntLive'] else 'hold15'
            if 'startLive' in counts:
                if counts['startLive'] not in (0,1) or counts['startLive']>counts['tntLive'] or counts['startLearned']>counts['flags']:
                    raise ValueError()
                if counts['startLive']:
                    live = 'breakStart'
            if 'hybridLive' in counts and channel!='CNBC':
                raise ValueError()
            if independent:
                if (counts.get('guardedLive',counts.get('hybridLive'))!=1 or channel not in ('TNT','CNBC') or counts['startLive'] or
                        counts['tntLive']!=int(channel=='TNT')):
                    raise ValueError()
                live = 'production'
            if (counts['productionDiff'] or counts['productionActiveDiff'] or
                    any(counts['production'+k] != counts[live+k] for k in MODE_SUFFIXES)):
                raise ValueError()
        # Hold timers are nested. On TNT their disagreement is measured against
        # the independently running Conservative detector, which can release first.
        for prefix in ('', 'Active'):
            muted = prefix + 'Muted'
            diff = prefix + 'Diff'
            prod = counts['production'+muted]
            if 'confirmedBreak' in modes and counts['confirmedBreak'+muted] != prod + counts['confirmedBreak'+diff]:
                raise ValueError()
            if 'adEvidence' in modes and counts['adEvidence'+muted] != prod + counts['adEvidence'+diff]:
                raise ValueError()
            if independent:
                baseline = 'conservative' if counts['tntLive'] else 'hold15'
                if counts['breakStart'+muted] < counts[baseline+muted]:
                    raise ValueError()
            elif 'breakStart' in modes:
                # The overlay can only add time. On TNT live, Conservative is its baseline.
                baseline = 'conservative' if counts['startLive'] else 'production'
                delta = 'conservative' if counts['startLive'] else 'breakStart'
                if counts['breakStart'+muted] != counts[baseline+muted] + counts[delta+diff]:
                    raise ValueError()
            if counts['legacy520'+muted] > counts['breakHold'+muted]:
                raise ValueError()
            if counts.get('tntLive') or independent:
                if not counts['breakHold'+muted] <= counts['hold15'+muted] <= counts['hold30'+muted]:
                    raise ValueError()
                span = counts['activeMs' if prefix else 'watched']
                comparisons = ['legacy520','breakHold','hold15','hold30']
                if independent:
                    comparisons.extend(['conservative','breakStart'])
                for name in comparisons:
                    other = counts[name+muted]
                    if not abs(other-prod) <= counts[name+diff] <= min(other+prod,2*span-other-prod):
                        raise ValueError()
                continue
            for name in ('legacy520','breakHold','hold30'):
                delta = counts[name+muted] - prod
                if counts[name+diff] != (delta if name == 'hold30' else -delta):
                    raise ValueError()
    for mode, limit in [('breakHold',6000), ('hold15',15000), ('hold30',30000)]:
        delayed, delay_ms = [hold_field(mode, k) for k in ('delayed','delayMs')]
        if delayed not in counts:
            continue
        if counts[delay_ms] > counts[delayed] * (limit + 4000):
            raise ValueError()
        if 'legacy520' not in modes and (counts[mode+'Muted'] != counts['productionMuted'] + counts[mode+'Diff'] or
                counts[mode+'ActiveMuted'] != counts['productionActiveMuted'] + counts[mode+'ActiveDiff']):
            raise ValueError()
    if 'activeTuning' in counts:
        if counts['activeTuning'] not in (0,1) or counts['activeMs'] > counts['watched']:
            raise ValueError()
        for mode in modes:
            for suffix in ('Muted','Diff'):
                active = counts[mode+'Active'+suffix]
                rest = counts[mode+suffix] - active
                if active > counts['activeMs'] or not 0 <= rest <= counts['watched']-counts['activeMs']:
                    raise ValueError()
    for mode in modes:
        if (counts[mode+'Correct'] > counts['flags'] or
                max(counts[mode+'Muted'], counts[mode+'Diff']) > counts['watched']):
            raise ValueError()
    with sqlite3.connect(ROOT / 'stats.sqlite') as db:
        db.execute('INSERT OR IGNORE INTO batches(id,stamp,metrics,source,channel,cutout_skips) VALUES(?,?,?,?,?,?)',
                   (uid, stamp, json.dumps(counts), source_id(address), channel, json.dumps(skips)))
    return uid


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(4)

    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if self.path != '/v1' or not 28 <= size <= 8192:
                raise ValueError()
            uid = accept(bytes.fromhex(self.rfile.read(size).decode("ascii")), self.client_address[0])
        except (ValueError, TypeError, InvalidTag, TimeoutError, RecursionError):
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/plain')
        self.send_header('Content-Length', '32')
        self.end_headers()
        self.wfile.write(uid.encode())


class Server(HTTPServer):
    def verify_request(self, request, address):
        return ipaddress.ip_address(address[0]) in self.network


def backtest(start,end):
    with sqlite3.connect((ROOT / 'stats.sqlite').as_uri()+'?mode=ro',uri=True) as db:
        db.execute('BEGIN')
        return replay.report(db,int(start.timestamp()*1000),int(end.timestamp()*1000),source_labels())


def report(now=None):
    now = now or dt.datetime.now()
    end = now.replace(hour=2, minute=0, second=0, microsecond=0)
    if end > now:
        end -= dt.timedelta(days=1)
    start = end - dt.timedelta(days=1)
    labels = source_labels()
    batches, snapshots, chronological = {}, {}, []
    channel_batches, channel_flags = {}, {}
    skips = []
    with sqlite3.connect(ROOT / 'stats.sqlite') as db:
        for table, field in [('batches','metrics,cutout_skips'), ('snapshots','payload,NULL')]:
            for source, channel, row, skipped in db.execute(
                    f'SELECT source,channel,{field} FROM {table} WHERE stamp >= ? AND stamp < ? ORDER BY stamp, rowid',
                    (start.timestamp(), end.timestamp())):
                item = json.loads(row)
                if table == 'batches':
                    skips.extend((source,channel,event) for event in json.loads(skipped))
                    batches.setdefault(source, []).append(item)
                    channel_batches.setdefault(channel, []).append(item)
                    chronological.append(item)
                else:
                    snapshots.setdefault(source, []).append((channel,item))
                    channel_flags.setdefault(channel, []).append((source,item))
        db.execute('DELETE FROM snapshots WHERE stamp < ?', (time.time() - 31*86400,))
        db.execute('DELETE FROM batches WHERE stamp < ?', (time.time() - 31*86400,))
        db.execute('DELETE FROM traces WHERE end < ?', ((time.time() - 7*86400)*1000,))
    reports = ROOT / 'reports'
    reports.mkdir(exist_ok=True)
    title = f'# Auto-Mute · {start:%Y-%m-%d %H:%M} to {end:%Y-%m-%d %H:%M} local time'
    sources = sorted(batches.keys() | snapshots.keys())
    def label(source):
        return labels.get(source, 'Unassigned' if source == 'unassigned' else 'LAN ' + source[:8])
    def skip_rows(device=None, network=None):
        return [(label(src)+' · '+ch, event) for src,ch,event in skips
                if (device is None or device == src) and (network is None or network == ch)]
    out = [title, '', '## All sources', '',
           'Concurrent streams contribute separately. Status reflects the most recent upload.', '']
    for source in sources:
        name = label(source)
        rows = batches.get(source, [])
        flags = [(name+' · '+ch, snap) for ch,snap in snapshots.get(source, [])]
        detail = [title, '', f'## {name}', ''] + summarize(rows, flags, skip_rows(device=source))
        filename = f'{end.date()}-{source}.md'
        (reports / filename).write_text('\n'.join(detail) + '\n')
        out.append(f"- [{name}]({filename}) · {sum(r['watched'] for r in rows)/60000:.1f} min · "
                   f"{sum(r['flags'] for r in rows)} scored flags")
    out += ['', '## Channels across all devices', '',
            'Unknown includes older clients and periods without a recognized channel.', '']
    for channel in sorted(channel_batches.keys() | channel_flags.keys()):
        rows = channel_batches.get(channel, [])
        flags = [(label(src)+' · '+channel, snap) for src,snap in channel_flags.get(channel, [])]
        detail = [title, '', f'## {channel} · all devices', ''] + summarize(rows, flags, skip_rows(network=channel))
        slug = re.sub('[^a-z0-9]+', '-', channel.lower()).strip('-')
        filename = f'{end.date()}-channel-{slug}.md'
        (reports / filename).write_text('\n'.join(detail) + '\n')
        out.append(f"- [{channel}]({filename}) · {sum(r['watched'] for r in rows)/60000:.1f} min · "
                   f"{sum(r['flags'] for r in rows)} scored flags")
    out += ['', '## Combined playback', ''] + summarize(chronological,
                            [(label(src)+' · '+ch, snap) for src in sources for ch,snap in snapshots.get(src, [])],
                            skip_rows())
    out += [''] + backtest(start,end)
    content = '\n'.join(out) + '\n'
    for name in (f'{end.date()}.md', 'latest.md'):
        (reports / name).write_text(content)
    return content


def summarize(batches, snapshots, skips=()):
    totals = dict.fromkeys(FIELDS + STATUS_FIELDS + ACTIVITY_FIELDS + HOLD_FIELDS + FIELDS52 +
                           FIELDS546 + EVIDENCE_FIELDS + START_FIELDS + ['cutoutResumes','cutoutSkipped','cutoutPlayerReturns','tntLive','guardedLive','hybridLive'], 0)
    guarded_tnt, guarded_cnbc, hybrid_cnbc = [dict.fromkeys(totals,0) for _ in range(3)]
    start_live, start_off, start_standard = [dict.fromkeys(totals,0) for _ in range(3)]
    tnt_evidence = dict.fromkeys(totals, 0)
    standard_evidence = dict.fromkeys(totals, 0)
    tnt = dict.fromkeys(totals, 0)
    standard = dict.fromkeys(totals, 0)
    guarded = dict.fromkeys(totals, 0)
    sports = dict.fromkeys(totals, 0)
    confirmed = dict.fromkeys(totals, 0)
    promoted = dict.fromkeys(totals, 0)
    current = dict.fromkeys(totals, 0)
    paired = dict.fromkeys(totals, 0)
    covered = classified = 0
    activity_covered = 0
    last_active = None
    latest = None
    for counts in batches:
        if 'activeTuning' in counts:
            activity_covered += counts['watched']
            last_active = counts['activeTuning']
        if 'manualHold' in counts:
            covered += counts['watched']
            classified += counts['flags']
            latest = counts
        for field, value in counts.items():
            totals[field] += value
            if counts.get('hybridLive'):
                hybrid_cnbc[field] += value
            elif counts.get('guardedLive'):
                group = guarded_tnt if counts['tntLive'] else guarded_cnbc
                group[field] += value
            elif 'startLive' in counts:
                group = start_live if counts['startLive'] else start_off if counts['tntLive'] else start_standard
                group[field] += value
            elif 'adEvidenceMuted' in counts:
                group = tnt_evidence if counts['tntLive'] else standard_evidence
                group[field] += value
            elif 'tntLive' in counts:
                group = tnt if counts['tntLive'] else standard
                group[field] += value
            elif 'commentaryGuardMuted' in counts:
                guarded[field] += value
            elif 'adaptiveSportsMuted' in counts:
                sports[field] += value
            elif 'confirmedBreakMuted' in counts:
                confirmed[field] += value
            elif 'legacy520Muted' in counts:
                promoted[field] += value
            elif 'legacy516Muted' in counts:
                current[field] += value
            elif 'bridged' in counts:
                paired[field] += value
    out = []
    if not totals['watched']:
        out.append('No playback samples received. Check pairing if you watched during this period.')
    else:
        out.extend([f"Playback {totals['watched']/60000:.1f} min · Fingerprint matches {totals['matches']} · Flags {totals['flags']}", '',
                    '| Mode | Predicted mute (s) | Disagreement with production (s) | Matched flags | Changes |',
                    '|---|---:|---:|---:|---:|'])
        for m in MODES:
            out.append(f"| {m} | {totals[m+'Muted']/1000:.1f} | {totals[m+'Diff']/1000:.1f} | "
                       f"{totals[m+'Correct']}/{totals['flags']} | {totals[m+'Changes']} |")
        out += ['', 'Flags are selected corrections to production. Agreement on them cannot establish overall accuracy.',
                'Times are summed across sessions by batch end time. Manual audio changes are excluded from predictions.']
    # Keep viewer interventions visible even on earlier clients without traces.
    automatic = [s for _,s in snapshots if s['override']=='auto' and not s.get('hold')]
    if automatic:
        unmutes = sum(s['kind']=='correction' and s['expected']=='show' for s in automatic)
        mutes = sum(s['kind']=='correction' and s['expected']=='ad' for s in automatic)
        cutouts = sum(s['kind']=='cutout' for s in automatic)
        out.extend(['', '## High-priority viewer reports', '',
                    f"Unmute show {unmutes} · Mute ad {mutes} · Missed cutout {cutouts} · "
                    f"Flag only {len(automatic)-unmutes-mutes-cutouts}",
                    'Counts include earlier clients. Only flags linked to exact frames enter the backtest.'])
    if last_active is not None:
        out.extend(['', '## Tuning activity', '',
                    f"Last status · {'Tuning' if last_active else 'Passive'}",
                    f"Active {totals['activeMs']/60000:.2f} min · Passive {(activity_covered-totals['activeMs'])/60000:.2f} min · Unknown {(totals['watched']-activity_covered)/60000:.2f} min",
                    'Only explicit flags provide labels. Unflagged playback is never scored as correct.', '',
                    '| Mode | Predicted mute while active (s) | Disagreement while active (s) |',
                    '|---|---:|---:|'])
        for m in MODES:
            out.append(f"| {m} | {totals[m+'ActiveMuted']/1000:.1f} | {totals[m+'ActiveDiff']/1000:.1f} |")
    if any('cutoutReady' in row for row in batches):
        out.extend(['', '## Missed cutout availability', '',
                    f"Eligible automatic mutes on v5.4.6 or later · {totals['cutoutOffers']}",
                    "Each opportunity counts once, even if it spans uploads. Only submitted flags supply labels."])
    if any('cutoutPlayerReturns' in row for row in batches):
        out.append(f"v5.4.8 or later · Opportunities after the player restored audio {totals['cutoutPlayerReturns']} (included above)")
    if any('cutoutResumes' in row for row in batches):
        out.extend(['', f"v5.4.7 or later · Tracking recoveries {totals['cutoutResumes']} · "
                    f"Predictions without a cutout opportunity {totals['cutoutSkipped']}"])
        if skips:
            out.extend(['', '| End time | Device and channel | Predicted mute (s) | Why the button stayed gray |',
                        '|---|---|---:|---|'])
            for origin, (at,duration,reason) in sorted(skips, key=lambda item: item[1][0]):
                when = dt.datetime.fromtimestamp(at/1000).strftime('%H:%M:%S.%f')[:-3]
                out.append(f"| {when} | {origin} | {duration/1000:.3f} | {CUTOUT_REASONS[reason]} |")
    if paired['watched'] or paired['flags']:
        out.extend(['', '## Break Hold vs Production', '',
                    f"Same uploads only · {paired['watched']/60000:.1f} min · {paired['activeMs']/60000:.1f} min active",
                    f"Short gaps bridged {paired['bridged']} · Delayed releases {paired['delayed']} · Total release delay {paired['delayMs']/1000:.1f}s",
                    'A bridged gap means Production muted again before release. This does not verify commercial boundaries.',
                    '', '| Mode | Predicted mute (s) | Changes | Extra mute while active (s) | Matched flags |',
                    '|---|---:|---:|---:|---:|'])
        for m, label in [('production','Production'),('breakHold','Break Hold')]:
            matched = f"{paired[m+'Correct']}/{paired['flags']}" if paired['flags'] else 'None labeled'
            out.append(f"| {label} | {paired[m+'Muted']/1000:.1f} | {paired[m+'Changes']} | "
                       f"{paired[m+'ActiveDiff']/1000:.1f} | {matched} |")
    for version, data, mode_names in [('v5.2',current,MODES52), ('v5.3',promoted,MODES53),
                                      ('v5.4.1',confirmed,MODES541), ('v5.4.2',sports,MODES542),
                                      ('v5.4.3',guarded,MODES543), ('v5.5 · Break Hold 15s live',standard,MODES55),
                                      ('v5.5 · TNT Conservative live',tnt,MODES55),
                                      ('v5.5.1 · Break Hold 15s live',standard_evidence,MODES551),
                                      ('v5.5.1 · TNT Conservative live',tnt_evidence,MODES551),
                                      ('v5.6.0 · Break Hold 15s live',start_standard,MODES56),
                                      ('v5.6.0 · TNT Conservative live',start_off,MODES56),
                                      ('v5.6.0 · TNT Break Start live',start_live,MODES56),
                                      ('v5.9 · CNBC Hybrid live',hybrid_cnbc,MODES56),
                                      ('v5.8 · CNBC Guarded live',guarded_cnbc,MODES56),
                                      ('v5.8 · TNT Guarded live',guarded_tnt,MODES56)]:
        if not (data['watched'] or data['flags']):
            continue
        out.extend(['', f'## {version} comparison', '',
                    f"Same uploads only · {data['watched']/60000:.1f} min · {data['activeMs']/60000:.1f} min active",
                    '', '| Mode | Muted (s) | Disagreement (s) | Active disagreement (s) | Changes | Matched flags |',
                    '|---|---:|---:|---:|---:|---:|'])
        for m in mode_names:
            label = 'Production (15s)' if m == 'production' and 'legacy520' in mode_names else LABELS.get(m,m)
            if m == 'production' and data.get('hybridLive'):
                label = 'Production (Hybrid)'
            elif m == 'production' and data.get('guardedLive'):
                label = 'Production (Guarded)'
            elif m == 'production' and data is start_live:
                label = 'Production (TNT Break Start)'
            elif m == 'production' and (data is tnt or data is tnt_evidence or data is start_off):
                label = 'Production (TNT Conservative)'
            matched = f"{data[m+'Correct']}/{data['flags']}" if data['flags'] else 'None labeled'
            out.append(f"| {label} | {data[m+'Muted']/1000:.1f} | {data[m+'Diff']/1000:.1f} | "
                       f"{data[m+'ActiveDiff']/1000:.1f} | {data[m+'Changes']} | {matched} |")
        if 'breakStart' in mode_names:
            baseline = 'conservative' if data is start_live or data is guarded_tnt else 'hold15'
            extra = data['breakStartMuted'] - data[baseline+'Muted']
            out.extend(['', f"Break Start added {extra/1000:.1f}s of predicted mute time. "
                        f"Player indicators started {data['startPlayer']} extra intervals and repeated openings started {data['startRepeat']}. "
                        f"{data['startShort']} ended within 3 seconds. Learned {data['startLearned']} openings from flags.",
                        'The predictions exclude audio overrides. Only flags identify what was playing.'])
        if 'adEvidence' in mode_names:
            out.extend(['', f"Ad Evidence predicted {data['adEvidenceDiff']/1000:.1f}s of extra mute time. "
                        f"{data['evidenceStarts']} extra intervals started and {data['evidenceShort']} ended within 3 seconds.",
                        'Extra intervals include delayed releases. They are predictions and do not change playback.'])
        if 'commentaryGuard' in mode_names:
            out.extend(['', f"Production mutes of 3s or less · {data['shortMutes']} predicted · "
                        f"{data['shortAvoided']} entirely avoided by Commentary Guard. "
                        "Predictions only. Excludes interrupted or manually corrected intervals."])
        out.extend(['', '| Hold | Gaps bridged | Delayed releases | Total release delay (s) |',
                    '|---|---:|---:|---:|'])
        for seconds, mode in [(6,'breakHold'), (15,'hold15'), (30,'hold30')]:
            bridges, releases, delay = [data[hold_field(mode, key)] for key in ('bridged','delayed','delayMs')]
            out.append(f'| {seconds}s | {bridges} | {releases} | {delay/1000:.1f} |')
        out.append('Bridged gaps count a v5.2 re-mute during a hold. Delay is measured from v5.2 release. Only flags supply labels.')
    if latest is not None:
        held = 'on' if latest['manualHold'] else 'off'
        player = {-1:'unavailable', 0:'off', 1:'on'}[latest['playerMuted']]
        out.extend(['', '## Manual mute', '',
                    f"Last reporting sample · Script hold {held} · Player mute {player}",
                    f"Manual hold {totals['manualMs']/60000:.2f} min of {covered/60000:.2f} min with status data.",
                    f"Corrections {totals['corrections']} · Soft flags {totals['softFlags']} · Flags while held {totals['manualFlags']}"])
    if totals['watched'] > covered or totals['flags'] > classified:
        out.append(f"Older clients omitted mute status for {(totals['watched']-covered)/60000:.2f} min and flag types for {totals['flags']-classified} flags.")
    if snapshots:
        out.extend(['', '## Individual flags', '',
                    'Labels follow your feedback. Times use the click timestamp. Predictions precede the action.',
                    'Listed cues are from production. The v5.1.6 baseline scores independently. Thresholds, decision history and fingerprint bonuses can differ.'])
        for source, snapshot in sorted(snapshots, key=lambda item: item[1]['at']):
            lines = flag_lines(snapshot)
            lines[1] += ' · ' + source
            out.extend(lines)
    return out


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['init','serve','report','backtest'])
    parser.add_argument('--hours',type=float,default=24)
    parser.add_argument('--bind', default='127.0.0.1')
    args = parser.parse_args()
    if args.action == 'backtest':
        if not 0<args.hours<=168:
            parser.error('Choose a window of up to 168 hours')
        end=dt.datetime.now()
        print('\n'.join(backtest(end-dt.timedelta(hours=args.hours),end)))
        sys.exit(0)
    initialize()
    if args.action == 'report':
        print(report())
    elif args.action == 'serve':
        addr = ipaddress.IPv4Address(args.bind)
        if not addr.is_private or addr.is_unspecified:
            parser.error('Use a specific private interface')
        with Server((str(addr), 8769), Handler) as server:
            server.network = ipaddress.ip_network(f'{addr}/24', strict=False)
            server.serve_forever()
