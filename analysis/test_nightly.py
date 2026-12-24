import datetime as dt
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import nightly


class Nightly(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = patch.object(nightly, 'ROOT', Path(folder.name))
        root.start()
        self.addCleanup(root.stop)
        nightly.initialize()
        self.key = bytes.fromhex((nightly.ROOT/'pairing.txt').read_text())
        self.metrics = dict.fromkeys(nightly.FIELDS, 0)
        self.metrics.update(watched=60000, matches=3, aggressiveDiff=1500)
        self.stamp = int(time.time())

    def packet(self):
        iv = os.urandom(12)
        msg = dict(id='a'*32, stamp=self.stamp, metrics=self.metrics)
        return iv + AESGCM(self.key).encrypt(iv, json.dumps(msg).encode(), b'yttv-1')

    def replay_packet(self,trace,uid='1',channel='TNT'):
        iv=os.urandom(12)
        msg=dict(id=uid*32,stamp=self.stamp,channel=channel,trace=trace)
        return iv+AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1')

    def trace(self):
        # Offset, input flags, score, threshold, gap, lock, votes, rolls, reason, predictions, cues.
        return dict(v=1,sid='e'*16,seq=0,start=self.stamp*1000-1000,
                    rows=[[0,17,60,65,0,0,0,5,17,0,14,10],
                          [1100,17,60,65,0,0,0,6,17,0,14,10]])

    def test_hybrid_requires_cnbc_and_separates_guarded_bit(self):
        trace=self.trace() | dict(v=3)
        for row in trace['rows']:
            row[1] |= 3<<14
            row[8] = len(nightly.replay.REASONS)
            row[9] = 1<<14
        for channel,v in [('TNT',3),('CNBC',2),('ABC',3)]:
            with self.assertRaises(ValueError):
                nightly.accept(self.replay_packet(trace | dict(v=v),channel=channel))
        nightly.accept(self.replay_packet(trace,channel='CNBC'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            runs,stats=nightly.replay.compare(db,'unassigned','CNBC',0,self.stamp*1000+999,
                                              include_modes=True,version=3)
            self.assertEqual(stats['samples'],2)
            self.assertEqual(runs[0].muted_ms,0)
            self.assertEqual(next(r for r in runs if r.name()=='Guarded 5.8.0').muted_ms,1100)
            text=' '.join(nightly.replay.report(db,0,self.stamp*1000+999,{}))
            self.assertIn('CNBC · Hybrid live',text)
            self.assertIn('Guarded 5.8.0',text)

    def test_hybrid_591_probes_and_original_hybrid_are_separate(self):
        trace=self.trace() | dict(v=4)
        for row in trace['rows']:
            row[1] |= (3<<14)|(1<<18)|(1<<22)
            row[9] = 1<<15
        for channel,v in [('TNT',4),('CNBC',3),('CNBC',5)]:
            with self.assertRaises(ValueError):
                nightly.accept(self.replay_packet(trace | dict(v=v),channel=channel))
        nightly.accept(self.replay_packet(trace,channel='CNBC'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            runs,stats=nightly.replay.compare(db,'unassigned','CNBC',0,self.stamp*1000+999,
                                              include_modes=True,version=4)
            self.assertEqual(stats['probes'],[2,0,0,0,2,0])
            self.assertEqual(runs[0].muted_ms,0)
            self.assertEqual(next(r for r in runs if r.name()=='Hybrid 5.9.0').muted_ms,1100)
            self.assertEqual(next(r for r in runs if r.name()=='Guarded 5.8.0').muted_ms,0)
            text=' '.join(nightly.replay.report(db,0,self.stamp*1000+999,{}))
            self.assertIn('CNBC · Hybrid 5.9.1 live',text)
            self.assertIn('player root 100.0%',text)

    def test_guarded_traces_do_not_mix_with_earlier_production(self):
        old=self.trace()
        nightly.accept(self.replay_packet(old))
        new=self.trace() | dict(v=2,sid='f'*16)
        for r in new['rows']:
            r[1] |= 3<<14
            r[9] = 1  # Only production mutes.
        for bad,ch in [(new,'ABC'),(new|dict(v=1),'TNT'),(old|dict(v=2),'TNT')]:
            with self.assertRaises(ValueError):
                nightly.accept(self.replay_packet(bad,'2',ch))
        nightly.accept(self.replay_packet(new,'2'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            for v,muted in [(1,0),(2,1100)]:
                runs,stats=nightly.replay.compare(db,'unassigned','TNT',0,self.stamp*1000+999,version=v)
                self.assertEqual(stats['samples'],2)
                self.assertEqual(runs[0].muted_ms,muted)
            text='\n'.join(nightly.replay.report(db,0,self.stamp*1000+999,{}))
            self.assertIn('TNT · Guarded live',text)
            self.assertEqual(text.count('#### Commercial timing'),2)

    def test_guarded_snapshots_and_telemetry_allow_independent_baselines(self):
        f=self.example_flag()
        f.update(liveMode='guarded',hold=False,player=0,override='auto')
        for name in nightly.MODES56:
            f['modes'].setdefault(name,dict(f['modes']['production']))
        f['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING',threshold=12,score=25)
        for name in ('production','adEvidence','confirmedBreak'):
            f['modes'][name].update(mute=True,reason='START_PLAYER')
        for ch in ('CNBC','TNT'):
            nightly.validate_snapshot(f,self.stamp,ch)
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'ABC')
        with patch.dict(f['modes']['production'],lock=3),self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'CNBC')
        self.assertIn('Production (Guarded)',' '.join(nightly.flag_lines(f)))
        fields=nightly.FIELDS+nightly.STATUS_FIELDS+nightly.ACTIVITY_FIELDS+nightly.HOLD_FIELDS+nightly.FIELDS56
        metrics=dict.fromkeys(fields,0)
        metrics.update(guardedLive=1,watched=60000,cutoutSkips=[],hold15Muted=2000,hold15Diff=2000,
                       hold30Muted=2000,hold30Diff=2000,breakStartMuted=2000,breakStartDiff=2000)
        def submit(m,ch='CNBC',uid='a'):
            iv=os.urandom(12)
            msg=dict(id=uid*32,stamp=self.stamp,channel=ch,metrics=m)
            nightly.accept(iv+AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1'))
        for bad in [dict(tntLive=1),dict(startLive=1),dict(guardedLive=0),dict(hold15Diff=0),
                    dict(breakStartMuted=0),dict(productionDiff=2)]:
            with self.assertRaises(ValueError):
                submit(metrics|bad)
        with patch.dict(f,liveMode='hybrid'):
            nightly.validate_snapshot(f,self.stamp,'CNBC')
            with self.assertRaises(ValueError):
                nightly.validate_snapshot(f,self.stamp,'TNT')
            self.assertIn('Production (Hybrid)',' '.join(nightly.flag_lines(f)))
        h=dict(metrics,hybridLive=1)
        del h['guardedLive']
        with self.assertRaises(ValueError):
            submit(h|dict(tntLive=1),'TNT')
        submit(h,'CNBC','c')
        submit(metrics)
        submit(metrics|dict(tntLive=1),'TNT','b')
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            batches=[json.loads(r) for r, in db.execute('SELECT metrics FROM batches')]
        out='\n'.join(nightly.summarize(batches,[]))
        self.assertIn('v5.9 · CNBC Hybrid live',out)
        self.assertIn('v5.8 · CNBC Guarded live',out)
        self.assertIn('v5.8 · TNT Guarded live',out)

    def test_native_unmute_is_high_priority_but_never_a_label(self):
        trace=self.trace()
        row=trace['rows'][1]
        row[1]|=1<<17
        with self.assertRaises(ValueError):
            nightly.accept(self.replay_packet(trace))
        row[1]|=1<<10
        nightly.accept(self.replay_packet(trace))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            runs,stats=nightly.replay.compare(db,'unassigned','TNT',0,self.stamp*1000+999)
            self.assertFalse(runs[0].labels)
            text='\n'.join(nightly.replay.viewer_review(runs,stats))
            self.assertIn('| High |',text)
            self.assertIn('Native unmute',text)
            self.assertIn('| Recorded live detector | — | — | — |',text)

    def test_strict_replay_packets_and_duplicate_delivery(self):
        t=self.trace()
        for bad in [dict(v=2),dict(sid='private caption'),dict(seq=-1),dict(start=0),dict(rows=[]),
                    dict(text='private'),dict(rows=t['rows']*65),dict(rows=[t['rows'][0]+[14,10]]),
                    dict(rows=[t['rows'][0]+[99,1]]),dict(rows=[t['rows'][0]+[3,False]]),
                    dict(rows=[t['rows'][0]+[3,'example.com']]),dict(rows=[t['rows'][0]+[2]]),
                    dict(rows=[t['rows'][0],[4000]+t['rows'][1][1:]])]:
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                nightly.accept(self.replay_packet(t|bad))
        for _ in range(2):
            nightly.accept(self.replay_packet(t))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            self.assertEqual(db.execute('SELECT count(*) FROM traces').fetchone()[0],1)
            db.execute('UPDATE traces SET end=0')
        nightly.report()
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            self.assertEqual(db.execute('SELECT count(*) FROM traces').fetchone()[0],0)

    def test_replay_uses_precise_pre_feedback_sample_and_never_treats_silence_as_a_label(self):
        trace=self.trace()
        f=self.example_flag()
        f.update(liveMode='hold15',frame=[trace['sid'],0,1],age=23,override='auto',hold=False)
        for name in nightly.MODES56:
            f['modes'].setdefault(name,dict(f['modes']['production']))
        f['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING',threshold=12,score=24)
        for bad in [[trace['sid'],0,128],['bad',0,1],[trace['sid'],False,0]]:
            with self.assertRaises(ValueError):
                nightly.accept(self.flag_packet(f|dict(frame=bad)))
        nightly.accept(self.flag_packet(f))
        nightly.accept(self.replay_packet(trace,channel='Unknown'))
        lo=trace['start']
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            def compare():
                return nightly.replay.compare(db,'unassigned','Unknown',lo,lo+5000)
            runs,stats=compare()
            self.assertEqual(stats['samples'],2)
            self.assertEqual(stats['span'],1100)
            self.assertEqual(stats['unlinked'],0)
            self.assertEqual(runs[0].results(),[0,1,0,0])
            self.assertEqual(runs[1].results(),[1,1,0,0])
            self.assertEqual(runs[2].results(),[0,1,0,0])
            self.assertIn('No ranking yet',' '.join(nightly.replay.summary(runs,stats)))
            self.assertEqual(nightly.replay.compare(db,'unassigned','TNT',lo,lo+5000)[1]['samples'],0)
            old=[(r.starts,r.muted_ms) for r in runs]
            db.execute('UPDATE snapshots SET payload=?',(json.dumps(f|dict(expected='show')),))
            self.assertEqual(old,[(r.starts,r.muted_ms) for r in compare()[0]])
            db.execute('UPDATE snapshots SET payload=?',(json.dumps(f|dict(age=24)),))
            runs,stats=compare()
            self.assertEqual(stats['unlinked'],1)
            self.assertFalse(any(r.labels for r in runs))

    def test_replay_holds_never_bridge_a_missing_chunk_or_changed_session(self):
        trace=self.trace()
        trace['rows'][1][-2:]=[1,40]
        nightly.accept(self.replay_packet(trace))
        second=self.trace()|dict(seq=2,start=trace['start']+1200,rows=[[0,17,50,65,0,0,0,0,18,0]])
        nightly.accept(self.replay_packet(second,'2'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            def compare():
                return nightly.replay.compare(db,'unassigned','TNT',trace['start'],trace['start']+4000)
            runs,stats=compare()
            self.assertEqual(stats['segments'],2)
            self.assertFalse(runs[-1].on)
            db.execute('UPDATE traces SET seq=1 WHERE seq=2')
            runs,stats=compare()
            self.assertEqual(stats['segments'],1)
            self.assertTrue(runs[-1].on)
            db.execute('UPDATE traces SET sid=? WHERE seq=1',('f'*16,))
            self.assertEqual(compare()[1]['segments'],2)

    def test_later_flags_are_excluded_from_ranking(self):
        live=nightly.replay.Run()
        a,b=[nightly.replay.Run(g) for g in nightly.replay.GRID[:2]]
        for i in range(18):
            for run in [live,a,b]:
                run.labels.append((100000*i,bool(i%2),run is a if i<12 else run is b))
        stats=dict(span=1,manual=0,active=0,samples=18,segments=1,unlinked=0)
        lines=nightly.replay.summary([live,b,a],stats)
        self.assertIn('held out',' '.join(lines))
        self.assertIn(a.name(),lines[-2])
        self.assertIn('0/3 | 0/3',lines[-2])

    def test_retries_are_idempotent(self):
        nightly.accept(self.packet())
        nightly.accept(self.packet())
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            self.assertEqual(db.execute('SELECT count(*) FROM batches').fetchone()[0], 1)

    def test_reject_tampered_data(self):
        msg = self.packet()
        with self.assertRaises(InvalidTag):
            nightly.accept(msg[:-1]+bytes([msg[-1]^1]))

    def test_reject_unexpected_data(self):
        self.metrics['caption'] = 'should never be stored'
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_reject_impossible_times(self):
        self.metrics['adaptiveMuted'] = 61000
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_reject_old_batch(self):
        self.stamp -= 90000
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_daily_window(self):
        nightly.accept(self.packet())
        current = dt.datetime.now()
        end = current.replace(hour=2, minute=0, second=0, microsecond=0)
        if end <= current:
            end += dt.timedelta(days=1)
        self.assertIn('1.0 min', nightly.report(end))
        self.assertIn('No playback',nightly.report(end + dt.timedelta(days=1)))

    def test_manual_status_and_feedback(self):
        self.metrics.update(manualHold=1, playerMuted=1, manualMs=30000, flags=3,
                            corrections=2, softFlags=1, manualFlags=2)
        nightly.accept(self.packet())
        current = dt.datetime.now()
        end = current.replace(hour=2, minute=0, second=0, microsecond=0)
        if end <= current:
            end += dt.timedelta(days=1)
        report = nightly.report(end)
        self.assertIn('Script hold on · Player mute on', report)
        self.assertIn('Manual hold 0.50 min of 1.00 min', report)
        self.assertIn('Corrections 2 · Soft flags 1 · Flags while held 2', report)

    def test_bad_status(self):
        self.metrics.update(manualHold=0, playerMuted=-1, manualMs=0, flags=0,
                            corrections=0, softFlags=0, manualFlags=0)
        for name, value in [('manualHold',2), ('manualMs',60001), ('manualFlags',1),
                            ('playerMuted',2), ('corrections',1), ('softFlags',1)]:
            with self.subTest(name=name), patch.dict(self.metrics,{name:value}):
                with self.assertRaises(ValueError):
                    nightly.accept(self.packet())

    def test_active_time_is_separate_from_passive_and_unknown(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS, 0))
        self.metrics.update(activeMs=15000, activeTuning=0, aggressiveActiveDiff=500)
        nightly.accept(self.packet())
        now = dt.datetime.now()
        end = now.replace(hour=2, minute=0, second=0, microsecond=0)
        if end <= now:
            end += dt.timedelta(days=1)
        result = nightly.report(end)
        self.assertIn("Active 0.25 min · Passive 0.75 min", result)
        self.assertIn("Last status · Passive", result)
        self.assertIn("| aggressive | 0.0 | 0.5 |", result)
        for name, value in [('activeMs',61000),('activeTuning',2),('aggressiveActiveDiff',1700)]:
            with self.subTest(name=name), patch.dict(self.metrics,{name:value}):
                with self.assertRaises(ValueError):
                    nightly.accept(self.packet())

    def flag_packet(self, flag):
        iv = os.urandom(12)
        msg = dict(id='b'*32, stamp=self.stamp, snapshot=flag)
        return iv + AESGCM(self.key).encrypt(iv, json.dumps(msg).encode(), b'yttv-1')

    def example_flag(self):
        return dict(at=self.stamp*1000+123, kind='flag', expected='ad', reviewing=True,
                    hold=True, player=1, override='manual', age=40, signals=[['brandDetected',4]],
                    modes={m:dict(mute=m=='adaptive', score=74 if m=='adaptive' else 54,
                                  threshold=60, reason='CONFIDENCE_HIGH' if m=='adaptive' else 'LOW_CONFIDENCE',
                                  bonus=20 if m=='adaptive' else 0, lock=0, votes=0) for m in nightly.MODES})

    def test_flag_report_deduplicated(self):
        for _ in range(2):
            nightly.accept(self.flag_packet(self.example_flag()))
        now=dt.datetime.now()
        end=now.replace(hour=2, minute=0, second=0, microsecond=0)
        if end <= now:
            end += dt.timedelta(days=1)
        report=nightly.report(end)
        self.assertEqual(report.count('labeled ad'),1)
        self.assertIn('| adaptive | mute | yes | 74 / 60',report)
        self.assertIn('| production | play | no | 54 / 60',report)
        self.assertIn('fingerprint +20',report)
        self.assertIn('brandDetected +4',report)

    def test_reject_snapshot_text_and_unknown_modes(self):
        for data in [dict(caption='private'),dict(signals=[['adContext','text']]),
                     dict(signals=[['unknown',1]]),dict(modes={}),dict(age=3001)]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                nightly.accept(self.flag_packet(self.example_flag() | data))

    def test_unscored_flag(self):
        flag=self.example_flag() | dict(age=-1, modes={}, signals=[])
        nightly.accept(self.flag_packet(flag))
        self.assertIn('Excluded from comparisons', ' '.join(nightly.flag_lines(flag)))

    def test_hold_comparison_excludes_legacy_samples(self):
        nightly.accept(self.packet())
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS + nightly.HOLD_FIELDS,0))
        self.metrics.update(productionMuted=10000,breakHoldMuted=12000,breakHoldDiff=2000,bridged=1)
        with patch('nightly.time.time', return_value=self.stamp):
            iv=os.urandom(12)
            new=dict(id='c'*32,stamp=self.stamp,metrics=self.metrics)
            nightly.accept(iv+AESGCM(self.key).encrypt(iv,json.dumps(new).encode(),b'yttv-1'))
        now=dt.datetime.now()
        end=now.replace(hour=2,minute=0,second=0,microsecond=0)
        if end<=now:
            end+=dt.timedelta(days=1)
        result=nightly.report(end)
        self.assertIn('Playback 2.0 min',result)
        self.assertIn('Same uploads only · 1.0 min',result)
        self.assertIn('Short gaps bridged 1',result)
        self.assertIn('| Break Hold | 12.0',result)
        self.metrics['breakHoldDiff']=0
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_hold_snapshot_and_legacy_snapshot(self):
        flag=self.example_flag()
        nightly.validate_snapshot(flag,self.stamp)
        self.assertNotIn('Break Hold',' '.join(nightly.flag_lines(flag)))
        flag['modes']['breakHold']=dict(flag['modes']['production'],mute=True,reason='HOLD_WAIT',lock=4)
        nightly.validate_snapshot(flag,self.stamp)
        self.assertIn('Break Hold | mute | yes',' '.join(nightly.flag_lines(flag)))

    def test_v52_metrics_and_snapshot(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS52, 0))
        self.metrics.update(legacy516Muted=5000, legacy516Diff=5000, hold30Delayed=1,
                            hold30DelayMs=30000, hold30Muted=30000, hold30Diff=30000)
        nightly.accept(self.packet())
        flag = self.example_flag()
        for mode in nightly.MODES52:
            flag['modes'].setdefault(mode, dict(flag['modes']['production'], reason='CC_EXTENSION'))
        nightly.accept(self.flag_packet(flag))
        now = dt.datetime.now()
        end = now.replace(hour=2, minute=0, second=0, microsecond=0)
        report = nightly.report(end if end > now else end + dt.timedelta(days=1))
        self.assertIn('| v5.1.6 | 5.0 | 5.0 |', report)
        self.assertIn('| 30s | 0 | 1 | 30.0 |', report)
        self.assertIn('Caption outage grace period', report)
        self.metrics['hold30DelayMs'] = 35000
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())
        del self.metrics['legacy516Muted']
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_v53_reports_production_hold_and_unheld_baseline(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS53, 0))
        self.metrics.update(productionMuted=20000, legacy520Muted=5000, legacy520Diff=15000,
                            breakHoldMuted=11000, breakHoldDiff=9000, hold30Muted=35000,
                            hold30Diff=15000, hold15Delayed=1, hold15DelayMs=15000)
        nightly.accept(self.packet())
        flag = self.example_flag()
        for mode in nightly.MODES53:
            flag['modes'].setdefault(mode, dict(flag['modes']['production']))
        flag['modes']['production'].update(mute=True, reason='HOLD_WAIT', lock=12)
        nightly.accept(self.flag_packet(flag))
        now = dt.datetime.now()
        end = now.replace(hour=2, minute=0, second=0, microsecond=0)
        report = nightly.report(end if end > now else end + dt.timedelta(days=1))
        self.assertIn('## v5.3 comparison', report)
        self.assertNotIn('## v5.2 comparison', report)
        self.assertIn('| Production (15s) | 20.0', report)
        self.assertIn('| v5.2.0 | 5.0 | 15.0', report)
        self.assertIn('| 15s | 0 | 1 | 15.0 |', report)
        self.assertIn('| v5.2.0 | play | no', report)
        self.metrics['legacy520Diff'] = 0
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_reports_separate_lan_sources_and_keep_combined_totals(self):
        first, second = '192.168.0.7', '192.168.0.8'
        nightly.accept(self.packet(), first)
        nightly.accept(self.packet(), second)  # A retry cannot reassign an existing batch.
        iv = os.urandom(12)
        msg = dict(id='c'*32, stamp=self.stamp, metrics=dict(self.metrics, watched=120000))
        nightly.accept(iv + AESGCM(self.key).encrypt(iv, json.dumps(msg).encode(), b'yttv-1'), second)
        nightly.accept(self.flag_packet(self.example_flag()), second)
        a, b = nightly.source_id(first), nightly.source_id(second)
        (nightly.ROOT/'sources.json').write_text(json.dumps({a:'Desk',b:'Gaming PC'}))
        nightly.initialize()
        now = dt.datetime.now()
        end = now.replace(hour=2, minute=0, second=0, microsecond=0)
        if end <= now:
            end += dt.timedelta(days=1)
        combined = nightly.report(end)
        reports = nightly.ROOT/'reports'
        desk = (reports/f'{end.date()}-{a}.md').read_text()
        game = (reports/f'{end.date()}-{b}.md').read_text()
        self.assertIn('Playback 3.0 min', combined)
        self.assertIn('Playback 1.0 min', desk)
        self.assertIn('Playback 2.0 min', game)
        self.assertNotIn('labeled ad', desk)
        self.assertIn('labeled ad · Gaming PC', game)
        self.assertEqual(combined.count('labeled ad · Gaming PC'), 1)
        self.assertNotIn(first, combined)
        self.assertNotIn(second, combined)

    def test_existing_tables_keep_unassigned_history(self):
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            db.execute('DROP TABLE batches')
            db.execute('CREATE TABLE batches(id TEXT PRIMARY KEY, stamp INTEGER, metrics TEXT)')
            db.execute('INSERT INTO batches VALUES(?,?,?)', ('d'*32,self.stamp,json.dumps(self.metrics)))
        nightly.initialize()
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            self.assertEqual(db.execute('SELECT source FROM batches').fetchone()[0], 'unassigned')

    def test_channels_across_devices_with_unknown_legacy_and_flag(self):
        def submit(uid, channel, address, **payload):
            iv = os.urandom(12)
            msg = dict(id=uid*32, stamp=self.stamp, channel=channel, **payload)
            nightly.accept(iv + AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1'), address)
        first, second = '192.168.1.10','192.168.1.11'
        nightly.accept(self.packet(), first)
        submit('c','CNBC',first,metrics=self.metrics)
        submit('d','CNBC',second,metrics=self.metrics)
        submit('e','ESPN',first,metrics=self.metrics)
        submit('f','ESPN',first,snapshot=self.example_flag())
        for bad in ['Private program', '../report', 'CNN\n', None, ['CNBC']]:
            with self.assertRaises(ValueError):
                submit('1',bad,first,metrics=self.metrics)
        now = dt.datetime.now()
        end = now.replace(hour=2, minute=0, second=0, microsecond=0)
        report = nightly.report(end if end>now else end+dt.timedelta(days=1))
        def read(name):
            return next((nightly.ROOT/'reports').glob('*-channel-'+name+'.md')).read_text()
        self.assertIn('Playback 4.0 min',report)
        self.assertIn('Playback 2.0 min',read('cnbc'))
        self.assertIn('Playback 1.0 min',read('unknown'))
        self.assertNotIn('labeled ad',read('cnbc'))
        self.assertIn('labeled ad',read('espn'))
        self.assertIn(' · ESPN',read('espn'))

    def test_confirmed_break_compares_only_matching_uploads(self):
        nightly.accept(self.packet())
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS541, 0))
        self.metrics.update(confirmedBreakMuted=12000, confirmedBreakDiff=12000,
                            flags=1, corrections=1, confirmedBreakCorrect=1)
        iv = os.urandom(12)
        msg = dict(id='c'*32,stamp=self.stamp,metrics=self.metrics,channel='ESPN')
        nightly.accept(iv+AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1'))
        flag = self.example_flag()
        for mode in nightly.MODES541:
            flag['modes'].setdefault(mode, dict(flag['modes']['production']))
        flag['modes']['confirmedBreak'].update(mute=True, reason='CONFIRMED_BREAK', lock=52, votes=1)
        nightly.accept(self.flag_packet(flag))
        now = dt.datetime.now()
        end = now.replace(hour=2, minute=0, second=0, microsecond=0)
        report = nightly.report(end if end>now else end+dt.timedelta(days=1))
        self.assertIn('## v5.4.1 comparison',report)
        self.assertIn('Same uploads only · 1.0 min',report)
        self.assertIn('| Confirmed Break | 12.0 | 12.0 | 0.0 | 0 | 1/1 |',report)
        self.assertIn('1/2 return lines',report)
        self.metrics['confirmedBreakDiff'] = 0
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_adaptive_sports_own_cohort_and_limits(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS542, 0))
        self.metrics.update(adaptiveSportsMuted=20000, adaptiveSportsDiff=20000,
                            flags=1, softFlags=1, adaptiveSportsCorrect=1)
        nightly.accept(self.packet())
        example = self.example_flag()
        for name in nightly.MODES542:
            example['modes'].setdefault(name, dict(example['modes']['production']))
        mode = example['modes']['adaptiveSports']
        mode.update(mute=True, reason='SPORTS_BREAK', lock=240, score=12, threshold=12)
        nightly.accept(self.flag_packet(example))
        legacy = dict.fromkeys(nightly.FIELDS + nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                               nightly.HOLD_FIELDS + nightly.FIELDS541, 0)
        legacy['watched']=90000
        report = '\n'.join(nightly.summarize([legacy, self.metrics], []))
        section = report.split('## v5.4.2 comparison')[1]
        self.assertIn('Same uploads only · 1.0 min',section)
        self.assertIn('| Adaptive Sports | 20.0 | 20.0 | 0.0 | 0 | 1/1 |',section)
        self.assertIn('lock 240s',' '.join(nightly.flag_lines(example)))
        for bad in [dict(lock=241),dict(lock=0),dict(score=42),dict(reason='AD_LOCK'),dict(mute=False)]:
            with patch.dict(mode,bad), self.assertRaises(ValueError):
                nightly.accept(self.flag_packet(example))
        with patch.dict(example['modes']['production'],dict(lock=240)), self.assertRaises(ValueError):
            nightly.accept(self.flag_packet(example))
        for bad in [dict(adaptiveSportsActiveMuted=100),dict(adaptiveSportsCorrect=2),
                    dict(confirmedBreakDiff=1),dict(adaptiveSportsDiff=60001)]:
            with patch.dict(self.metrics,bad), self.assertRaises(ValueError):
                nightly.accept(self.packet())

    def test_cutout_availability_can_span_uploads_without_creating_flags(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS543, 0))
        older = self.metrics.copy()
        self.metrics.update(productionChanges=1, cutoutReady=1, cutoutOffers=1)
        nightly.accept(self.packet())
        first = self.metrics.copy()
        self.metrics.update(productionChanges=0, cutoutOffers=0)
        nightly.accept(self.packet())
        report = '\n'.join(nightly.summarize([older,first,self.metrics],[]))
        self.assertIn('Eligible automatic mutes on v5.4.6 or later · 1',report)
        self.assertIn('Flags 0',report)
        self.assertNotIn('Missed cutout availability', '\n'.join(nightly.summarize([older],[])))
        for bad in [dict(cutoutReady=2),dict(cutoutReady=True),dict(cutoutOffers=1),dict(cutoutOffers=-1)]:
            with patch.dict(self.metrics,bad), self.assertRaises(ValueError):
                nightly.accept(self.packet())
        del self.metrics['cutoutOffers']
        with self.assertRaises(ValueError):
            nightly.accept(self.packet())

    def test_cutout_reasons_by_channel_and_device_do_not_change_scores(self):
        metrics = dict.fromkeys(nightly.FIELDS + nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                nightly.HOLD_FIELDS + nightly.FIELDS547, 0)
        metrics.update(watched=60000, cutoutReady=1, cutoutResumes=1, cutoutOffers=1,
                       cutoutSkips=[[self.stamp*1000,12356,'playerUnmuted']])
        first, second = '192.168.1.10', '192.168.1.11'
        a, b = nightly.source_id(first), nightly.source_id(second)
        (nightly.ROOT/'sources.json').write_text(json.dumps({a:'Gaming PC',b:'Desk'}))
        def packet(uid, channel, skips):
            iv = os.urandom(12)
            msg = dict(id=uid*32, stamp=self.stamp, channel=channel, metrics=metrics | dict(cutoutSkips=skips))
            return iv + AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1')
        tnt = packet('a','TNT',metrics['cutoutSkips'])
        nightly.accept(tnt, first)
        nightly.accept(tnt, first)
        nightly.accept(packet('b','ABC',[[self.stamp*1000,14125,'timelineJump']]), second)
        nightly.initialize()
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            stored, events = db.execute("SELECT metrics,cutout_skips FROM batches WHERE channel='TNT'").fetchone()
            self.assertTrue(all(type(v) is int for v in json.loads(stored).values()))
            self.assertEqual(json.loads(events),metrics['cutoutSkips'])
        now = dt.datetime.now()
        end = now.replace(hour=2,minute=0,second=0,microsecond=0)
        if end <= now:
            end += dt.timedelta(days=1)
        report = nightly.report(end)
        reports = nightly.ROOT/'reports'
        self.assertEqual(report.count('Gaming PC · TNT | 12.356 | Player released'),1)
        self.assertIn('Desk · ABC | 14.125 | Playback position jumped',report)
        self.assertIn('Flags 0',report)
        self.assertNotIn('Individual flags',report)
        self.assertIn('Tracking recoveries 2',report)
        for file in (f'{end.date()}-{a}.md',f'{end.date()}-channel-tnt.md'):
            data = (reports/file).read_text()
            self.assertIn('Player released',data)
            self.assertNotIn('Playback position jumped',data)

    def test_tnt_live_reporting_compares_the_same_uploads_separately(self):
        fields=nightly.FIELDS+nightly.STATUS_FIELDS+nightly.ACTIVITY_FIELDS+nightly.HOLD_FIELDS+nightly.FIELDS55
        tnt=dict.fromkeys(fields,0)
        tnt.update(watched=60000,tntLive=1,cutoutSkips=[],hold15Muted=15000,hold15Diff=15000,
                   hold30Muted=30000,hold30Diff=30000,breakHoldMuted=6000,breakHoldDiff=6000,
                   flags=1,corrections=1,hold15Correct=1)
        standard=dict.fromkeys(fields,0)
        standard.update(watched=120000,cutoutSkips=[],conservativeDiff=1000,conservativeMuted=1000)
        def upload(metrics,channel='TNT',uid='a'):
            iv=os.urandom(12)
            msg=dict(id=uid*32,stamp=self.stamp,channel=channel,metrics=metrics)
            nightly.accept(iv+AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1'))
        for bad in [dict(tntLive=2),dict(tntLive=False),dict(conservativeCorrect=1),
                    dict(productionChanges=1),dict(hold15Diff=0),dict(hold15Muted=5000,hold15Diff=5000),
                    dict(hold15Muted=32000,hold15Diff=32000),dict(conservativeDiff=1000)]:
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                upload(tnt|bad)
        with self.assertRaises(ValueError):
            upload(tnt,'CNBC')
        with self.assertRaises(ValueError):
            upload(standard|dict(hold15Correct=1,flags=1,softFlags=1))
        upload(tnt)
        upload(standard,uid='b')
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            rows=[json.loads(m) for m, in db.execute('SELECT metrics FROM batches')]
        report='\n'.join(nightly.summarize(rows,[]))
        self.assertIn('Playback 3.0 min',report)
        first,second=report.split('## v5.5 · TNT Conservative live comparison')
        self.assertIn('## v5.5 · Break Hold 15s live comparison',first)
        self.assertIn('Same uploads only · 2.0 min',first)
        self.assertIn('Same uploads only · 1.0 min',second)
        self.assertIn('Production (TNT Conservative) | 0.0 | 0.0 | 0.0 | 0 | 0/1 |',second)
        self.assertIn('Break Hold 15s | 15.0 | 15.0 | 0.0 | 0 | 1/1 |',second)
        self.assertNotIn('v5.4.3 comparison',report)

    def test_break_start_reports_live_and_shadow_exposure_separately(self):
        fields=nightly.FIELDS+nightly.STATUS_FIELDS+nightly.ACTIVITY_FIELDS+nightly.HOLD_FIELDS+nightly.FIELDS56
        def packet(m,channel='TNT',uid='a'):
            iv=os.urandom(12)
            msg=dict(id=uid*32,stamp=self.stamp,channel=channel,metrics=m)
            return iv+AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1')
        live=dict.fromkeys(fields,0)
        live.update(tntLive=1,startLive=1,watched=60000,activeMs=20000,cutoutSkips=[],flags=1,softFlags=1,
                    startPlayer=1,startShort=1)
        for mode in nightly.MODES56:
            if mode in ('production','breakStart','adEvidence','confirmedBreak'):
                live[mode+'Muted']=live[mode+'ActiveMuted']=2000
            else:
                live[mode+'Diff']=live[mode+'ActiveDiff']=2000
        for bad in [dict(startLive=2),dict(tntLive=0),dict(breakStartMuted=0),dict(conservativeDiff=0),
                    dict(conservativeActiveDiff=0),dict(startPlayer=True),dict(startLearned=2),dict(startShort=-1)]:
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                nightly.accept(packet(live|bad))
        with self.assertRaises(ValueError):
            nightly.accept(packet(live,'ABC'))
        nightly.accept(packet(live))
        off=dict.fromkeys(fields,0)
        off.update(watched=120000,tntLive=1,cutoutSkips=[],breakStartMuted=9000,breakStartDiff=9000,startRepeat=1)
        with self.assertRaises(ValueError):
            nightly.accept(packet(off|dict(breakStartDiff=0)))
        nightly.accept(packet(off,uid='b'))
        nightly.accept(packet(off|dict(tntLive=0),'CNBC','c'))
        older={k:v for k,v in off.items() if k not in nightly.START_FIELDS}
        nightly.accept(packet(older,uid='d'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            rows=[json.loads(raw) for raw, in db.execute('SELECT metrics FROM batches')]
        report='\n'.join(nightly.summarize(rows,[]))
        for label in ['v5.5.1 · TNT Conservative','v5.6.0 · TNT Conservative','v5.6.0 · Break Hold 15s']:
            self.assertIn(label+' live comparison',report)
        section=report.split('## v5.6.0 · TNT Break Start live comparison')[1]
        self.assertIn('Same uploads only · 1.0 min',section)
        self.assertIn('Production (TNT Break Start)',section)
        self.assertIn('Break Start added 2.0s',section)
        self.assertIn('Player indicators started 1',section)

    def test_break_start_reasons_and_live_cutouts_are_checked_against_conservative(self):
        f=self.example_flag()
        f.update(liveMode='conservative',hold=False,player=0,override='auto')
        for name in nightly.MODES56:
            f['modes'].setdefault(name,dict(f['modes']['production']))
        f['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING',threshold=12,score=25)
        row=f['modes']['breakStart']
        row.update(mute=True,reason='START_PLAYER')
        nightly.validate_snapshot(f,self.stamp,'TNT')
        for bad in [dict(lock=1),dict(score=80),dict(mute=False),dict(reason='START_REPEAT'),dict(reason='AD_LOCK')]:
            with patch.dict(row,bad),self.assertRaises(ValueError):
                nightly.validate_snapshot(f,self.stamp,'TNT')
        row.update(reason='START_REPEAT',lock=12)
        nightly.validate_snapshot(f,self.stamp,'TNT')
        with patch.dict(row,lock=13),self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'TNT')
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f|dict(liveMode='hold15'),self.stamp,'Unknown')
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f|dict(liveMode='breakStart'),self.stamp,'TNT')
        f.update(liveMode='breakStart',kind='cutout',expected='show',player=1,endedAt=f['at']-100,
                 durationMs=2000,mutedMs=dict.fromkeys(nightly.MODES56,0))
        f['mutedMs']['adaptive']=2000
        for name in ('production','breakStart','adEvidence','confirmedBreak'):
            f['modes'][name]=dict(row)
            f['mutedMs'][name]=2000
        nightly.validate_snapshot(f,self.stamp,'TNT')
        self.assertIn('Production (TNT Break Start)',' '.join(nightly.flag_lines(f)))
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'CNBC')
        with patch.dict(f['modes']['aggressive'],row),self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'TNT')
        f['mutedMs']['breakStart']=1800
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'TNT')

    def test_ad_evidence_comparison_requires_same_version_and_live_mode(self):
        fields=nightly.FIELDS+nightly.STATUS_FIELDS+nightly.ACTIVITY_FIELDS+nightly.HOLD_FIELDS+nightly.FIELDS551
        def packet(metrics,channel,uid):
            iv=os.urandom(12)
            msg=dict(id=uid*32,stamp=self.stamp,channel=channel,metrics=metrics)
            return iv+AESGCM(self.key).encrypt(iv,json.dumps(msg).encode(),b'yttv-1')
        m=dict.fromkeys(fields,0)
        m.update(tntLive=1,watched=60000,activeMs=20000,cutoutSkips=[],flags=1,softFlags=1,
                 adEvidenceMuted=4000,adEvidenceDiff=4000,adEvidenceChanges=2,adEvidenceCorrect=1,
                 adEvidenceActiveDiff=1000,adEvidenceActiveMuted=1000,evidenceStarts=1)
        for bad in [dict(adEvidenceDiff=1000),dict(adEvidenceActiveDiff=0),dict(evidenceShort=True),
                    dict(evidenceStarts=-1),dict(adEvidenceCorrect=2)]:
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                nightly.accept(packet(m|bad,'TNT','a'))
        nightly.accept(packet(m,'TNT','a'))
        older={k:v for k,v in m.items() if k not in nightly.EVIDENCE_FIELDS}
        nightly.accept(packet(older,'TNT','b'))
        nightly.accept(packet(m|dict(tntLive=0,watched=120000),'CNBC','c'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            rows=[json.loads(raw) for raw, in db.execute('SELECT metrics FROM batches')]
        report='\n'.join(nightly.summarize(rows,[]))
        self.assertIn('Playback 4.0 min',report)
        self.assertIn('v5.5.1 · Break Hold 15s live comparison',report)
        current=report.split('## v5.5.1 · TNT Conservative live comparison')[1]
        self.assertIn('Same uploads only · 1.0 min',current)
        self.assertIn('Production (TNT Conservative)',current)
        self.assertIn('Ad Evidence | 4.0 | 4.0 | 1.0 | 2 | 1/1',current)
        self.assertIn('Ad Evidence predicted 4.0s',current)

    def test_ad_evidence_snapshots_only_add_mute_with_valid_evidence(self):
        f=self.example_flag()
        f.update(liveMode='conservative',hold=False,player=0,override='auto')
        for name in nightly.MODES551:
            f['modes'].setdefault(name,dict(f['modes']['production']))
        f['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING',threshold=12,score=25)
        row=f['modes']['adEvidence']
        nightly.validate_snapshot(f,self.stamp,'TNT')
        for reason in nightly.EVIDENCE_REASONS:
            row.update(reason=reason,mute=True,lock=12)
            nightly.validate_snapshot(f,self.stamp,'TNT')
            self.assertIn(nightly.EVIDENCE_REASONS[reason],' '.join(nightly.flag_lines(f)))
        for bad in [dict(lock=0),dict(lock=13),dict(mute=False),dict(score=65),dict(votes=1),dict(reason='AD_LOCK')]:
            with patch.dict(row,bad),self.assertRaises(ValueError):
                nightly.validate_snapshot(f,self.stamp,'TNT')
        with patch.dict(f['modes']['aggressive'],row),self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'TNT')
        f.update(kind='cutout',expected='show',player=1,endedAt=f['at']-100,
                 durationMs=2000,mutedMs=dict.fromkeys(nightly.MODES551,0))
        f['mutedMs']['adaptive']=2000
        for name in ('production','conservative','adEvidence'):
            f['modes'][name].update(mute=True,reason='AD_LOCK',threshold=70,lock=4)
            f['mutedMs'][name]=2000
        nightly.validate_snapshot(f,self.stamp,'TNT')
        f['mutedMs']['adEvidence']=1500
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'TNT')

    def test_tnt_snapshot_preserves_live_decision_and_break_hold_comparison(self):
        f=self.example_flag()
        f.update(liveMode='conservative',hold=False,player=0,override='auto')
        for name in nightly.MODES55:
            f['modes'].setdefault(name,dict(f['modes']['production']))
        f['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING',threshold=12,score=24)
        f['modes']['hold15'].update(mute=True,reason='HOLD_WAIT',lock=14)
        f['modes']['commentaryGuard'].update(reason='COMMENTARY_RETURN')
        nightly.validate_snapshot(f,self.stamp,'TNT')
        text='\n'.join(nightly.flag_lines(f))
        self.assertIn('Production (TNT Conservative) | play | no',text)
        self.assertIn('Break Hold 15s | mute | yes',text)
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'ABC')
        for mode in ('hold15','anything',None):
            with self.assertRaises(ValueError):
                nightly.validate_snapshot(f|dict(liveMode=mode),self.stamp,'TNT')
        f.update(kind='cutout',expected='show',player=1,endedAt=f['at']-100,
                 durationMs=2000,mutedMs=dict.fromkeys(nightly.MODES55,0))
        f['mutedMs'].update(hold15=2000,production=2000,conservative=2000,adaptive=2000)
        for name in ('production','conservative'):
            f['modes'][name].update(mute=True,reason='AD_LOCK',threshold=70,lock=4)
        nightly.validate_snapshot(f,self.stamp,'TNT')
        f['mutedMs']['conservative']=1500
        with self.assertRaises(ValueError):
            nightly.validate_snapshot(f,self.stamp,'TNT')

    def test_player_return_can_be_reported_before_the_detector_releases(self):
        self.metrics = dict.fromkeys(nightly.FIELDS + nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                     nightly.HOLD_FIELDS + nightly.FIELDS548, 0)
        self.metrics.update(cutoutSkips=[], cutoutReady=1, cutoutOffers=1, cutoutPlayerReturns=1)
        for bad in [dict(cutoutPlayerReturns=2),dict(cutoutPlayerReturns=True),dict(cutoutOffers=2),
                    dict(cutoutPlayerReturns=-1),dict(cutoutPlayerReturns=0)]:
            with patch.dict(self.metrics,bad), self.assertRaises(ValueError):
                nightly.accept(self.packet())
        nightly.accept(self.packet())
        nightly.accept(self.packet())
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            rows = [json.loads(m) for m, in db.execute('SELECT metrics FROM batches')]
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]['productionChanges'],0)
        self.assertEqual(rows[0]['flags'],0)
        previous = dict(rows[0],watched=60000,productionChanges=1)
        del previous['cutoutPlayerReturns']
        self.assertNotIn('player restored audio', '\n'.join(nightly.summarize([previous],[])))
        out = '\n'.join(nightly.summarize([previous]+rows,[]))
        self.assertIn('v5.4.6 or later · 2',out)
        self.assertIn('player restored audio 1 (included above)',out)
        self.assertIn('Flags 0',out)

    def test_cutout_reasons_are_bounded_and_allowlisted(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS547, 0))
        at = self.stamp*1000
        valid = [at, 2500, 'resetTimeout']
        for data in [None, [valid]*17, [[at,1,'private text']], [[at,1,'paused','extra']],
                     [[at,False,'paused']], [[at+1000,1,'paused']], [[at,-1,'paused']],
                     [[at,0,[]]], [[at-86400001,1,'paused']]]:
            with patch.dict(self.metrics,cutoutSkips=data), self.assertRaises(ValueError):
                nightly.accept(self.packet())
        self.metrics['cutoutSkips'] = [valid]*16
        with patch.dict(self.metrics,cutoutResumes=-1), self.assertRaises(ValueError):
            nightly.accept(self.packet())
        nightly.accept(self.packet())

    def test_missed_cutout_is_scored_at_release_and_keeps_click_time(self):
        flag = self.example_flag()
        flag.update(kind='cutout', expected='show', override='auto', hold=False, age=150,
                    endedAt=flag['at']-60000, durationMs=18823,
                    mutedMs=dict.fromkeys(nightly.MODES543, 0))
        for name in nightly.MODES543:
            flag['modes'].setdefault(name, dict(flag['modes']['production']))
        flag['modes']['production'].update(mute=True, reason='HOLD_WAIT', lock=6)
        flag['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING', threshold=12, score=24)
        flag['mutedMs'].update(production=18823, adaptive=18823, legacy520=17175, commentaryGuard=3210)
        nightly.accept(self.flag_packet(flag))
        report = '\n'.join(nightly.summarize([], [('Gaming PC · TNT', flag)]))
        self.assertIn('Missed cutout · labeled show · Gaming PC · TNT', report)
        self.assertIn('18.823s · ended', report)
        self.assertIn('flagged 60.0s later', report)
        self.assertIn('Before release · active · player muted', report)
        self.assertIn('Production (15s) | mute | no', report)
        self.assertRegex(report, r'Commentary Guard \| play \| yes .* 3\.210 \|')
        self.assertRegex(report, r'Adaptive Sports \| play \| yes .* 0\.000 \|')
        for bad in [dict(kind='flag'), dict(endedAt=flag['at']-60001), dict(endedAt=flag['at']+1),
                    dict(hold=True), dict(override='mute'), dict(age=-1), dict(age=3001),
                    dict(expected='ad'), dict(durationMs=0), dict(durationMs='private'), dict(caption='text'),
                    dict(mutedMs={}), dict(mutedMs=flag['mutedMs'] | {'unknown':42}),
                    dict(mutedMs=flag['mutedMs'] | {'adaptiveSports':18823}),
                    dict(mutedMs=flag['mutedMs'] | {'production':18822}),
                    dict(mutedMs=flag['mutedMs'] | {'commentaryGuard':-1})]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                nightly.accept(self.flag_packet(flag | bad))
        with patch.dict(flag['modes']['production'], mute=False), self.assertRaises(ValueError):
            nightly.accept(self.flag_packet(flag))

    def test_commentary_guard_reports_and_validation(self):
        self.metrics.update(dict.fromkeys(nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                                          nightly.HOLD_FIELDS + nightly.FIELDS543, 0))
        self.metrics.update(productionChanges=2, shortMutes=1, shortAvoided=1, flags=1,
                            softFlags=1, commentaryGuardCorrect=1, commentaryGuardDiff=2000)
        for mode in ('production','legacy520','breakHold','hold30','confirmedBreak'):
            self.metrics[mode+'Muted']=2000
        nightly.accept(self.packet())
        example=self.example_flag()
        example['expected']='show'
        for name in nightly.MODES543:
            example['modes'].setdefault(name, dict(example['modes']['production']))
        example['modes']['production'].update(mute=True,reason='AD_LOCK',lock=44)
        example['modes']['adaptiveSports'].update(reason='SPORTS_TRACKING',threshold=12,score=18)
        guard=example['modes']['commentaryGuard']
        guard.update(reason='COMMENTARY_GAP')
        nightly.accept(self.flag_packet(example))
        self.assertIn('Live commentary',' '.join(nightly.flag_lines(example)))
        guard.update(reason='COMMENTARY_RETURN')
        nightly.validate_snapshot(example,self.stamp)
        for bad in [dict(mute=True),dict(lock=30),dict(reason='SPORTS_TRACKING')]:
            with patch.dict(guard,bad), self.assertRaises(ValueError):
                nightly.accept(self.flag_packet(example))
        with patch.dict(example['modes']['conservative'],dict(reason='COMMENTARY_GAP')), self.assertRaises(ValueError):
            nightly.accept(self.flag_packet(example))
        legacy=dict.fromkeys(nightly.FIELDS + nightly.STATUS_FIELDS + nightly.ACTIVITY_FIELDS +
                             nightly.HOLD_FIELDS + nightly.FIELDS542,0)
        legacy['watched']=90000
        report='\n'.join(nightly.summarize([legacy,self.metrics],[]))
        section=report.split('## v5.4.3 comparison')[1]
        self.assertIn('Same uploads only · 1.0 min',section)
        self.assertIn('1 entirely avoided by Commentary Guard',section)
        self.assertIn('| Commentary Guard | 0.0 | 2.0 | 0.0 | 0 | 1/1 |',section)
        for bad in [dict(shortMutes=0),dict(shortAvoided=2),dict(shortMutes=3),
                    dict(commentaryGuardActiveMuted=1),dict(commentaryGuardCorrect=2)]:
            with patch.dict(self.metrics,bad), self.assertRaises(ValueError):
                nightly.accept(self.packet())


    def test_all_recorded_and_simulated_modes_in_daily_report(self):
        # Two sources of marker evidence. All frames request mute manually,
        # but the predictions must come exclusively from the individual bits.
        rep=nightly.replay
        self.assertEqual(len(rep.MODES),len(rep.MODE_NAMES))
        trace=self.trace()
        def frame(ms,mask,marker=0):
            row=[ms,256+8192,50,65,0,0,0,2,18,mask]
            if marker==1:
                row.extend([0,100])
            if marker==2:
                row[1]|=65536
            return row
        trace['rows']=[frame(0,0),frame(100,1+2048,1),frame(400,2,2),frame(850,2),frame(1100,0)]
        nightly.accept(self.replay_packet(trace,channel='TNT'))
        lo=trace['start']
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            runs,stats=rep.compare(db,'unassigned','TNT',lo,lo+2000,include_modes=True)
            self.assertEqual(len(runs),78)
            self.assertEqual(len({r.name() for r in runs}),78)
            self.assertEqual(stats['manual'],1100)
            self.assertEqual(stats['active'],0)
            self.assertTrue(all(r.timing.spans==1 and r.timing.ad_ms==750 for r in runs))
            self.assertTrue(all(r.timing.false_count==0 for r in runs))
            by_mode={r.mode:r.timing for r in runs if r.config is None}
            self.assertEqual(by_mode[0].covered_ms,300)
            self.assertEqual(by_mode[11].covered_ms,300)
            self.assertEqual(by_mode[0].leak_ms,450)
            self.assertEqual(by_mode[0].releases,[])
            self.assertEqual(by_mode[1].entries,[300])
            self.assertEqual(by_mode[1].releases,[250])
            self.assertEqual(by_mode[2].entries,[])
            self.assertTrue(all(r.timing.covered_ms==750 for r in runs if r.config))
        end=dt.datetime.fromtimestamp(self.stamp)+dt.timedelta(days=1)
        result=nightly.report(end)
        section=result.split('#### Commercial timing and show interruptions')[1].split('#### Flag accuracy')[0]
        self.assertEqual(sum(s.startswith('| ') for s in section.splitlines()),79)
        self.assertIn('0/1 | — | 0.0%',section)
        self.assertIn('0.300 / 0.300',section)
        self.assertIn('0.250 / 0.250',section)

    def test_marker_metrics_do_not_cross_missing_packets(self):
        trace=self.trace()
        trace['rows'][1].extend([0,70])
        nightly.accept(self.replay_packet(trace))
        second=self.trace()|dict(seq=2,start=trace['start']+1200,rows=[[0,17,50,65,0,0,0,0,18,0]])
        nightly.accept(self.replay_packet(second,'2'))
        with sqlite3.connect(nightly.ROOT/'stats.sqlite') as db:
            def timing():
                return nightly.replay.compare(db,'unassigned','TNT',trace['start'],trace['start']+4000)[0][0].timing
            self.assertEqual((timing().partial,timing().spans),(1,0))
            db.execute('UPDATE traces SET seq=1 WHERE seq=2')
            self.assertEqual((timing().partial,timing().spans,timing().ad_ms),(0,1,100))
            db.execute('UPDATE traces SET sid=? WHERE seq=1',('f'*16,))
            self.assertEqual((timing().partial,timing().spans),(1,0))


