"""The fixture report must bind the authoritative v2 row to the exact independent OS receipt."""
import copy
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from execution_recovery_acceptance import native_proof, groups_closed, assert_same_attempt


class NativeEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name)
        self.target = {'ref': {'id': 'run', 'provider': {'appId': 'provider', 'installationId': 'installation', 'key': 'default'}},
                       'generation': 'generation', 'sessionId': 'session'}
        self.started = {'type':'tool.started', 'data':{'input':'private tool content'}}
        self.terminal = {'type':'run.updated', 'occurredAt':'2026-01-02T03:04:05Z',
                         'data':{'snapshot':{'phase':'terminal','stopConfirmed':True}}}
        root = self.data / 'agent-sessions'
        root.mkdir()
        self.database = root / 'execution-v2.sqlite'
        with closing(sqlite3.connect(self.database)) as db, db:
            db.executescript('CREATE TABLE execution_runs (id, session, body); CREATE TABLE execution_sessions (id, body); CREATE TABLE native_attempts (id, payload)')
            db.execute('INSERT INTO execution_runs VALUES (?, ?, ?)', ('run','session',json.dumps({'snapshot':self.target,'events':[self.started,self.terminal]})))
            db.execute('INSERT INTO execution_sessions VALUES (?, ?)', ('session',json.dumps({'id':'session','session':{'activeRun':None},'nativeId':'native'})))
            db.execute('INSERT INTO native_attempts VALUES (?, ?)', ('run',json.dumps({'receipt':{'runId':'run','generation':'native-gen','state':'cancelled','effects':{'remote':'unknown'}},
                    'events':[{'event':{'type':'tool_use', 'input':'private tool content'}}]})))
        self.tree = self.data / 'native-processes/run/generation'
        self.tree.mkdir(parents=True)
        self.ids = {'runId':'run', 'generation':'generation'}
        (self.tree / 'manifest.json').write_text(json.dumps({**self.ids, 'producerPid':32, 'producerNonce':'owner','spawns':['one']}))
        self.file = self.tree / 'one.json'
        self.file.write_text(json.dumps({**self.ids,'nonce':'one','state':'stopped','treeStopped':True}))
    def test_physical_exit_and_unknown_effect_are_independent(self):
        proof = native_proof(self.data,self.target)
        self.assertTrue(groups_closed(proof))
        self.assertEqual(proof['effectIds'],['remote'])
        self.assertEqual(proof['eventCounts']['tool.started'],1)
        self.assertEqual(proof['stopConfirmedAt'],self.terminal['occurredAt'])
        self.assertNotIn('private tool content',json.dumps(proof))
        assert_same_attempt(proof,copy.deepcopy(proof))
        for key in ('generation','producerNonce','nativeGeneration','spawns'):
            changed = {**proof,key:'different'}
            with self.subTest(key=key), self.assertRaises(AssertionError):
                assert_same_attempt(proof,changed)
        with self.assertRaises(AssertionError):
            assert_same_attempt(proof,{**proof,'eventCounts':{'tool.started':2}})
    def test_reads_shared_and_reclaimed_history_across_storage_upgrade(self):
        before = native_proof(self.data,self.target)
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE execution_runs SET body=json_remove(body,'$.events')")
            db.execute("UPDATE native_attempts SET payload=json_remove(payload,'$.events')")
            db.executescript('CREATE TABLE history_facts (scope, position, body); '
                             'CREATE TABLE public_replay (run, generation, sequence, scope, position, body)')
            db.execute('INSERT INTO history_facts VALUES (?, ?, ?)',
                       ('owner',1,json.dumps({'item':{'kind':'event','event':self.terminal}})))
            db.executemany('INSERT INTO public_replay VALUES (?, ?, ?, ?, ?, ?)',[
                ('run','generation','9',None,None,json.dumps(self.started)),
                ('run','generation','10','owner',1,None),
                ('other','generation','1',None,None,json.dumps(self.started)),
            ])
        after = native_proof(self.data,self.target)
        self.assertEqual(after,before)
    def test_receipts_must_match_the_original_nonce_and_generation(self):
        self.file.write_text(json.dumps({**self.ids,'nonce':'another','state':'stopped','treeStopped':True}))
        with self.assertRaises(AssertionError):
            native_proof(self.data,self.target)
        self.file.write_text(json.dumps({**self.ids,'nonce':'one','state':'unknown','treeStopped':False}))
        self.assertFalse(groups_closed(native_proof(self.data,self.target)))


if __name__ == '__main__':
    unittest.main()
