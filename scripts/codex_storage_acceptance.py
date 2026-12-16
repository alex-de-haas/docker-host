"""Exercise a synthetic old Codex installation through Core update, checkpoint and cold restore."""
import base64
from contextlib import contextmanager
import hashlib
import http.server
import json
import pathlib
import shutil
import subprocess
import sys
import threading
import uuid
import zipfile

DISCOVERY = ('remote_plugin_catalog', 'codex_apps_tools', 'codex_apps_server_info', 'codex_app_directory')


def check(context):
    root, base, workspace = (context[k] for k in ('root', 'base', 'workspace'))
    request, wait_for, run, say, cli = (context[k] for k in ('request', 'wait_for', 'run', 'say', 'cli'))
    provider = workspace/'apps/codex-provider'
    current = json.loads((provider/'manifest.json').read_text())
    current['source']['repository'] = context['repository']
    app_id = current['id']
    assert app_id not in {app['id'] for app in request('/api/apps')['apps']}
    current_path = base/'codex-storage-current.json'
    legacy = {k: v for k, v in current.items() if k not in ('storageGroups', 'backup')}
    legacy['provides'] = [role for role in legacy['provides'] if role != 'storage-maintenance']
    legacy['interfaces'] = {k: v for k, v in legacy['interfaces'].items() if k != 'storage-maintenance'}
    legacy['version'] = '0.0.1'
    legacy_path = base/'codex-storage-legacy.json'
    legacy_path.write_text(json.dumps(legacy))
    # Only the synthetic manifest loads the test transport. The release provider and Core use their real code.
    runtime = current['services'][0]['runtimes']['local']
    runtime['command'] = runtime['command'].replace('node ', 'node --import ./scripts/fixtures/codex-marketplace-fetch.mjs ', 1)
    runtime.setdefault('environment', {})['HOSTY_TEST_CURATED_GITHUB'] = str(base/'curated-github.json')
    current_path.write_text(json.dumps(current))
    run([cli, '--data-root', root, 'apps', 'install', legacy_path, '--runtime', 'local', '--no-autostart'])
    app = root/'apps'/app_id
    data, cache = app/'data', app/'cache'
    assert app.resolve().is_relative_to(root.resolve()) and root.resolve().is_relative_to(base.resolve())
    session, peer_session = str(uuid.uuid4()), str(uuid.uuid4())
    short_home = 'native-sessions/' + session + '/'
    home = data/'native-sessions'/session
    fixture_home = base/'native-client-home'
    fixture_home.mkdir(mode=0o700)
    env = {**context['env'], 'HOME': str(fixture_home), 'USERPROFILE': str(fixture_home),
           'XDG_CONFIG_HOME': str(fixture_home/'config'), 'NODE_ENV': 'test', 'GIT_ALLOW_PROTOCOL': 'file',
           'GIT_AUTHOR_NAME': 'Fixture', 'GIT_AUTHOR_EMAIL': 'fixture@example.test',
           'GIT_COMMITTER_NAME': 'Fixture', 'GIT_COMMITTER_EMAIL': 'fixture@example.test',
           'HTTPS_PROXY': 'http://127.0.0.1:1', 'HTTP_PROXY': 'http://127.0.0.1:1',
           'ALL_PROXY': 'http://127.0.0.1:1', 'NO_PROXY': '127.0.0.1,localhost'}
    for name in ('CODEX_HOME', 'HOSTY_HARNESS_CODEX_COMMAND', 'OPENAI_API_KEY', 'CODEX_API_KEY'):
        env.pop(name, None)

    observations = []

    class Model(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != '/v1/responses':
                self.send_error(404)
                return
            size = int(self.headers.get('Content-Length', '0'))
            assert 0 < size <= 8 * 1024 * 1024
            observations.append({'encoding': self.headers.get('Content-Encoding', ''),
                                 'body': base64.b64encode(self.rfile.read(size)).decode()})
            self.reply(400, {'error': {'message': 'End of local model fixture.'}})

        def do_GET(self):
            if self.path == '/observations':
                self.reply(200, observations)
            else:
                self.send_error(404)

        def reply(self, status, value):
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(value).encode())

        def log_message(self, *args):
            pass

    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model) as model:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        origin = f'http://127.0.0.1:{model.server_port}'

        def native_args(action, native_session):
            receipt = base/('codex-storage-thread-' + native_session + '.json')
            return ['node', '--import', 'tsx', 'test/cold-storage-session.mjs', action,
                    str(data), str(cache), native_session, origin, str(receipt)]

        def native(action, native_session=session, args=(), overrides=None):
            command = native_args(action, native_session) + list(args)
            if action == 'offline-skill' and sys.platform == 'darwin':
                command = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)', *command]
            elif action == 'invoke-skill' and sys.platform == 'darwin':
                policy = f'(version 1)(allow default)(deny network*)(allow network-outbound (remote tcp "localhost:{model.server_port}"))'
                command = ['/usr/bin/sandbox-exec', '-p', policy, *command]
            subprocess.run(command, cwd=provider, env={**env, **(overrides or {})}, check=True, timeout=70)

        def lifecycle(action):
            run([cli, '--data-root', root, 'apps', action, app_id])
            if action == 'start':
                wait_for(lambda: request('/api/apps/' + app_id + '/health')['status'] == 'healthy', 240)
            else:
                wait_for(lambda: next(item for item in request('/api/apps')['apps'] if item['id'] == app_id)['runtimeState'] == 'stopped', 90)

        def running_pid():
            health = request('/api/apps/' + app_id + '/health')
            assert health['status'] == 'healthy'
            [service] = health['services']
            assert service['processId'] > 0
            return service['processId']

        control = '/control/v1/apps/' + app_id
        native('seed')
        native('seed', peer_session)
        assert not observations, 'Seeding a native thread should not submit a model turn'
        assert list(home.glob('state*.sqlite')) and list((home/'sessions').rglob('*.jsonl'))
        payloads = {}
        for i, name in enumerate(DISCOVERY):
            relative = 'cache/' + name + '/storage-fixture.bin'
            path = home/relative
            path.parent.mkdir(exist_ok=True, parents=True)
            assert not path.parent.is_symlink() and path.parent.resolve().is_relative_to(home.resolve())
            # Stable incompressible samples make removed ZIP payload measurable.
            payloads[relative] = hashlib.shake_256(name.encode()).digest(65536 + i)
            path.write_bytes(payloads[relative])
        peer = data/'native-sessions'/peer_session
        peer_payload = b'independent-session-catalog'
        peer_file = peer/'cache'/DISCOVERY[0]/'storage-fixture.bin'
        peer_file.parent.mkdir(parents=True, exist_ok=True)
        peer_file.write_bytes(peer_payload)
        durable = {
            'cache/unclassified/opaque.bin': b'unknown app data',
            'history.jsonl': b'{"text":"synthetic history fixture"}\n',
        }
        for relative, contents in durable.items():
            path = home/relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(contents)
        package = 'plugins/cache/storage-fixture/offline-only/1.0.0/'
        for relative in ('.codex-plugin/plugin.json', 'skills/offline-fixture/SKILL.md'):
            durable[package + relative] = (home/package/relative).read_bytes()
        config = (home/'config.toml').read_bytes()

        settings_path = data/'connections.json'
        settings = b'{"version":1,"connections":[],"retiredKeys":[]}'
        settings_path.write_bytes(settings)

        def check_archive(record, before):
            archive = pathlib.Path(record['archivePath'])
            assert archive.resolve().is_relative_to((root/'backups'/app_id).resolve())
            with zipfile.ZipFile(archive) as bundle:
                entries = set(bundle.namelist())
                if not before:
                    assert record['coverage'] == {'version': 1, 'mode': 'settings-only', 'files': ['connections.json']}
                    assert entries == {'connections.json'} and bundle.read('connections.json') == settings
                    return
                group_bytes = {name: 0 for name in DISCOVERY}
                other_bytes = 0
                for entry in bundle.infolist():
                    parts = pathlib.PurePosixPath(entry.filename).parts
                    if len(parts) >= 4 and parts[0] == 'native-sessions' and parts[2] == 'cache' and parts[3] in group_bytes:
                        group_bytes[parts[3]] += entry.compress_size
                    else:
                        other_bytes += entry.compress_size
                assert all(amount > 0 for amount in group_bytes.values()), group_bytes
                say(f'ZIP legacy compressed bytes by discovery directory: {group_bytes}; other entries: {other_bytes}')
                peer_entry = f'native-sessions/{peer_session}/cache/{DISCOVERY[0]}/storage-fixture.bin'
                assert bundle.read(peer_entry) == peer_payload
                for relative, contents in durable.items():
                    assert bundle.read(short_home + relative) == contents
                assert bundle.read(short_home + 'config.toml') == config
                assert any(e.startswith(short_home + 'state') and e.endswith('.sqlite') for e in entries)
                assert any(e.startswith(short_home + 'sessions/') and e.endswith('.jsonl') for e in entries)
                for relative, contents in payloads.items():
                    assert bundle.read(short_home + relative) == contents
                    assert bundle.getinfo(short_home + relative).compress_size >= len(contents) * 0.95

        @contextmanager
        def legacy_reader():
            holding = base/('codex-storage-thread-' + session + '.json.holding')
            holding.unlink(missing_ok=True)
            readable = base/('codex-storage-thread-' + session + '.json.readable')
            readable.unlink(missing_ok=True)
            with subprocess.Popen(native_args('hold', session), cwd=provider, env=env, stdin=subprocess.PIPE) as reader:
                try:
                    def ready():
                        if reader.poll() is not None:
                            raise RuntimeError('Old native reader exited before the readiness check')
                        return holding.exists()
                    wait_for(ready, 20)
                    yield reader, readable
                finally:
                    reader.stdin.close()
                    try:
                        reader.wait(timeout=20)
                    except subprocess.TimeoutExpired:
                        reader.kill()
                        reader.wait()
                assert reader.returncode == 0

        originals = {name: (home/'cache'/name).stat() for name in DISCOVERY}

        def check_originals():
            for name, original in originals.items():
                directory = home/'cache'/name
                assert directory.resolve().is_relative_to(home.resolve())
                assert directory.stat().st_ino == original.st_ino and directory.stat().st_dev == original.st_dev
                assert (directory/'storage-fixture.bin').read_bytes() == payloads[f'cache/{name}/storage-fixture.bin']

        def update():
            plan = request(control + '/update/plan', {'manifestPath': str(current_path)}, control=True)
            assert plan['planDigest'] and plan['willCreatePreUpdateBackup'] and plan['requiresReview']
            assert plan.get('backupCoverage') is None
            assert plan['targetBackupCoverage'] == {'version': 1, 'mode': 'settings-only', 'files': ['connections.json']}
            request(control + '/update', {'planDigest': plan['planDigest']}, control=True)

        backup_root = root/'backups'/app_id
        installed_manifest = (app/'manifest.json').read_bytes()
        assert json.loads(installed_manifest)['version'] == legacy['version']

        def backup_files():
            return set(backup_root.glob('*'))

        def check_busy_update(initial_state, reader, readable):
            if initial_state == 'running':
                lifecycle('start')
                old_pid = running_pid()
            prior_files = backup_files()
            try:
                update()
            except RuntimeError as error:
                prefix = control + '/update: 409 '
                assert str(error).startswith(prefix), str(error)
                assert json.loads(str(error)[len(prefix):])['code'] == 'backup_source_busy'
            else:
                raise AssertionError('The update succeeded while the old native process exclusively held a source file')
            assert backup_files() == prior_files
            assert (app/'manifest.json').read_bytes() == installed_manifest
            assert not request(control + '/backups', control=True)['backups']
            old = next(item for item in request('/api/apps')['apps'] if item['id'] == app_id)
            assert old['version'] == legacy['version'] and old['runtimeState'] == initial_state, old['runtimeState']
            assert old['operationStatus'] == 'failed' and old['lastOperation'] == 'update'
            assert old['updateProgress']['stage'] == 'failed'
            if initial_state == 'running':
                assert running_pid() != old_pid, 'Core should have restarted the old service on its original installation'
            say(f"Blocked legacy update: runtime={old['runtimeState']}, operation={old['operationStatus']}")
            check_originals()
            assert reader.poll() is None
            # Have that same live process read the same durable native thread again after the refused update.
            reader.stdin.write(b'read\n')
            reader.stdin.flush()
            wait_for(readable.exists, 15)
            if initial_state == 'running':
                # Stop the restored old package while the reader still guards its original paths.
                lifecycle('stop')

        for initial_state in ('stopped', 'running'):
            with legacy_reader() as (reader, readable):
                check_busy_update(initial_state, reader, readable)
        say('PASS: locked stopped and running legacy updates returned backup_source_busy, preserved both prior runtime states and left no incomplete ZIP or lost native thread')

        update()
        backups = request(control + '/backups', control=True)['backups']
        [before] = [record for record in backups if record['reason'] == 'pre-update']
        check_archive(before, True)
        say('PASS: first completed update checkpoint contains all four populated legacy discovery directories, exact plugin files and native thread history')

        with legacy_reader() as (reader, _):
            lifecycle('start')
            provider_pid = running_pid()
            assert reader.poll() is None, 'The old native reader must still be alive'
            check_originals()
        say('PASS: healthy updated provider preserved the original discovery directories while a real legacy native reader held the first session')

        def migrated():
            for relative, contents in payloads.items():
                source = home/relative
                target = cache/'codex-native-sessions'/session/pathlib.Path(relative).relative_to('cache')
                if not target.is_file() or not source.is_file() or not source.parent.samefile(target.parent):
                    return False
                assert source.read_bytes() == contents and target.read_bytes() == contents
            target = cache/'codex-native-sessions'/peer_session/DISCOVERY[0]/'storage-fixture.bin'
            return target.is_file() and peer_file.samefile(target) and target.read_bytes() == peer_payload

        wait_for(migrated, 90)
        assert running_pid() == provider_pid
        say('PASS: the same running provider retried and migrated retained bytes after reader exit without a restart request')
        if sys.platform in ('darwin', 'linux'):
            from codex_marketplace_acceptance import check as check_marketplace
            def retained():
                assert all((home/name).read_bytes() == contents for name, contents in durable.items())
                assert (home/'config.toml').read_bytes() == config and settings_path.read_bytes() == settings
            check_marketplace(context, app_id, session, native, lifecycle, running_pid, legacy_reader, retained)
        lifecycle('stop')
        after = request(control + '/backups', {}, control=True)['backup']
        check_archive(after, False)
        say(f"Completed fixture ZIP sizes in bytes: legacy={before['archiveSize']}, migrated={after['archiveSize']}")
        assert (home/'config.toml').read_bytes() == config
        # Only this fixture's stopped provider/cache is removed. Core itself restores app data.
        shutil.rmtree(cache)
        for native_session in (session, peer_session):
            source = base/('fixture-marketplace-' + native_session)
            if source.is_dir():
                shutil.rmtree(source)
        settings_path.write_bytes(b'{"version":1,"connections":[]}')
        (home/'post-checkpoint-only').write_text('retained across settings-only restore')
        request(control + '/backups/' + after['backupId'] + '/restore', {'createPreRestoreBackup': False}, control=True)
        assert settings_path.read_bytes() == settings
        assert (home/'post-checkpoint-only').is_file() and not (cache/'codex-native-sessions').exists()
        assert all((home/name).read_bytes() == contents for name, contents in durable.items())
        assert (home/'config.toml').read_bytes() == config
        lifecycle('start')
        lifecycle('stop')
        native('resume')
        observations.clear()
        native('resume', peer_session)
        assert all((home/name).read_bytes() == contents for name, contents in durable.items())
        assert all(not (home/relative).exists() for relative in payloads)
        say('PASS: only settings entered the new ZIP; restoring them preserved subsequent data, local plugins and both native threads with an empty cache')
        model.shutdown()
