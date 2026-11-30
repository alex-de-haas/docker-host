from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
import sqlite3
from contextlib import closing
import threading
import time
import uuid


def check(context, owner, app_origin, protected_files=()):
    """Exercise the installed Ollama provider. Only the model's HTTP responses are synthetic."""
    model = 'native-cleanup-fixture:1b'
    class Model(BaseHTTPRequestHandler):
        def reply(self, value, content='application/json'):
            encoded = (json.dumps(value) + '\n').encode()
            self.send_response(200)
            self.send_header('Content-Type', content)
            self.send_header('Content-Length', str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self):
            if self.path == '/api/version':
                self.reply({'version': 'fixture'})
            elif self.path == '/api/tags':
                self.reply({'models': [{'name': model}]})
            else:
                self.send_error(404)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if self.path == '/api/show' and body['model'] == model:
                self.reply({'capabilities': ['completion', 'tools'], 'model_info': {'fixture.context_length': 32768}})
            elif self.path == '/api/chat' and body['model'] == model:
                self.reply({'model': model, 'done': True, 'message': {'role': 'assistant', 'content': 'Fixture complete.'},
                    'prompt_eval_count': 10, 'eval_count': 5}, 'application/x-ndjson')
            else:
                self.send_error(404)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(('127.0.0.1', 0), Model) as model_server:
        thread = threading.Thread(target=model_server.serve_forever, daemon=True)
        thread.start()
        try:
            provider = context['agentProviders']
            account = provider.configure_for_harness(app_origin, owner.call, 'ollama', 'Physical native cleanup',
                auth='none', base_url=f'http://127.0.0.1:{model_server.server_port}')
            verify(context, owner, app_origin, account, model, protected_files)
        finally:
            model_server.shutdown()
            thread.join()