class TimingTests(unittest.TestCase):
    def measure(self,*segments):
        m=nightly.replay.Timing()
        for events in segments:
            for event in events:
                m.observe(*event)
            m.finish(events[-1][0])
        return m

    def test_multiple_reopens_misses_preexisting_mute_and_release(self):
        m=self.measure([(0,0,0),(100,1,0),(200,1,1),(400,1,0),(450,1,1),
                        (500,1,0),(700,1,1),(900,0,1),(1300,0,0),
                        (1400,1,0),(1500,0,0),(1600,0,1),(1700,1,1),(2000,0,0)])
        self.assertEqual((m.spans,m.entries,m.already),(3,[100,0],1))
        self.assertEqual((m.ad_ms,m.covered_ms),(1200,750))
        self.assertEqual((m.interrupted,m.reopens,m.leak_ms),(1,2,250))
        self.assertEqual(m.releases,[400,0])
        self.assertEqual(nightly.replay.seconds(m.releases),'0.200 / 0.400')

    def test_censored_release_new_marker_and_partial_boundaries(self):
        m=self.measure([(0,1,1),(100,0,1),(200,1,1),(300,0,1),(900,1,1),(1000,0,1),(1100,0,1)],
                       [(2000,0,0),(2100,1,0)])
        self.assertEqual((m.spans,m.partial),(2,2))
        self.assertEqual(m.censored,[600,100])
        self.assertFalse(m.releases)

    def test_coincident_samples_and_distinct_false_mutes(self):
        m=self.measure([(0,0,0),(20,1,1),(20,1,0),(50,1,1),(80,0,1,True),
                        (90,0,1,True),(120,0,0),(160,0,1,True),(310,0,1)],
                       [(400,0,1,True),(410,0,0)])
        self.assertEqual((m.entries,m.covered_ms,m.releases),([30],30,[40]))
        self.assertEqual((m.false_count,m.false_lengths),(3,[70]))

    def test_viewer_review_priorities_and_percentages(self):
        run=nightly.replay.Run()
        run.labels=[(0,False,True),(5,True,False)]
        events=[(0,0,0)]
        # Fully observed entries include an instant start and one entirely missed ad.
        for i,delay in enumerate([0,1000,2000,2001,5000,5001,None]):
            at=i*10000+100
            events.append((at,1,delay==0))
            if delay:
                events.append((at+delay,1,1))
            events.append((at+8000,0,0))
        run.timing=self.measure(events)
        stats={'interventions':[(0,90000,'Viewer had to unmute the show')]}
        text='\n'.join(nightly.replay.viewer_review([run],stats))
        self.assertIn('50.0% (1/2) | 100.0% (1/1) | 0.0% (0/1) | 42.9% (3/7) | 2 | 2 | 1 | 1 |',text)
        self.assertEqual(text.count('| High |'),3)
        self.assertEqual(text.count('| Medium |'),2)
        self.assertEqual(text.count('| Minor |'),2)
        self.assertLess(text.index('had to unmute'),text.index('delayed 1.000s'))
        self.assertIn('Missed entire marked ad',text)

    def test_passive_mutes_are_not_false_mutes(self):
        m=self.measure([(10,0,0),(20,0,1),(80,0,0)])
        self.assertFalse(m.false_count)
        self.assertFalse(m.false_lengths)
        self.assertEqual(m.spans,0)
