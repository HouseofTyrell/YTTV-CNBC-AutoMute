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