def verify(context, owner, app_origin, account, model, protected_files):
    provider_id = account['provider']['appId']
    provider_data = context['root']/'apps'/provider_id/'data'
    native_records = provider_data/'agent-sessions'/'execution-v2.sqlite'
    def rows(database, query, params=()):
        assert database.is_relative_to(context['root']) and database.is_file()
        with closing(sqlite3.connect(database.resolve().as_uri()+'?mode=ro', uri=True)) as connection:
            return connection.execute(query, params).fetchall()

    def send(record, text):
        route = '/sessions/' + record['id']
        accepted = owner.harness(route + '/messages', {'clientRequestId': str(uuid.uuid4()), 'text': text,
            'selectionRevision': record.get('selectionRevision', 0)}, expected=202)
        assert accepted['state'] == 'accepted'
        def finished():
            current = owner.harness(route)
            run = (current.get('providerExecution') or {}).get('run') or {}
            if not run.get('stopConfirmed') or current.get('sourceAdmission') or current['status'] != 'idle':
                return None
            assert run['state'] == 'succeeded', run['state']
            return run
        run = context['wait_for'](finished, 90)
        [(body,)] = rows(native_records, 'SELECT body FROM execution_sessions WHERE id=?', (run['sessionId'],))
        return run, json.loads(body)

    def start(title):
        return owner.harness('/sessions', {'title': title, 'connectionId': account['id'], 'profileId': None, 'appIds': [],
            'executionSelection': {'model': model, 'reasoningEffort': None}})
    def native(record):
        payload, = (provider_data/'provider-sessions').glob('*/*/ollama/' + record['nativeId'] + '.json')
        assert json.loads(payload.read_text())['conversation'] == record['session']['ref']['id']
        return payload

    disposable = start('Delete all native contexts of this chat')
    delete_route = '/sessions/' + disposable['id']
    first, stored = send(disposable, 'First admitted context')
    first_file = native(stored)
    options = owner.harness(delete_route + '/context-options')
    selected, = [item for item in options['connections'] if item['id'] == account['id']]
    fresh = owner.harness(delete_route + '/context', {'requestId': str(uuid.uuid4()), 'expectedRevision': options['selectionRevision'],
        'connectionId': selected['id'], 'expectedBinding': selected['bindingRevision'], 'mode': 'fresh', 'model': model, 'reasoningEffort': None})
    second, stored = send(fresh, 'Second admitted context')
    second_file = native(stored)
    assert first['sessionId'] != second['sessionId'] and first_file.is_file()
    storage_chat = start('Preserve this chat during optional storage cleanup')
    storage_route = '/sessions/' + storage_chat['id']
    marker = 'Retain this Harness transcript ' + uuid.uuid4().hex
    stored_run, stored = send(storage_chat, marker)
    rollout = native(stored)
    retained_bytes = rollout.read_bytes()
    settings = (provider_data/'connections.json').read_bytes()
    previous = None
    def progress():
        nonlocal previous
        receipt = owner.harness(delete_route + '/deletion')
        state = {field: receipt.get(field) for field in ('state', 'localErased', 'reason')}
        if state != previous:
            previous = state
            context['say']('Native context delete ' + json.dumps(state))
        return receipt if receipt['state'] == 'removed' else None

    def physical_summary(run):
        session_id, run_id, generation = run['sessionId'], run['ref']['id'], run['generation']
        state = rows(native_records, "SELECT occupied,json_extract(body,'$.nativeRemoval.erasing'),json_array_length(json_extract(body,'$.nativeRemoval.origins')),json_extract(body,'$.deleted') FROM execution_sessions WHERE id=?", (session_id,))
        attempts = rows(native_records, "SELECT due,json_extract(body,'$.snapshot.state'),json_extract(body,'$.snapshot.phase'),json_extract(body,'$.snapshot.writerScopeClosed'),json_extract(body,'$.workspaceRelease.state'),json_extract(body,'$.snapshot.effects.certainty') FROM execution_runs WHERE session=?", (session_id,))
        manifest = provider_data/'native-processes'/run_id/generation/'manifest.json'
        evidence = json.loads(manifest.read_text()) if manifest.is_file() else {}
        return {'session': state, 'runs': attempts, 'physical': {'manifest': bool(evidence),
            'sealed': evidence.get('sealed'), 'sdkStopped': evidence.get('sdkStopConfirmed'), 'spawns': len(evidence.get('spawns', []))}}

    accepted = owner.harness(delete_route, method='DELETE', expected=(200, 202))
    owner.harness(delete_route, expected=404)
    try:
        removed = context['wait_for'](progress, 90)
    except TimeoutError as error:
        facts = {'progress': previous, 'contexts': [physical_summary(run) for run in (first, second, stored_run)]}
        raise AssertionError('Native deletion remained pending: '+json.dumps(facts)) from error
    assert removed['requestId'] == accepted['requestId'] and removed['localErased']
    replay = owner.harness(delete_route, method='DELETE')
    assert replay['requestId'] == accepted['requestId'] and replay['cleanup'] == 'removed'
    assert not first_file.exists() and not second_file.exists() and rollout.read_bytes() == retained_bytes
    for run in [first, second]:
        assert not rows(native_records, 'SELECT 1 FROM execution_runs WHERE session=?', (run['sessionId'],))
        assert rows(native_records, "SELECT json_extract(body,'$.deleted') FROM execution_sessions WHERE id=?", (run['sessionId'],)) == [(1,)]
    assert {item[0] for item in rows(native_records, "SELECT id FROM execution_sessions WHERE json_extract(body,'$.session.nativeState')='available'")} == {stored_run['sessionId']}
    # Completeness of Harness's transcript is a prerequisite for this irreversible mode.
    # Wait on its existing history receipt before creating any short-lived review plans.
    def delivered():
        return not rows(native_records, 'SELECT 1 FROM history_backlog WHERE session=? AND bytes>0', (stored_run['sessionId'],))
    context['wait_for'](delivered, 90)
    batch = '/api/storage/cleanup/'
    scope = {'appId': provider_id, 'installationId': account['provider']['installationId']}
    def preview(mode):
        return owner.call(context['origin'], batch + 'preview', {**scope, 'mode': mode})['groups']
    def group(groups, group_id):
        return next(row for row in groups if row['ownerId'] == provider_id and row['groupId'] == group_id)
    for mode in ('cache', 'recoverable'):
        review = preview(mode)
        assert group(review, 'native-context')['state'] == 'protected'
        assert group(review, 'provider-settings')['state'] == 'protected'

    previous_review = None
    next_review = 0.0
    def eligible():
        nonlocal previous_review, next_review
        if time.monotonic() < next_review:
            return None
        next_review = time.monotonic() + 3
        review = preview('optional')
        assert group(review, 'provider-settings')['state'] == 'protected'
        selected = group(review, 'native-context')
        facts = {key: selected.get(key) for key in ('state', 'reason', 'eligibleFiles', 'eligibleBytes')}
        if facts != previous_review:
            previous_review = facts
            context['say']('Native context optional preview ' + json.dumps(facts))
        return selected if selected['state'] == 'eligible' and selected['eligibleFiles'] else None
    try:
        selected = context['wait_for'](eligible, 90)
    except TimeoutError as error:
        raise AssertionError('Optional native preview did not become eligible: ' + json.dumps({
            'preview': previous_review, 'attempt': physical_summary(stored_run)})) from error
    assert selected['eligibleBytes'] == rollout.stat().st_size and selected['eligibleFiles'] == 1
    pick = {key: selected[key] for key in ('ownerId', 'installationId', 'groupId', 'planDigest')}
    apply = {**scope, 'mode': 'optional', 'requestId': str(uuid.uuid4()), 'groups': [pick]}
    completed = owner.call(context['origin'], batch + 'apply', apply)
    result, = completed['results']
    assert result['state'] == 'completed' and result['removedBytes'] == selected['eligibleBytes'], {key: result.get(key) for key in ('state', 'reason', 'removedBytes')}
    assert owner.call(context['origin'], batch + 'apply', apply) == completed
    assert not rollout.exists() and all(file.read_text() == 'Locally installed package' for file in protected_files)
    assert (provider_data/'connections.json').read_bytes() == settings
    preserved = owner.harness(storage_route)
    assert preserved['providerExecution']['run']['ref'] == stored_run['ref']
    with owner.client.open(app_origin + '/api' + storage_route + '/events?after=0', timeout=35) as response:
        deadline = time.monotonic() + 35
        for line in response:
            assert time.monotonic() < deadline, 'Missing original Harness user message'
            if line.startswith(b'data: '):
                event = json.loads(line[6:])
                if event.get('type') == 'user_message' and event.get('text') == marker:
                    break
        else:
            raise AssertionError('The persisted Harness transcript did not replay')
    rejected = owner.harness(storage_route + '/messages', {'clientRequestId': str(uuid.uuid4()),
        'selectionRevision': preserved.get('selectionRevision', 0), 'text': 'Must require an explicit fresh context'}, expected=409)
    assert rejected['code'] in ('native_context_missing', 'native_session_missing'), rejected.get('code')
    assert not rollout.exists()
    assert rows(native_records, "SELECT json_extract(body,'$.session.nativeState') FROM execution_sessions WHERE id=?", (stored_run['sessionId'],)) == [('missing',)]
    assert {row[0] for row in rows(native_records, 'SELECT id FROM execution_runs WHERE session=?', (stored_run['sessionId'],))} == {stored_run['ref']['id']}
    context['say']('PASS: Harness Delete erased two actual Ollama contexts after Fresh and preserved a sibling. Core optional cleanup erased the retained native file, replayed the original Harness message, preserved provider settings and refused implicit resume.')
    if protected_files:
        context['say']('PASS: locally installed Codex plugin files survived both deletions.')
    verify_prepared_storage(context, owner, account['provider'], provider_data)


