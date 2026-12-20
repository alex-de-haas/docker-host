"""End-to-end versioned storage migration, checkpoint, cold restore and cleanup using synthetic data."""
import copy
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import struct
import sys
import time
import urllib.request
import uuid
from zipfile import ZipFile


def check(ctx):
    base, root, request, run, wait, say = (ctx[key] for key in ('base', 'root', 'request', 'run', 'wait_for', 'say'))
    app_id = 'test.layout.samples'
    app_root = root / 'apps' / app_id
    assert app_root.resolve().is_relative_to(base.resolve())
    data, cache = app_root / 'data', app_root / 'cache'
    control = '/control/v1/apps/' + app_id
    port, test_key = ctx['free_port'](), uuid.uuid4().hex
    service_url = 'http://127.0.0.1:' + str(port)

    def mapping(env):
        return {'runtime': 'local', 'service': 'api', 'environment': env}
    def group(key, kind, paths, backup):
        return {'id': key, 'kind': kind, 'label': key.title(), 'description': 'Synthetic fixture ' + key,
                'paths': paths, 'backup': backup}
    executable = 'python' if os.name == 'nt' else 'python3'
    legacy = {'schemaVersion': 'app.0.1', 'id': app_id, 'name': 'Verified storage layout fixture', 'version': '0.1.0',
        'source': {'type': 'git', 'repository': ctx['repository'], 'branch': 'main'},
        'runtimeProfiles': [{'key': 'local', 'type': 'localCommand', 'default': True}], 'defaultRuntime': 'local',
        'services': [{'key': 'api', 'runtimes': {'local': {'type': 'localCommand', 'workingDirectory': '.',
            'command': executable + ' scripts/fixtures/storage-layout-owner.py', 'environment': {'FIXTURE_TEST_KEY': test_key},
            'ports': [{'key': 'http', 'containerPort': 7075, 'localPort': port, 'protocol': 'http', 'public': True}],
            'healthcheck': {'type': 'http', 'port': 7075, 'path': '/health', 'timeoutSeconds': 5}}}}],
        'endpoints': [{'key': 'http', 'service': 'api', 'port': 'http', 'protocol': 'http', 'public': True}],
        'data': {'enabled': True, 'targets': [mapping('MODELS')]}, 'cache': {'enabled': True, 'targets': [mapping('FIXTURE_CACHE')]}}
    updated = copy.deepcopy(legacy)
    updated['source']['commit'] = run(['git', 'rev-parse', 'HEAD'], ctx['remote']).strip()
    updated.update(schemaVersion='app.0.3', version='0.2.0', provides=['storage-maintenance'],
        interfaces={'storage-maintenance': [{'key': 'default', 'endpoint': 'http', 'path': '/storage',
                    'version': 1, 'capabilities': ['preview', 'apply']}]})
    updated['data']['targets'] = [mapping('HOSTY_APP_DATA_DIR')]
    updated['cache']['targets'] = [mapping('MODELS')]
    weights = group('weights', 'recoverable', ['cache/models'], 'exclude')
    weights.update(cleanupInterface='default', recovery='The fixture restores its pinned synthetic weight at startup.')
    updated['storageGroups'] = {'version': 2, 'revision': 1,
        'groups': [weights, group('settings', 'essential', ['data/settings'], 'include'),
                   group('catalog', 'essential', ['data/catalog', 'cache/portable'], 'include'),
                   group('scratch', 'cache', ['data/scratch'], 'exclude')],
        'migrations': [{'id': 'relocate-weights', 'fromRevision': 0, 'groupId': 'weights', 'from': 'data/models',
                        'to': 'cache/models', 'service': 'api', 'environment': 'MODELS'}]}

    def write(path, contents):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)

    def service(path, body=None):
        req = urllib.request.Request(service_url + path, data=None if body is None else json.dumps(body).encode(),
            headers={'Content-Type': 'application/json', 'X-Fixture-Key': test_key})
        with urllib.request.urlopen(req, timeout=15) as res:
            return json.load(res)

    def lifecycle(action):
        run([ctx['cli'], '--data-root', root, 'apps', action, app_id])
        if action == 'start':
            wait(lambda: request('/api/apps/' + app_id + '/health')['status'] == 'healthy', 60)
        else:
            wait(lambda: next(a for a in request('/api/apps')['apps'] if a['id'] == app_id)['runtimeState'] == 'stopped', 40)

    def manifest_file(value):
        path = base / ('storage-layout-' + value['version'] + '.json')
        path.write_text(json.dumps(value))
        return path

    def error_code(error):
        return json.loads(str(error).split(': ', 1)[1].split(' ', 1)[1])['code']

    def update(value):
        plan = request(control + '/update/plan', {'manifestPath': str(manifest_file(value))}, control=True)
        assert plan['planDigest'] and plan['willCreatePreUpdateBackup']
        return request(control + '/update', {'planDigest': plan['planDigest']}, control=True)

    def checkpoint():
        started = time.perf_counter()
        record = request(control + '/backups', {}, control=True)['backup']
        return record, round((time.perf_counter() - started) * 1000, 1)

    def archive(record, expected, stage, duration=None):
        path = Path(record['archivePath'])
        assert path.resolve().is_relative_to((root / 'backups' / app_id).resolve()), stage
        with ZipFile(path) as zip_file:
            assert zip_file.testzip() is None
            entries = {v.filename: v for v in zip_file.infolist() if not v.is_dir()}
            if 'hosty-backup.json' in entries:
                entries.pop('hosty-backup.json')
                index = json.loads(zip_file.read('hosty-backup.json'))
                assert index['coverage'] == record['coverage'] and index['coverage']['layoutRevision'] == 1
                assert {g['id']: g['backup'] for g in index['coverage']['groups']} == {
                    'weights': 'exclude', 'catalog': 'include', 'settings': 'include', 'scratch': 'exclude'}
                assert index['files'] == len(expected) and index['bytes'] == sum(map(len, expected.values()))
                inventory = hashlib.sha256()
                for entry in zip_file.infolist():
                    if entry.filename == 'hosty-backup.json':
                        continue
                    name = entry.filename.encode()
                    inventory.update(struct.pack('>Iq', len(name), entry.file_size) + name)
                    if not entry.is_dir():
                        inventory.update(hashlib.sha256(zip_file.read(entry)).digest())
                assert inventory.hexdigest().upper() == index['sha256'].upper()
            else:
                assert record.get('coverage') is None
            assert set(entries) == set(expected), (stage, sorted(entries), sorted(expected))
            for name, payload in expected.items():
                assert zip_file.read(name) == payload, (stage, name)
            measurement = {'logicalInputBytes': sum(v.file_size for v in entries.values()),
                           'compressedEntryBytes': sum(v.compress_size for v in entries.values()), 'zipFileBytes': path.stat().st_size}
        if duration is not None:
            measurement['observedBackupMs'] = duration
        say(stage + ' ' + json.dumps(measurement, sort_keys=True))
        return measurement

    def restore(record):
        return request(control + '/backups/' + record['backupId'] + '/restore', {'createPreRestoreBackup': False}, control=True)

    def recount():
        previous = request('/api/storage').get('snapshot') or {}
        request('/api/storage/refresh', {'requestId': str(uuid.uuid4())})
        def finished():
            state = request('/api/storage')
            snapshot = state.get('snapshot')
            if state['isScanning'] or not snapshot or snapshot['id'] == previous.get('id'):
                return None
            [resource] = [res for res in snapshot['resources'] if res['appId'] == app_id and res['kind'] == 'app']
            return resource
        return wait(finished, 60)

    blob = hashlib.shake_256(b'storage-layout-weight').digest(1024 * 1024)
    settings = b'{"wanted":true,"selected":"fixture"}'
    catalog = b'catalog-v1-bytes'
    offline = b'portable admin catalog'
    unknown = b'default essential data'
    scratch = b'private derived staging'
    old_entries = {'settings/wanted.json': settings, 'catalog/items': catalog, 'opaque.txt': unknown,
                   'models/fixture.bin': blob, 'scratch/working': scratch}
    grouped_entries = {'groups/settings/0/wanted.json': settings, 'groups/catalog/0/items': catalog,
                       'groups/catalog/1/offline.pack': offline, 'unclassified/opaque.txt': unknown}
    say('Storage layout fixture ' + json.dumps({'os': platform.system(), 'architecture': platform.machine(),
        'parentManagedChild': ctx['managed'], 'python': sys.version.split()[0]}))
    run([ctx['cli'], '--data-root', root, 'apps', 'install', manifest_file(legacy), '--runtime', 'local', '--no-autostart'])
    for name, payload in old_entries.items():
        write(data / name, payload)
    write(cache / 'portable/offline.pack', offline)
    write(cache / 'unclaimed/cache.bin', b'outside every backup')
    lifecycle('start')
    assert Path(service('/health')['models']).resolve() == (data / 'models').resolve()
    legacy_backup, legacy_ms = checkpoint()
    first = archive(legacy_backup, old_entries, 'legacyManualCheckpoint', legacy_ms)
    source, destination = data / 'models/fixture.bin', cache / 'models/fixture.bin'
    write(destination, b'divergent managed destination')
    try:
        update(updated)
    except RuntimeError as error:
        assert error_code(error) == 'storage_migration_conflict', str(error)[:300]
    else:
        raise AssertionError('The conflicting storage destination was accepted.')
    assert source.read_bytes() == blob and destination.read_bytes() == b'divergent managed destination'
    assert json.loads((app_root / 'manifest.json').read_text())['version'] == legacy['version']
    assert service('/health')['installed'], 'Previous running installation was not restored after migration conflict.'
    destination.unlink()
    destination.parent.rmdir()
    old_pid = service('/health')['pid']
    failed = copy.deepcopy(updated)
    failed['version'] = '0.1.9'
    failed['services'][0]['runtimes']['local']['environment']['FIXTURE_FAIL_AFTER_WRITING_WEIGHT'] = '1'
    try:
        update(failed)
    except RuntimeError as error:
        # The process can exit during adapter startup or while Core is waiting for readiness.
        assert error_code(error) in ('local_command_start_failed', 'app_start_service_exited'), str(error)[:300]
    else:
        raise AssertionError('A candidate that overwrote its model and exited before readiness was accepted.')
    wait(lambda: request('/api/apps/' + app_id + '/health')['status'] == 'healthy')
    previous = service('/health')
    assert Path(previous['models']).resolve() == source.parent.resolve() and previous['pid'] != old_pid and previous['installed']
    state = next(a for a in request('/api/apps')['apps'] if a['id'] == app_id)
    assert state['runtimeState'] == 'running' and state['version'] == legacy['version']
    assert json.loads((app_root / 'manifest.json').read_text())['version'] == legacy['version']
    assert source.read_bytes() == blob and not destination.exists()
    [retained] = list(cache.glob('.hosty-storage-rollback-*/fixture.bin'))
    assert retained.read_bytes() == b'retained candidate model output'
    say('Verified rollback of a failed candidate after a real write through its new binding; the old runtime resumed and changed bytes were retained.')
    update(updated)
    pre_updates = [v for v in request(control + '/backups', control=True)['backups'] if v['reason'] == 'pre-update']
    assert len(pre_updates) == 2 and retained.read_bytes() == b'retained candidate model output'
    for number, record in enumerate(pre_updates, 1):
        archive(record, old_entries, 'legacyUpdateCheckpoint' + str(number))
    wait(lambda: request('/api/apps/' + app_id + '/health')['status'] == 'healthy')
    assert Path(service('/health')['models']).resolve() == destination.parent.resolve() and service('/health')['installed']
    assert destination.read_bytes() == blob and not source.exists()
    assert (cache / 'unclaimed/cache.bin').read_bytes() == b'outside every backup'
    grouped, grouped_ms = checkpoint()
    second = archive(grouped, grouped_entries, 'groupedManualCheckpoint', grouped_ms)
    assert second['logicalInputBytes'] < first['logicalInputBytes'] - len(blob) and second['zipFileBytes'] < first['zipFileBytes']
    owner_record = service('/fixture/checkpoint', {})
    assert owner_record['reason'] == 'app-initiated'
    owner_backup = next(r for r in request(control + '/backups', control=True)['backups'] if r['backupId'] == owner_record['backupId'])
    archive(owner_backup, grouped_entries, 'groupedOwnerCheckpoint')

    observed_before = recount()
    def observed_weight(resource, field='logicalBytes'):
        return next((p[field] for p in resource['parts'] if (p.get('group') or {}).get('id') == 'weights'),
                    None if field == 'allocatedBytes' and resource['allocatedBytes'] is None else 0)
    assert observed_weight(observed_before) == len(blob)
    scope = {'appId': app_id, 'installationId': observed_before['installationId']}
    def review(mode):
        return request('/api/storage/cleanup/preview', {**scope, 'mode': mode})['groups']
    assert not any(g['groupId'] == 'weights' and g['state'] == 'eligible' for g in review('cache'))
    service('/fixture/busy', {'busy': True})
    [busy] = [g for g in review('optional') if g['groupId'] == 'weights']
    assert busy['state'] != 'eligible' and destination.read_bytes() == blob
    service('/fixture/busy', {'busy': False})
    [candidate] = [g for g in review('optional') if g['groupId'] == 'weights']
    assert candidate['state'] == 'eligible' and candidate['eligibleFiles'] == 1 and candidate['eligibleBytes'] == len(blob)
    chosen = {k: candidate[k] for k in ('ownerId', 'installationId', 'groupId', 'planDigest')}
    approved = {**scope, 'mode': 'optional', 'requestId': str(uuid.uuid4()), 'groups': [chosen]}
    result = request('/api/storage/cleanup/apply', approved)
    assert len(result['results']) == 1 and result['results'][0]['removedBytes'] == len(blob), result
    assert not destination.exists() and (data / 'settings/wanted.json').read_bytes() == settings
    observed_after = recount()
    assert observed_weight(observed_after) == 0
    say('ownerCleanup ' + json.dumps({'ownerEligibleBytes': candidate['eligibleBytes'], 'observedBeforeBytes': observed_weight(observed_before),
        'observedAllocatedBeforeBytes': observed_weight(observed_before, 'allocatedBytes'),
        'removedBytes': result['results'][0]['removedBytes'], 'observedAfterBytes': observed_weight(observed_after),
        'observedAllocatedAfterBytes': observed_weight(observed_after, 'allocatedBytes')}))

    lifecycle('stop')
    for path in [data / 'settings/wanted.json', data / 'catalog/items', cache / 'portable/offline.pack', data / 'opaque.txt']:
        write(path, b'newer bytes outside the checkpoint')
    write(data / 'scratch/working', b'newer excluded live bytes')
    restore(grouped)
    assert (data / 'settings/wanted.json').read_bytes() == settings and (data / 'catalog/items').read_bytes() == catalog
    assert (cache / 'portable/offline.pack').read_bytes() == offline and (data / 'opaque.txt').read_bytes() == unknown
    assert (data / 'scratch/working').read_bytes() == b'newer excluded live bytes'
    assert (cache / 'unclaimed/cache.bin').read_bytes() == b'outside every backup'
    assert not destination.exists()
    lifecycle('start')
    assert service('/health')['installed'] and destination.read_bytes() == blob
    assert request('/api/storage/cleanup/apply', approved)['results'][0]['removedBytes'] == len(blob) and destination.read_bytes() == blob
    lifecycle('stop')
    shutil.rmtree(destination.parent)
    restore(legacy_backup)
    assert destination.read_bytes() == blob and not source.exists(), 'Restoring a legacy archive did not adopt its target layout.'
    assert (data / 'settings/wanted.json').read_bytes() == settings and (cache / 'unclaimed/cache.bin').is_file()
    lifecycle('start')
    assert service('/health')['installed'] and Path(service('/health')['models']).resolve() == destination.parent.resolve()
    # A patch release with the same adopted layout must never reclaim newly written source-side bytes.
    fresh = b'unclassified since relocation'
    write(source.parent / 'later.bin', fresh)
    patched = copy.deepcopy(updated)
    patched['version'] = '0.2.1'
    update(patched)
    assert destination.read_bytes() == blob and (source.parent / 'later.bin').read_bytes() == fresh
    assert service('/health')['installed']
    lifecycle('stop')
    # Simulate a cold app volume on the stopped, synthetic installation. The backup
    # and installation registry are held by Core outside these private roots.
    for attempt in range(1, 4):
        for directory in (data, cache):
            assert directory.parent == app_root and directory.is_dir() and not directory.is_symlink()
            shutil.rmtree(directory)
            directory.mkdir()
        restore(grouped)
        assert (data / 'settings/wanted.json').read_bytes() == settings and (data / 'catalog/items').read_bytes() == catalog
        assert (cache / 'portable/offline.pack').read_bytes() == offline and (data / 'opaque.txt').read_bytes() == unknown
        assert not destination.exists() and not (cache / 'unclaimed/cache.bin').exists() and not (data / 'scratch/working').exists()
        lifecycle('start')
        assert service('/health')['installed'] and destination.read_bytes() == blob
        lifecycle('stop')
        say('Cold restore into empty data and cache passed, attempt ' + str(attempt) + ' of 3')
    say('PASS: original and adopted layout, conflict rollback, full and grouped checkpoints, idle cleanup, cold restore and exact replay.')

    # A stopped app stays installed. Only a separate, reviewed request after uninstall
    # can remove its retained private tree. The original archive is outside that tree.
    def folders():
        return request('/api/storage/cleanup/preview', {'mode': 'uninstalled'})['groups']
    assert not any(row['ownerId'] == app_id for row in folders())
    run([ctx['cli'], '--data-root', root, 'apps', 'remove', app_id])
    assert (data / 'settings/wanted.json').read_bytes() == settings
    [folder] = [row for row in folders() if row['ownerId'] == app_id]
    assert folder['source'] == 'app-folder' and folder['state'] == 'eligible', folder.get('reason')
    assert folder['eligibleBytes'] >= len(blob)
    choice = {key: folder[key] for key in ('ownerId', 'source', 'groupId', 'planDigest')}
    removal = {'mode': 'uninstalled', 'requestId': str(uuid.uuid4()), 'groups': [choice]}
    receipt = request('/api/storage/cleanup/apply', removal)
    assert receipt['results'][0]['state'] == 'completed' and not app_root.exists(), receipt
    assert request('/api/storage/cleanup/apply', removal) == receipt
    assert Path(grouped['archivePath']).is_file()
    say('PASS: reviewed uninstalled folder deletion, backup preservation and exact replay.')
