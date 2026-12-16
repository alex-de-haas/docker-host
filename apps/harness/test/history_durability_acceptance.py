"""Accepted input and damaged-record isolation in the disposable parent-managed child."""
from contextlib import closing
import json
import sqlite3
import urllib.error
import urllib.request
import uuid


def published_without_queued_text(history, session_id, queued_text):
    try:
        marker = (history/'sqlite-authority').read_text(encoding='ascii')
    except FileNotFoundError:
        return False
    if not marker.startswith('ready '):
        return False
    database = (history/'history.sqlite').resolve()
    with closing(sqlite3.connect(database.as_uri()+'?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        conversation = db.execute('SELECT metadata FROM history_conversations WHERE id=?', (session_id,)).fetchone()
        if conversation is None:
            return False
        assert queued_text not in conversation[0]
        assert db.execute('SELECT 1 FROM history_entries WHERE conversation=? AND instr(body,?)>0 LIMIT 1',
                          (session_id, queued_text)).fetchone() is None
        return True


def check(context, app, app_origin, client, call, timed):
    root, run, say = (context[key] for key in ('root', 'run', 'say'))
    session = call(app_origin, '/api/sessions', {'title': 'History durability acceptance'})
    session_id = session['id']
    data = root/'apps'/app/'data'/'execution-v2'
    queue_path = '/api/sessions/'+session_id+'/message-queue'
    queue = call(app_origin, queue_path)
    pause = {'requestId': str(uuid.uuid4()), 'expectedRevision': queue['revision'], 'command': {'type': 'pause'}}
    paused = call(app_origin, queue_path+'/commands', pause)['queue']
    upload_id = str(uuid.uuid4())
    upload = urllib.request.Request(app_origin+queue_path+'/uploads/'+upload_id+'?name=retained.txt',
        data=b'durable synthetic attachment', method='PUT',
        headers={'Content-Type': 'application/octet-stream', 'Origin': app_origin})
    with client.open(upload, timeout=30) as response:
        assert response.status == 201
        attachment = json.load(response)['attachment']
    command = {'requestId': str(uuid.uuid4()), 'expectedRevision': paused['revision'],
        'command': {'type': 'enqueue', 'entryId': str(uuid.uuid4()),
                    'text': 'Retain this accepted queued input after restart.', 'attachments': [attachment['name']]}}
    accepted = call(app_origin, queue_path+'/commands', command)
    assert accepted['queue']['paused'] and len(accepted['queue']['entries']) == 1
    assert not call(app_origin, '/api/sessions/'+session_id).get('providerExecution', {}).get('runId')
    history = data/'conversation-history-v2'
    context['wait_for'](lambda: published_without_queued_text(history, session_id, command['command']['text']), 90)
    timed('restart')
    replay = call(app_origin, queue_path+'/commands', command)
    assert replay['result'] == accepted['result']
    assert replay['queue']['paused'] and len(replay['queue']['entries']) == 1
    assert replay['queue']['entries'][0]['text'] == command['command']['text']
    with client.open(app_origin+queue_path+'/attachments/'+attachment['id'], timeout=30) as response:
        assert response.read() == b'durable synthetic attachment'
    assert not call(app_origin, '/api/sessions/'+session_id).get('providerExecution', {}).get('runId')
    say('PASS: acknowledged queue input, immutable attachment, original UUID receipt and pause survive a real consumer restart without inference')

    damaged = call(app_origin, '/api/sessions', {'title': 'Synthetic damaged storage'})
    run([context['cli'], '--data-root', root, 'apps', 'stop', app])
    # Inject corruption only while these disposable services are stopped. Retain original bytes.
    record = data/'sessions'/damaged['id']/'record.json'
    original = record.read_bytes()
    evidence = record.with_name('fixture-original-record.json.evidence')
    evidence.write_bytes(original)
    record.write_bytes(b'\0'*64)
    assert json.loads((data/'agent-consumer-format.json').read_text())['version'] == 2
    timed('start')
    issues = call(app_origin, '/api/storage-recovery')['issues']
    assert any(issue['sessionId'] == damaged['id'] for issue in issues)
    assert call(app_origin, '/api/sessions/'+session_id)['id'] == session_id
    healthy_queue = call(app_origin, queue_path)
    assert healthy_queue['paused'] and len(healthy_queue['entries']) == 1
    assert not call(app_origin, '/api/sessions/'+session_id).get('providerExecution', {}).get('runId')
    try:
        call(app_origin, '/api/sessions/'+damaged['id'])
        raise AssertionError('Corrupt source record was treated as a usable or missing conversation')
    except urllib.error.HTTPError as error:
        assert error.code == 503 and json.load(error)['code'] == 'session_storage_corrupt'
    assert record.read_bytes() == b'\0'*64 and evidence.read_bytes() == original
    say('PASS: one corrupt consumer conversation remains fenced with intact evidence while healthy accepted input stays accessible')
