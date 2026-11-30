"""Documents acceptance in the existing managed Core fixture; no ordinary user data or credentials."""
import base64
import hashlib
import http.cookiejar
import json
import os
import time
import pathlib
import queue
import threading
import urllib.parse
import urllib.request
import uuid
import subprocess
import statistics
from concurrent.futures import ThreadPoolExecutor


def check(context):
    base, root, workspace, remote = (context[key] for key in ('base', 'root', 'workspace', 'remote'))
    run, request, say, wait_for = (context[key] for key in ('run', 'request', 'say', 'wait_for'))
    origin, password, cli = (context[key] for key in ('origin', 'password', 'cli'))
    relative = 'docs/features/documents-acceptance/plan.md'
    def markdown(done):
        return ('---\nstatus: In Progress\ncreated: 2026-10-26\nupdated: 2026-10-26\n'
                'summary: Isolated source progress acceptance.\n---\n# Documents acceptance\n'
                '## Deliverables\n' + ''.join(f'- [{"x" if number <= done else " "}] D{number}. Item {number}\n' for number in range(1, 11)))
    def commit(directory, message):
        run(['git', 'add', '.'], directory)
        run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', message], directory)
        return run(['git', 'rev-parse', 'HEAD'], directory).strip()
    target = remote/relative
    target.parent.mkdir(parents=True)
    target.write_text(markdown(3))
    probe = os.environ.get('HOSTY_DOCUMENTS_CPU_PROBE') == '1'
    if probe:
        for index in range(249):
            page = remote/f'docs/reviews/2026-10-27-load-{index}.md'
            page.parent.mkdir(parents=True, exist_ok=True)
            page.write_text(f'# Load fixture {index}\n\n' + 'Stable source content.\n' * 50)
    manifest = json.loads((workspace/'apps/documents/manifest.json').read_text())
    manifest['source']['repository'] = context['repository']
    # Keep manifest-relative skills and assets beside the fixture manifest.
    manifest_path = remote/'apps/documents/manifest.json'
    manifest_path.write_text(json.dumps(manifest))
    commit(remote, 'Add isolated document fixture')
    run(['git', 'update-server-info'], remote)
    app = manifest['id']
    run([cli, '--data-root', root, 'apps', 'install', manifest_path, '--runtime', 'docker', '--no-autostart'])
    run([cli, '--data-root', root, 'apps', 'start', app])
    wait_for(lambda: request('/api/apps/'+app+'/health')['status'] == 'healthy', 180)
    link = json.loads(run([cli, '--data-root', root, 'apps', 'open', app, '--format', 'json']))['url']
    parsed = urllib.parse.urlparse(link)
    app_origin = urllib.parse.urlunparse((parsed.scheme, parsed.netloc, '', '', '', ''))
    jar = http.cookiejar.CookieJar()
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar))
    form = urllib.parse.urlencode({'email':'activation-fixture@example.test','password':password,'returnTo':'/api/auth/session'}).encode()
    with client.open(urllib.request.Request(origin+'/login', data=form, headers={'Content-Type':'application/x-www-form-urlencoded','Origin':origin}), timeout=30) as response:
        response.read()
    def call(host, path, body=None, csrf=None, method=None):
        headers={'Content-Type':'application/json','Origin':host}
        if csrf: headers['X-Hosty-CSRF']=csrf
        with client.open(urllib.request.Request(host+path, data=json.dumps(body).encode() if body is not None else None, headers=headers, method=method), timeout=180) as response:
            return json.load(response)
    assert call(origin, '/api/auth/session')['authenticated']
    csrf = call(origin, '/api/auth/csrf')['token']
    verifier = uuid.uuid4().hex + uuid.uuid4().hex
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    code = call(origin, '/api/apps/'+app+'/launch-code', {'redirectUri':link, 'codeChallenge':challenge, 'codeChallengeMethod':'S256'}, csrf)['code']
    call(app_origin, '/api/auth/app-code', {'code':code,'codeVerifier':verifier})
    context['diagnostic_secrets'].update(cookie.value for cookie in jar)
    def app_get(path): return call(app_origin, '/api'+path)
    navigation = app_get('/hosty/ui/navigation')
    entries = navigation['entries']
    assert [entry['label'] for entry in entries] == ['Home', 'Vision', 'Ideas', 'Features', 'Plans', 'Reviews', 'Tooling']
    assert [entry['route'] for entry in entries] == ['/', '/vision', '/ideas', '/features', '/plans', '/reviews', '/tooling']
    for entry in entries:
        assert entry['icon'], 'Each section declares a packaged icon'
        icon = urllib.parse.urlparse(entry['icon'])
        # The fixture's password session belongs to its explicit Core origin.
        with client.open(origin+icon.path+('?' + icon.query if icon.query else ''), timeout=30) as response:
            assert b'<svg' in response.read()
        with client.open(app_origin+entry['route'], timeout=30) as response:
            assert response.status == 200
    say('PASS: seven manifest navigation entries resolve to served Documents pages')
    repositories = app_get('/repositories')['repositories']
    repository = next(row for row in repositories if row['repository'] == context['repository'])['id']
    detail_path = '/document?'+urllib.parse.urlencode({'repository':repository, 'path':relative})
    assert app_get(detail_path)['document']['progress'] == {'done':3, 'total':10}
    # Exercise an actual application owner through the normal signed Core mediation flow.
    installation = next(item['installationId'] for item in request('/api/apps')['apps'] if item['id'] == app)
    owner_route = '/api/storage/apps/'+app+'/cleanup/'
    selected = {'installationId': installation, 'groupId': 'parsed-documents', 'mode': 'cache'}
    preview = call(origin, owner_route+'preview', selected, csrf)
    assert preview['eligibleFiles'] > 0 and preview['eligibleBytes'] > 0, preview
    apply = {**selected, 'requestId': str(uuid.uuid4()), 'planDigest': preview['planDigest']}
    receipt = call(origin, owner_route+'apply', apply, csrf)
    assert receipt['removedFiles'] == preview['eligibleFiles'] and receipt['skippedFiles'] == 0, receipt
    assert app_get(detail_path)['document']['progress'] == {'done':3, 'total':10}
    assert call(origin, owner_route+'apply', apply, csrf) == receipt
    assert call(origin, owner_route+'preview', selected, csrf)['eligibleFiles'] > 0
    say('PASS: signed storage preview, live parsed-cache cleanup, rebuild on read and replay preserve the source document')
    batch_route = '/api/storage/cleanup/'
    scope = {'appId': app, 'installationId': installation, 'mode': 'cache'}
    scoped = call(origin, batch_route+'preview', scope, csrf)['groups']
    assert scoped and all(group['ownerId'] == app for group in scoped), scoped
    host = call(origin, batch_route+'preview', {'mode': 'recoverable'}, csrf)
    assert any(group['ownerId'] == 'hosty:core' for group in host['groups'])
    group = next(group for group in host['groups'] if group['ownerId'] == app and group['groupId'] == 'parsed-documents')
    assert group['state'] == 'eligible', group
    pick = {key:group[key] for key in ('ownerId', 'installationId', 'groupId', 'planDigest')}
    batch = {'mode':'recoverable', 'requestId':str(uuid.uuid4()), 'groups':[pick]}
    result = call(origin, batch_route+'apply', batch, csrf)
    assert len(result['results']) == 1 and result['results'][0]['state'] == 'completed', result
    assert result['results'][0]['removedBytes'] > 0, result
    assert app_get(detail_path)['document']['progress'] == {'done':3, 'total':10}
    assert call(origin, batch_route+'apply', batch, csrf) == result
    assert call(origin, owner_route+'preview', selected, csrf)['eligibleFiles'] > 0
    say('PASS: installation-scoped and host-wide review, selected Documents cleanup, source recovery and exact batch replay')

    policy_route = '/api/storage/apps/'+app+'/policies/parsed-documents'
    def policy_row():
        return next(item for item in call(origin, '/api/storage/policies')['policies']
                    if item['appId'] == app and item['installationId'] == installation)
    initial_policy = policy_row()
    assert initial_policy['policy'] is None and 'size' in initial_policy['triggers'], initial_policy
    adjustment = {'installationId': installation, 'revision': initial_policy['revision'],
                  'policy': {'intervalMinutes': 60, 'maxFiles': 1, 'maxBytes': 32*1024*1024,
                             'highBytes': 1, 'lowBytes': 0}}
    preview_policy = call(origin, policy_route+'/preview', adjustment, csrf)
    assert preview_policy['state'] == 'eligible' and preview_policy['eligibleFiles'] == 1, preview_policy
    saved = call(origin, policy_route, adjustment, csrf, method='PUT')
    assert saved['policy']['highBytes'] == 1 and saved['revision'] != initial_policy['revision'], saved
    # Advance the already approved policy's due date in the disposable child's state. This
    # exercises the normal hosted scheduler without a test-only API or waiting a full hour.
    state_path = root/'core'/'storage-policies.json'
    state = json.loads(state_path.read_text())
    assert len(state['entries']) == 1 and state['entries'][0]['revision'] == saved['revision']
    state['entries'][0]['nextRunAt'] = '2000-01-01T00:00:00Z'
    temporary = state_path.with_suffix('.acceptance')
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        json.dump(state, output)
    temporary.replace(state_path)
    wait_for(lambda: (policy_row().get('lastRun') or {}).get('state') == 'completed', 110)
    applied = policy_row()['lastRun']
    assert applied['removedFiles'] == 1 and applied['removedBytes'] == preview_policy['eligibleBytes'], applied
    assert app_get(detail_path)['document']['progress'] == {'done':3, 'total':10}
    disabled = call(origin, policy_route, {'installationId': installation, 'revision': saved['revision'],
                    'policy': None}, csrf, method='PUT')
    assert disabled['policy'] is None and disabled['revision'] != saved['revision'], disabled
    say('PASS: scheduled parsed-cache cleanup through the normal Core and Docker owner preserves the source and supports disabling')
    development = request('/api/core/development')
    source = request('/api/core/source', {'revision':development['source']['revision'], 'overridePath':None,
        'repository':{'repositoryUrl':context['repository'], 'ref':'main', 'projectPath':context['project'], 'connectionId':None}}, method='PUT', confirm_settings=True)
    lease = str(uuid.uuid4())
    tree = request('/api/core/source/workspaces', {'requestId':str(uuid.uuid4()), 'taskId':'documents-progress-acceptance',
        'leaseId':lease, 'sourceRevision':source['revision'], 'targetBranch':'main', 'label':'Documents acceptance'})
    path = pathlib.Path(tree['path'])
    # Keep the activity lease while native edits and fixture Git processes use this directory.
    events = queue.Queue()
    stop = threading.Event()
    stream = client.open(app_origin+'/api/events?repository='+repository, timeout=45)
    assert stream.headers.get('Content-Type','').startswith('text/event-stream')
    def read_events():
        try:
            while not stop.is_set():
                line=stream.readline().decode()
                if not line: break
                if line.startswith('event: '): events.put(line.strip()[7:])
        except (OSError, ValueError, AttributeError):
            if not stop.is_set(): events.put("stream.failed")
    thread = threading.Thread(target=read_events, daemon=True)
    thread.start()
    try:
        assert events.get(timeout=45) == 'stream.ready'
        (path/relative).write_text(markdown(5))
        request('/api/development/workspaces/'+tree['id'])
        wait_for(lambda: not events.empty(), 45)
        assert events.get(timeout=2) == 'source.changed'
        details = app_get(detail_path+'&workspace='+tree['id'])
        selected = next(row for row in details['workspaces'] if row['workspace']['id'] == tree['id'])
        assert details['document']['progress'] == {'done':3,'total':10}
        assert selected['document']['progress'] == {'done':5,'total':10}
        assert selected['base']['progress'] == {'done':3,'total':10}
        assert selected['workspace']['hasLocalChanges'] is True
        assert selected['workspace']['pullRequests'] == []
        say('PASS: password identity, Docker Documents, scoped SSE, target 3/10 and uncommitted workspace 5/10')
        if probe:
            catalog_path = '/repositories/'+repository
            app_get(catalog_path)  # Warm authorized target/worktree snapshots and app projections.
            pid = request('/api/core/development')['launch']['processId']
            samples, timings = [], []
            finished = threading.Event()
            def cpu_seconds():
                text = subprocess.check_output(['ps','-p',str(pid),'-o','time='], text=True).strip()
                days, _, clock = text.rpartition('-')
                return (int(days)*86400 if days else 0) + sum(float(part)*60**i for i,part in enumerate(reversed(clock.split(':'))))
            def sample_cpu():
                previous, started = cpu_seconds(), time.monotonic()
                while not finished.wait(.5):
                    current, now = cpu_seconds(), time.monotonic()
                    samples.append(100*(current-previous)/(now-started)); previous, started = current, now
            sampler = threading.Thread(target=sample_cpu, daemon=True)
            sampler.start()
            before, started = cpu_seconds(), time.monotonic()
            try:
                def refresh_catalog(_):
                    at = time.monotonic(); result = app_get(catalog_path)
                    assert result.get('state') != 'unavailable', result.get('error')
                    return time.monotonic()-at
                with ThreadPoolExecutor(max_workers=3) as pool:
                    for count in (3, 3, 2):
                        timings.extend(pool.map(refresh_catalog, range(count)))
                        time.sleep(.5)
            finally:
                elapsed, consumed = time.monotonic()-started, cpu_seconds()-before
                finished.set(); sampler.join(timeout=2)
            metrics = {'documents':sum(1 for item in (remote/'docs').rglob('*.md') if item.is_file() and not item.is_symlink()),'refreshes':8,'concurrency':3,'wallSeconds':round(elapsed,3),'coreCpuSeconds':round(consumed,3),
                'meanCoreCpuPercent':round(100*consumed/elapsed,1),'peakHalfSecondCpuPercent':round(max(samples,default=0),1),
                'medianCatalogSeconds':round(statistics.median(timings),3)}
            say('CPU_PROBE: '+json.dumps(metrics,sort_keys=True))
            if report := os.environ.get('HOSTY_DOCUMENTS_CPU_REPORT'):
                pathlib.Path(report).write_text(json.dumps(metrics,indent=2)+'\n')
        if review := os.environ.get('HOSTY_DOCUMENTS_BROWSER_REVIEW'):
            # Disposable test credentials only; never put this file in the repository or log it.
            review_path = pathlib.Path(review)
            descriptor = os.open(review_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(descriptor,'w') as output:
                json.dump({'origin':origin,'appUrl':link,'email':'activation-fixture@example.test','password':password,
                           'dataRoot':str(root),'pid':request('/api/core/development')['launch']['processId']},output)
            say('BROWSER_REVIEW_READY: '+str(review_path))
            continuation = pathlib.Path(review+'.continue')
            try:
                deadline = time.monotonic()+600
                while not continuation.exists():
                    if time.monotonic()>deadline: raise TimeoutError('Browser review was not completed within ten minutes')
                    time.sleep(.5)
            finally:
                review_path.unlink(missing_ok=True); continuation.unlink(missing_ok=True)
        integrated_content = selected['document']['content']
        head = commit(path, 'Complete two fixture deliverables')
        run(['git','fetch',str(path),tree['branch']], remote)
        run(['git','-c','user.name=Fixture','-c','user.email=fixture@example.test','merge','--no-ff','FETCH_HEAD','-m','Integrate fixture work'], remote)
        run(['git','update-server-info'], remote)
        integrated = app_get(detail_path+'&refresh=true')
        assert integrated['document']['progress'] == {'done':5,'total':10}
        assert integrated['document']['content'] == integrated_content
        request('/api/development/workspaces/'+tree['id']+'/operations/refresh', {'requestId':str(uuid.uuid4())})
        request('/api/development/workspaces/'+tree['id']+'/operations/release-lease', {'requestId':str(uuid.uuid4()),'leaseId':lease})
        request('/api/development/workspaces/'+tree['id']+'/operations/cleanup', {'requestId':str(uuid.uuid4()),'expectedHead':head})
        assert not path.exists()
        assert not any(row['id']==tree['id'] for row in app_get('/workspaces?repository='+repository)['workspaces'])
        assert app_get(detail_path)['document']['progress'] == {'done':5,'total':10}
        say('PASS: actual target integration survives workspace cleanup, with no retained Documents history')
    finally:
        stop.set()
        stream.close()
        thread.join(timeout=2)

    if os.environ.get('HOSTY_DOCUMENTS_BROWSER') == '1':
        shell_manifest = workspace/'apps/shell/manifest.json'
        run([cli, '--data-root', root, 'apps', 'install', shell_manifest, '--runtime', 'docker', '--no-autostart'])
        shell = json.loads(shell_manifest.read_text())['id']
        run([cli, '--data-root', root, 'apps', 'start', shell])
        wait_for(lambda: request('/api/apps/'+shell+'/health')['status'] == 'healthy', 180)
        shell_link = json.loads(run([cli, '--data-root', root, 'apps', 'open', app, '--mode', 'shell', '--format', 'json']))['url']
        access = base/'browser-access.json'
        access.write_text(json.dumps({'core':origin, 'url':link, 'shell':shell_link,
            'email':'activation-fixture@example.test', 'password':password}))
        os.chmod(access, 0o600)
        say('UI READY: '+str(access)+'; create finish-ui after browser checks')
        try:
            deadline = time.time()+1800
            while time.time()<deadline and not (base/'finish-ui').exists():
                time.sleep(.5)
            assert (base/'finish-ui').exists(), 'Browser acceptance did not acknowledge completion'
        finally:
            access.unlink(missing_ok=True)