def verify_prepared_storage(context, owner, provider, data):
    app_id = provider['appId']
    scope = {'appId': app_id, 'installationId': provider['installationId'], 'mode': 'cache'}
    cache = data.parent / 'cache'
    assert cache.is_relative_to(context['root']) and not cache.is_symlink()
    runtime = cache / 'provider-runtime' / 'ollama-provider'
    staged_uploads = cache / 'attachment-upload-staging'
    staged_uploads.mkdir(exist_ok=True)
    assert runtime.is_dir() and not runtime.is_symlink()

    key, now = hashlib.sha256(b'local build fixture').hexdigest(), time.time()
    def generation(name, when, marker=True):
        directory = runtime / name
        directory.mkdir()
        (directory / 'bundle.json').write_text(json.dumps({
            'key': key, 'slug': 'ollama-provider', 'files': [['build-payload', 9]]
        }))
        (directory / 'build-payload').write_bytes(b'generated')
        if marker:
            with closing(sqlite3.connect(directory / '.generation-use.sqlite')) as database:
                database.executescript('CREATE TABLE generation(id INTEGER PRIMARY KEY); INSERT INTO generation VALUES (1);')
        os.utime(directory, (when, when))
        return directory

    retained = [generation('g-' + str(uuid.uuid4()), now + offset) for offset in (30, 60)]
    legacy = generation(key + '-' + str(uuid.uuid4()), now - 180)
    unowned = generation(key + '-' + str(uuid.uuid4()), now - 600, marker=False)
    builder = generation('.build-' + str(uuid.uuid4()), now - 500)
    expired = str(uuid.uuid4())
    active = str(uuid.uuid4())
    payload, final_byte = b't' * (512 * 1024), b'q'
    attachment_digest = hashlib.sha256(payload + final_byte).hexdigest()
    chunk_digest = hashlib.sha256(payload).hexdigest()
    fixtures = (expired, active)
    receipt_by_id = {}
    for upload_id, hours in zip(fixtures, (25, 1)):
        stage = staged_uploads / upload_id
        stage.mkdir()
        (stage / '0.chunk').write_bytes(payload)
        saved = data / 'attachments' / upload_id
        saved.mkdir(parents=True)
        receipt = json.dumps({
            'owner': {'userId': 'test-app-operator', 'principalId': 'test-principal', 'callerAppId': 'fixture.harness',
                      'callerInstallation': 'fixture-harness-installation'},
            'provider': provider,
            'metadata': {'digest': attachment_digest, 'sizeBytes': len(payload) + 1, 'mediaType': 'application/octet-stream', 'count': 2},
            'chunks': [{'index': 0, 'hash': chunk_digest, 'size': len(payload)}],
            'staging': {'version': 1, 'touchedAt': round((now - hours * 3600) * 1000)}
        }).encode()
        (saved / 'record.json').write_bytes(receipt)
        receipt_by_id[upload_id] = receipt

    def review():
        groups = owner.call(context['origin'], '/api/storage/cleanup/preview', scope)['groups']
        return {row['groupId']: row for row in groups if row['ownerId'] == app_id}

    def apply(*choices):
        picks = [{field: group[field] for field in ('ownerId', 'installationId', 'groupId', 'planDigest')}
                 for group in choices]
        body = {**scope, 'requestId': str(uuid.uuid4()), 'groups': picks}
        result = owner.call(context['origin'], '/api/storage/cleanup/apply', body)
        assert owner.call(context['origin'], '/api/storage/cleanup/apply', body) == result
        assert all(item['state'] == 'completed' for item in result['results']), result['results']
        return result['results']

    with closing(sqlite3.connect(builder/'.generation-use.sqlite')) as lease:
        lease.execute('BEGIN')
        lease.execute('SELECT id FROM generation').fetchone()
        groups = review()
        builds, uploads = groups['provider-runtime'], groups['attachment-upload-staging']
        assert builds['eligibleFiles'] == 3 and uploads['eligibleFiles'] == 1, (builds, uploads)
        assert uploads['eligibleBytes'] == len(payload)
        results = apply(builds, uploads)
        assert {item['groupId']: item['removedBytes'] for item in results} == {
            'provider-runtime': builds['eligibleBytes'], 'attachment-upload-staging': uploads['eligibleBytes']}
        assert builder.is_dir(), 'A detached builder still owns its staging'
    assert not legacy.exists() and not (staged_uploads/expired).exists()
    assert all(directory.is_dir() for directory in [unowned, *retained])
    assert (staged_uploads/active/'0.chunk').read_bytes() == payload
    for upload_id in fixtures:
        assert (data/'attachments'/upload_id/'record.json').read_bytes() == receipt_by_id[upload_id]
    stale = review()['provider-runtime']
    assert stale['eligibleFiles'] == 3 and apply(stale)[0]['removedBytes'] == stale['eligibleBytes']
    assert not builder.exists()
    context['say']('PASS: reviewed Core cache cleanup preserved live generation and transfer ownership, reclaimed an older hash-prefixed build and expired chunks, and replayed exact outcomes.')
