#!/usr/bin/env python3
"""Native Core activation/Return acceptance with isolated users, Git source and data.

Build Core and CLI in Debug first, then run with repository path and optional scenario:
return (default), stop-failure, auto, cancel, direct, catalog, documents, sessions, desktop, agent-providers. The catalog scenario verifies
read-only Core workspace discovery without an activation or runtime switch. The direct scenario verifies
workspace-to-workspace handover, same-workspace restart continuity and baseline Return. --managed runs inside a parent-owned child
Core and requires the local Docker engine for the supported child environment lifecycle.
No provider credentials are copied. Failure retains diagnostics; success removes test data.
"""
import os, sys, json, time, uuid, signal, socket, shutil, pathlib, subprocess, threading, tempfile, csv, io, stat, re
import urllib.request, urllib.error, urllib.parse, http.cookiejar, http.server

workspace = pathlib.Path(sys.argv[1]).resolve()
scenario = sys.argv[2] if len(sys.argv)>2 else 'return'
# Git for Windows bounds linked-worktree administrative paths even with long file paths enabled.
base = pathlib.Path(tempfile.mkdtemp(prefix='hwa-' if os.name == 'nt' else 'hosty-activation-'))
managed = '--managed' in sys.argv
parent = None
child_id = None
windows = os.name == 'nt'
# Windows can resolve the fixture's *.localhost app URL to ::1 alone, while
# Docker publishes this test service on IPv4. Preserve the advertised Host and cookies.
if windows and scenario in ('sessions', 'pull-requests', 'shell'):
    resolve = socket.getaddrinfo
    def resolve_fixture(host, *args, **kwargs):
        if isinstance(host, str) and host.endswith('.localhost'):
            host = '127.0.0.1'
        return resolve(host, *args, **kwargs)
    socket.getaddrinfo = resolve_fixture
suffix = '.exe' if windows else ''
root = base / 'instance'
remote = base / 'fixture-source'
cli = pathlib.Path(os.environ.get('HOSTY_ACTIVATION_CLI', str(workspace / ('apps/cli/src/Haas.Hosty.Cli/bin/Debug/net11.0/hosty' + suffix)))).resolve()
core = pathlib.Path(os.environ.get('HOSTY_ACTIVATION_CORE', str(workspace / ('apps/core/src/Haas.Hosty.Core/bin/Debug/net11.0/hosty-core' + suffix)))).resolve()
project = 'apps/core/src/Haas.Hosty.Core/Haas.Hosty.Core.csproj'
# Keep native SDK OS-directory discovery while excluding credentials and provider configuration.
env = {k: os.environ[k] for k in [
    'PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'DOTNET_ROOT', 'LANG', 'SystemRoot', 'COMSPEC',
    'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ProgramData',
    'SystemDrive', 'windir', 'HOMEDRIVE', 'HOMEPATH', 'ALLUSERSPROFILE',
] if k in os.environ}
env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0')
process = None
server = None
owned_pids = set()
success = False
failure = None
log = None
diagnostic_secrets = set()

def say(message): print(message, flush=True)
def read_receipt_bytes(path):
    path = pathlib.Path(path)
    if not windows: return path.read_bytes()
    # The observer must allow Core's atomic replacement while holding the old file. Python's
    # normal Windows open denies FILE_SHARE_DELETE and can make the writer fail during polling.
    import ctypes, msvcrt
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    handle = create(str(path), 0x80000000, 0x1 | 0x2 | 0x4, None, 3, 0x80, None)
    if handle == ctypes.c_void_p(-1).value:
        error = ctypes.WinError(ctypes.get_last_error())
        error.filename = str(path)
        if error.winerror in (5, 32, 33):
            raise PermissionError(13, error.strerror, str(path)) from error
        raise error
    try: descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        close(handle)
        raise
    try: stream = os.fdopen(descriptor, 'rb')
    except BaseException:
        try: os.close(descriptor)
        except OSError: pass
        raise
    with stream: return stream.read()

def read_receipt(path): return json.loads(read_receipt_bytes(path))

def sanitize_diagnostic(text):
    values = set(diagnostic_secrets)
    for key in ('password', 'token', 'csrf'):
        value = globals().get(key)
        if isinstance(value, str): values.add(value)
    jars = [globals().get('jar')]
    if parent: jars.append(parent[2])
    for cookies in jars:
        if cookies is not None:
            values.update(cookie.value for cookie in cookies)
    for value in sorted((value for value in values if len(value) >= 4), key=len, reverse=True):
        text = text.replace(value, '[REDACTED]')
    text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', text)
    text = re.sub(r'(?im)\b(authorization|cookie|set-cookie|x-hosty-control-secret|x-hosty-csrf)\s*[:=][^\r\n]*',
                  lambda match: match.group(1) + ': [REDACTED]', text)
    return re.sub(r"""(?i)(["']?(?:password|setupToken|access_token|refresh_token|csrfToken|controlSecret)["']?\s*[:=]\s*)[^\s,}]+""",
                  lambda match: match.group(1) + '[REDACTED]', text)

def safe_state(activation, helper):
    return {'activation': {key: activation.get(key) for key in ('id', 'phase', 'error', 'coreReturned')},
            'helper': {key: helper.get(key) for key in ('state', 'error', 'attempt', 'pid', 'startedAt', 'acceptedAt', 'logPath')}}

def helper_failure(reason, activation, helper):
    # Failed is terminal. Wait only for its diagnostic write, never retry or redrive this attempt.
    time.sleep(.2)
    return RuntimeError(reason + ': ' + sanitize_diagnostic(json.dumps(safe_state(activation, helper))))

def export_diagnostics(stage, error=None):
    try:
        output = pathlib.Path(os.environ.get('HOSTY_ACTIVATION_DIAGNOSTICS', str(base/'diagnostics'))) / (scenario+'-'+base.name)
        output.mkdir(parents=True, exist_ok=True)
        sections = [f'Scenario: {scenario}; stage: {stage}',
                    f'Failure: {type(error).__name__}: {error}' if error else 'Failure diagnostics']
        activation = {}; helper = {}
        for key, target in (('activation_path', activation), ('helper_path', helper)):
            path = globals().get(key)
            if path:
                try: target.update(read_receipt(path))
                except (OSError, ValueError) as read_error:
                    sections.append(f'{key}: unavailable ({type(read_error).__name__})')
        sections.append(json.dumps(safe_state(activation, helper), indent=2))
        # Logs only: never copy control/auth files, fixture data, snapshots or raw journals. Reject
        # links escaping the owned fixture and bound both file count and tail size before upload.
        logs = [base/'initial-core.log']
        logs.extend((root/'core/logs').glob('core.log*'))
        logs.extend((root/'core/logs').glob('workspace-*.log'))
        logs.extend((root/'core/logs').glob('environment-*.log'))
        logs.extend((root/'core/builds').glob('*/build.log'))
        owned = []
        for path in set(logs):
            try:
                if path.is_file() and path.resolve().is_relative_to(base.resolve()): owned.append(path)
            except OSError: pass
        for path in sorted(owned, key=lambda item: item.stat().st_mtime, reverse=True)[:12]:
            try:
                with path.open('rb') as stream:
                    stream.seek(0, os.SEEK_END); size = stream.tell()
                    stream.seek(max(0, size-32768))
                    tail = stream.read(32768).decode('utf-8', errors='replace')
                sections.append(f'Log: {path.relative_to(base)} ({size} bytes; last 32768 bytes)\n{tail or "[empty]"}')
            except OSError as read_error:
                sections.append(f'Log: {path.relative_to(base)} unavailable ({type(read_error).__name__})')
        report = sanitize_diagnostic('\n\n'.join(sections))
        destination = output/(stage+'.log')
        destination.write_text(report, encoding='utf-8')
        say('Sanitized diagnostics: '+str(destination))
        # Prefix every line so log content cannot become a GitHub Actions workflow command.
        for line in report[-16000:].splitlines(): say('DIAGNOSTIC '+line)
    except Exception as diagnostic_error:
        say('Diagnostic export unavailable: '+type(diagnostic_error).__name__)

def run(args, cwd=None):
    p = subprocess.run([str(x) for x in args], cwd=cwd, env=env, capture_output=True, text=True)
    if p.returncode: raise RuntimeError(p.stderr[-2500:] + p.stdout[-2500:])
    return p.stdout
def alive(pid):
    if windows:
        rows = csv.reader(io.StringIO(run(['tasklist', '/FI', 'PID eq '+str(pid), '/FO', 'CSV', '/NH'])))
        return any(len(row)>1 and row[1] == str(pid) for row in rows)
    try: os.kill(pid, 0); return True
    except ProcessLookupError: return False

def kill(pid):
    if windows: run(['taskkill', '/PID', str(pid), '/F'])
    else: os.kill(pid, signal.SIGKILL)

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1',0)); return s.getsockname()[1]
port = free_port()
origin = f'http://127.0.0.1:{port}'
jar = http.cookiejar.CookieJar()
browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
csrf = None
def request(path, body=None, method=None, control=False, confirm_settings=False):
    headers = {'Content-Type':'application/json','Origin':origin}
    if csrf: headers['X-Hosty-CSRF'] = csrf
    if control:
        discovery = read_receipt(root/'core/run/control.json')
        diagnostic_secrets.update(str(value) for value in discovery['requiredHeaders'].values())
        headers.update(discovery['requiredHeaders'])
    req = urllib.request.Request(origin+path, data=json.dumps(body).encode() if body is not None else None,
                                 method=method, headers=headers)
    def send():
        with browser.open(req, timeout=180) as res:
            raw = res.read()
            return json.loads(raw) if raw else None
    try:
        return send()
    except urllib.error.HTTPError as error:
        raw = error.read().decode()
        if error.code != 428 or not confirm_settings:
            raise RuntimeError(f'{path}: {error.code} {raw[:1500]}') from None
        review = json.loads(raw)
    # Only the explicitly reviewed fixture setup opts in. Keep its normal browser session and
    # exact request bytes; never bypass the review boundary or auto-approve arbitrary API calls.
    review_path = '/settings/confirm/' + review['id']
    with browser.open(origin + review_path, timeout=20) as page:
        html = page.read().decode()
    nonce = re.search(r'name=nonce value="([^"]+)"', html)
    assert nonce, 'Core confirmation did not contain a decision form'
    diagnostic_secrets.add(nonce.group(1))
    decision = urllib.parse.urlencode({'nonce':nonce.group(1), 'decision':'approve'}).encode()
    with browser.open(urllib.request.Request(origin + review_path, data=decision,
            headers={'Content-Type':'application/x-www-form-urlencoded', 'Origin':origin}), timeout=20) as response:
        response.read()
    req.add_header('X-Hosty-Settings-Change', review['id'])
    try:
        return send()
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'{path}: {error.code} {error.read().decode()[:1500]}') from None
def wait_for(fn, seconds=90):
    deadline=time.time()+seconds
    last_error=None
    while time.time()<deadline:
        try:
            value=fn()
            if value: return value
            last_error=None
        except PermissionError as error:
            # Windows can briefly deny receipt reads while Core atomically replaces its journal.
            # Keep the existing deadline and retain the error/path if access never recovers.
            if not windows: raise
            last_error=error
        except (FileNotFoundError, json.JSONDecodeError, urllib.error.URLError, ConnectionError) as error:
            last_error=error
        time.sleep(.04)
    raise TimeoutError('Timed out waiting for fixture state') from last_error

try:
    files = ['scripts/fixtures/storage-layout-owner.py'] if scenario == 'storage-layout' else run(
        ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], workspace).split('\0')
    for name in files:
        if not name or any(part.startswith('.next') for part in pathlib.Path(name).parts): continue
        source=workspace/name
        if not source.is_file(): continue
        destination=remote/name; destination.parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(source,destination)
    if scenario == 'agent-providers':
        # Commit a self-contained public-SDK consumer; its managed checkout needs no npm install
        # or Harness/native-runtime modules to run before Harness is installed.
        run(['node', workspace/'scripts/build-agent-consumer-fixture.mjs',
            remote/'scripts/fixtures/agent-consumer/main.mjs'], workspace)
    if scenario == 'direct':
        # A separate native service verifies keep-apps adoption through each Core replacement.
        (remote/'acceptance-idle.cjs').write_text("require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(()=>{}, 1000);\n")
        fixture_manifest = {'schemaVersion':'app.0.1','id':'test.core-switch.idle','name':'Core switch fixture',
            'description':'Isolated native service retained across Core switches.','version':'0.1.0',
            'source':{'type':'git','repository':'REPOSITORY','branch':'main'},
            'runtimeProfiles':[{'key':'local','type':'localCommand','default':True}], 'defaultRuntime':'local',
            'services':[{'key':'idle','runtimes':{'local':{'type':'localCommand','workingDirectory':'.',
                'command':"node acceptance-idle.cjs '"+str(base/'idle.pid')+"'"}}}]}
    run(['git','init','-b','main'],remote)
    run(['git','add','.'],remote)
    run(['git','-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Fixture source for isolated activation acceptance'],remote)
    run(['git','update-server-info'],remote)
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self,*args,**kw): super().__init__(*args,directory=str(remote),**kw)
        def log_message(self,*args): pass
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    repository=f'http://127.0.0.1:{server.server_port}/.git'
    (root/'core').mkdir(parents=True)
    (root/'core/distribution-apps.json').write_text('{"schemaVersion":"distribution-apps.0.1","apps":[]}')
    env.update(HOSTY_DATA_ROOT=str(root),HOSTY_CORE_URL=origin,HOSTY_CORE_PORT=str(port),
               HOSTY_DISTRIBUTION_APPS_PATH=str(root/'core/distribution-apps.json'),
               HOSTY_CORE_LAUNCH_MODE='dev',HOSTY_CORE_PROJECT=str(workspace/project),HOSTY_CLI_PATH=str(cli))
    log=open(base/'initial-core.log','w')
    launch = [str(core)]
    if scenario == 'storage-layout' and not managed:
        # A native-only test host can use a supported source generation without Docker.
        launch = [str(cli), '--data-root', str(root), 'core', 'start', '--foreground', '--project', str(workspace/project), '--url', origin]
    process=subprocess.Popen(launch,env=env,stdout=log,stderr=subprocess.STDOUT)
    owned_pids.add(process.pid)
    threading.Thread(target=process.wait,daemon=True).start()
    def initial_ready():
        if process.poll() is not None: raise RuntimeError('Fixture Core failed to start: '+(base/'initial-core.log').read_text()[:2500])
        return (root/'core/run/control.json').exists()
    wait_for(initial_ready)
    initial=request('/control/v1/core/status',control=True)
    token=request('/control/v1/auth/setup-token',{},control=True)['token']
    password=uuid.uuid4().hex+'aA1!'
    setup=request('/api/auth/bootstrap',{'setupToken':token,'email':'activation-fixture@example.test','displayName':'Activation fixture','password':password})
    user=setup['user']['id']
    jar.clear()
    # Exercise the ordinary password login; bootstrap-created sessions are not used for API work.
    form=urllib.parse.urlencode({'email':'activation-fixture@example.test','password':password,'returnTo':'/api/auth/session'}).encode()
    with browser.open(urllib.request.Request(origin+'/login',data=form,headers={'Content-Type':'application/x-www-form-urlencoded','Origin':origin}),timeout=20) as result:
        result.read()
    assert request('/api/auth/session')['authenticated']
    csrf=request('/api/auth/csrf')['token']
    if managed:
        parent = (root, origin, jar, browser, csrf)
        environment_request = {'requestId':str(uuid.uuid4()), 'label':'Workspace activation acceptance', 'mode':'source', 'projectPath':str(workspace/project)}
        if scenario == 'pull-requests':
            environment_request['projectPath'] = str(workspace/'apps/core/tests/Haas.Hosty.PrAcceptance/Haas.Hosty.PrAcceptance.csproj')
        if scenario == 'documents':
            child_mode = os.environ.get('HOSTY_DOCUMENTS_CHILD_MODE', 'source')
            assert child_mode in ('source', 'current'), 'Documents comparison supports source or current Core only'
            if child_mode == 'current':
                environment_request.update(mode='current', projectPath=None)
        if scenario == 'observability' and os.environ.get('HOSTY_OBSERVABILITY_AOT') == '1':
            assert os.environ.get('HOSTY_ACTIVATION_CORE'), 'AOT smoke requires an explicitly published Core executable'
            environment_request.update(mode='current', projectPath=None)
        if scenario == 'observability':
            environment_request['limits'] = {'memoryBytes':8589934592, 'cpus':4, 'pids':1024}
        child = request('/api/core-environments', environment_request)
        child_id = child['id']
        child = request(f'/api/core-environments/{child_id}/operations/start', {'requestId':str(uuid.uuid4()), 'expectedRevision':child['revision']})
        assert child['state'] == 'running', child
        request(f'/api/core-environments/{child_id}/setup', {'email':'activation-fixture@example.test', 'displayName':'Activation fixture', 'password':password})
        root = pathlib.Path(child['dataRoot']); origin = f"http://localhost:{child['port']}"
        owned_pids.add(child['process']['pid'])
        jar = http.cookiejar.CookieJar(); browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar)); csrf = None
        with browser.open(urllib.request.Request(origin+'/login',data=form,headers={'Content-Type':'application/x-www-form-urlencoded','Origin':origin}),timeout=20) as response: response.read()
        user = request('/api/auth/session')['user']['id']
        csrf = request('/api/auth/csrf')['token']
        initial = request('/control/v1/core/status',control=True)
        say('Started a parent-managed child Core and logged in with its separate test account')
    if managed and scenario == 'return':
        sys.dont_write_bytecode = True
        from workspace_permission_acceptance import check
        check(globals())
    if scenario == 'storage-layout':
        sys.dont_write_bytecode = True
        from storage_layout_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'codex-storage':
        assert managed, 'Codex storage acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from codex_storage_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'agent-cutover':
        assert managed, 'Execution cutover acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from execution_cutover_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'skills':
        assert managed, 'Skills acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from skills_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'pull-requests':
        assert managed, 'PR acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from pull_requests_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'shell':
        assert managed, 'Shell acceptance requires a managed child Core'
        import importlib.util
        sys.dont_write_bytecode = True
        spec = importlib.util.spec_from_file_location('shell_runtime_acceptance', workspace/'apps/shell/test/runtime_acceptance.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.check(globals())
        success = True
        sys.exit(0)
    if scenario == 'observability':
        assert managed, 'Observability acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from observability_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario in ('harness-local', 'feedback', 'agent-providers', 'native-storage'):
        assert managed, 'Harness local acceptance requires a managed child Core'
        import importlib.util
        sys.dont_write_bytecode = True
        spec = importlib.util.spec_from_file_location('harness_local_acceptance', workspace/'apps/harness/test/local_runtime_acceptance.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.check(globals())
        success = True
        sys.exit(0)
    if scenario == 'desktop':
        assert managed, 'Desktop acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from desktop_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'documents':
        assert managed, 'Documents acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from documents_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'tasks':
        assert managed, 'Task acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from tasks_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'sessions':
        assert managed, 'Session acceptance requires a managed child Core'
        sys.dont_write_bytecode = True
        from workspace_sessions_acceptance import check
        check(globals())
        success = True
        sys.exit(0)
    if scenario == 'direct':
        fixture_manifest['source']['repository'] = repository
        fixture_path = base/'idle-manifest.json'
        fixture_path.write_text(json.dumps(fixture_manifest))
        run([cli,'--data-root',root,'apps','install',fixture_path,'--runtime','local','--no-autostart'])
        run([cli,'--data-root',root,'apps','start','test.core-switch.idle'])
        idle_pid = int(wait_for(lambda: (base/'idle.pid').read_text() if (base/'idle.pid').exists() else None))
        owned_pids.add(idle_pid)
        idle_data = root/'apps/test.core-switch.idle/data/preserve.txt'
        idle_data.parent.mkdir(parents=True,exist_ok=True)
        idle_data.write_text('Retain ordinary fixture application data.\n')
        idle_installation = next(row for row in request('/api/apps')['apps'] if row['id']=='test.core-switch.idle')['installationId']
        def assert_idle_preserved():
            row = next(row for row in request('/api/apps')['apps'] if row['id']=='test.core-switch.idle')
            assert row['installationId'] == idle_installation and row['selectedRuntime'] == 'local' and row['runtimeState'] == 'running'
            assert int((base/'idle.pid').read_text()) == idle_pid and alive(idle_pid)
            assert idle_data.read_text() == 'Retain ordinary fixture application data.\n'
            assert request('/api/apps/test.core-switch.idle/health')['status']=='healthy'
        assert_idle_preserved()
    development=request('/api/core/development')
    source=request('/api/core/source',{'revision':development['source']['revision'],'overridePath':None,
        'repository':{'repositoryUrl':repository,'ref':'main','projectPath':project,'connectionId':None}},method='PUT',confirm_settings=True)
    lease=str(uuid.uuid4())
    tree=request('/api/core/source/workspaces',{'requestId':str(uuid.uuid4()),'taskId':'native-workspace-activation','leaseId':lease,
        'sourceRevision':source['revision'],'targetBranch':'main','label':'Disposable native activation verification'})
    assert tree.get('observation', {}).get('state') == 'ok', tree.get('observation')
    sentinel=pathlib.Path(tree['path'])/'uncommitted-sentinel.txt';sentinel.write_text('preserve native fixture source')
    request(f"/api/development/workspaces/{tree['id']}/operations/release-lease",{'requestId':str(uuid.uuid4()),'leaseId':lease})
    if scenario == 'catalog':
        fixture_trees = [tree]
        for index in range(2):
            other_lease = str(uuid.uuid4())
            other = request('/api/core/source/workspaces', {'requestId':str(uuid.uuid4()),
                'taskId':'core-catalog-' + str(index), 'leaseId':other_lease,
                'sourceRevision':source['revision'], 'targetBranch':'main', 'label':'Catalog fixture ' + str(index)})
            request(f"/api/development/workspaces/{other['id']}/operations/release-lease",
                {'requestId':str(uuid.uuid4()), 'leaseId':other_lease})
            fixture_trees.append(other)
        records = {entry['id']:read_receipt_bytes(root/'core/development/workspaces'/f"{entry['id']}.json")
            for entry in fixture_trees}
        timings = []
        for _ in range(3):
            started = time.monotonic()
            catalog = request('/api/core/execution-targets')
            timings.append(time.monotonic() - started)
            assert {row['worktreeId'] for row in catalog['targets']} == set(records)
            assert all(not row.get('unavailable') and row['projectPath'].endswith(project) for row in catalog['targets'])
            assert catalog['activations'] == []
            assert all(read_receipt_bytes(root/'core/development/workspaces'/f"{id}.json") == before
                for id, before in records.items()), 'Catalog refreshed workspace Git observations'
        assert max(timings) < 5, 'Metadata-only catalog unexpectedly took more than five seconds'
        assert sentinel.read_text() == 'preserve native fixture source'
        assert request('/control/v1/core/status',control=True)['launch'] == initial['launch']
        assert not list((root/'core/workspace-activations').glob('*.json'))
        assert not list((root/'core/workspace-snapshots').glob('*.zip'))
        say('PASS: authorized GET listed three Core workspaces without Git observation, activation, snapshot or restart; seconds=' +
            ', '.join(format(value, '.3f') for value in timings))
        success = True
        sys.exit(0)
    if managed and scenario == 'return':
        delete_credential = request('/api/auth/credentials', {'label': 'Disposable workspace deletion acceptance',
            'audience': 'hosty:core', 'scopes': ['mcp:read', 'mcp:workspaces', 'mcp:lifecycle', 'mcp:core-restart']}, confirm_settings=True)
        diagnostic_secrets.add(delete_credential['token'])
        delete_request_id = str(uuid.uuid4())
        def deletion_rpc(method, params):
            rpc_id = uuid.uuid4().hex
            payload = {'jsonrpc': '2.0', 'id': rpc_id, 'method': method, 'params': params}
            req = urllib.request.Request(origin+'/api/mcp', data=json.dumps(payload).encode(), headers={
                'Authorization': 'Bearer '+delete_credential['token'], 'Accept': 'application/json, text/event-stream',
                'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=180) as response:
                raw = response.read().decode()
            envelopes = [json.loads(raw)] if raw.lstrip().startswith('{') else [
                json.loads(line[5:]) for line in raw.splitlines() if line.startswith('data:')]
            envelope = next(value for value in envelopes if value.get('id') == rpc_id)
            assert 'error' not in envelope, envelope.get('error')
            return envelope['result']
        def workspace_tool(name, arguments):
            result = deletion_rpc('tools/call', {'name': name, 'arguments': arguments})
            assert not result.get('isError'), result
            return result.get('structuredContent') or json.loads(next(
                item['text'] for item in result['content'] if item['type'] == 'text'))
        def delete_fixture_workspace(targets=None):
            command = {'requestId': delete_request_id, 'workspaceId': tree['workspaceId']}
            if targets: command['returnTargets'] = targets
            return workspace_tool('delete_workspace', command)
        deletion_rpc('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {},
            'clientInfo': {'name': 'workspace-deletion-acceptance', 'version': '1'}})
    activation_id=str(uuid.uuid4())
    if scenario in ('return', 'direct'):
        review = request(f"/api/development/workspaces/{tree['workspaceId']}/activation/plan", {'selection':{'coreSelected':True}})
        request(f"/api/development/workspaces/{tree['workspaceId']}/activation/apply", {'requestId':activation_id, 'selection':{'coreSelected':True}, 'planDigest':review['planDigest']})
    else:
        activation=request(f"/control/v1/workspaces/{tree['workspaceId']}/activation/prepare",{
            'requestId':activation_id,'userId':user,'selection':{'coreSelected':True}},control=True)
        assert activation['phase']=='prepared' 
    say('Prepared isolated Core-only workspace after normal setup/password login; original fixture PID '+str(process.pid))
    activation_path=root/'core/workspace-activations'/f'{activation_id}.json'
    helper_path=root/'core/workspace-activations/helpers'/f'{activation_id}.json'
    # The initiating CLI exits while the detached helper performs the build and handover.
    if scenario not in ('return', 'direct'):
        output=run([cli,'--data-root',root,'core','activate-workspace',activation_id])
        assert 'accepted' in output
    say('Initiating CLI exited; detached helper is building candidate')
    if scenario=='cancel':
        wait_for(lambda: read_receipt(helper_path)['state']=='running')
        request(f'/control/v1/workspace-activations/{activation_id}/cancel',{},control=True)
        cancelled=wait_for(lambda: read_receipt(activation_path)['phase']=='cancelled')
        assert request('/control/v1/core/status',control=True)['launch']==initial['launch']
        assert sentinel.read_text()=='preserve native fixture source'
        assert not list((root/'core/workspace-snapshots').glob('*.zip'))
        say('PASS: cancellation during build retired original request, released preparation, kept original Core PID/source/session, and created no snapshot')
        success=True
        sys.exit(0)
    deadline=time.time()+180
    interrupted=False
    while scenario not in ('return', 'direct') and time.time()<deadline:
        a,helper=wait_for(lambda: (read_receipt(activation_path), read_receipt(helper_path)),5)
        target=(a['phase']=='core-stopping') if scenario=='stop-failure' else (helper['state']=='running' and a['phase']=='prepared' and list((root/'core/builds').glob('*/build.log')))
        if target:
            owned_pids.add(helper['pid'])
            kill(helper['pid'])
            interrupted=True
            say('Injected helper SIGKILL at '+a['phase']+' boundary')
            break
        if helper['state']=='failed': raise helper_failure('Helper failed', a, helper)
        if a['phase']=='active': raise RuntimeError('Missed deterministic interruption boundary')
        time.sleep(.001)
    assert interrupted or scenario in ('return', 'direct')
    if scenario=='stop-failure':
        time.sleep(.3)
        output=run([cli,'--data-root',root,'core','activate-workspace',activation_id])
        say('Original request resumed after helper failure')
    elif scenario not in ('return', 'direct'):
        say('Waiting for Core supervisor to redrive the abandoned request automatically')
    def completed():
        a=read_receipt(activation_path)
        helper=read_receipt(helper_path)
        if helper['state']=='failed': raise helper_failure('Recovery failed', a, helper)
        return a if a['phase']=='active' and helper['state']=='completed' else None
    # Recovery includes supervisor delay, a cold SDK build and process handover. Shared runners
    # can spend almost three minutes building alone; keep a bounded budget for the full scenario.
    final=wait_for(completed,600)
    status=request('/control/v1/core/status',control=True)
    owned_pids.add(status['launch']['processId'])
    assert status['launch']==final['activatedCore']
    assert status['launch']['processId']!=initial['launch']['processId']
    assert status['launch']['projectPath']==str(pathlib.Path(tree['path'])/project)
    assert status['launch']['generationPath']==final['generation']
    assert sentinel.read_text()=='preserve native fixture source'
    assert request('/api/auth/session')['authenticated']
    snapshots=list((root/'core/workspace-snapshots').glob('*.zip'))
    assert len(snapshots)==1
    before=read_receipt_bytes(activation_path)
    run([cli,'--data-root',root,'core','activate-workspace',activation_id])
    assert read_receipt_bytes(activation_path)==before
    assert request('/control/v1/core/status',control=True)['launch']==status['launch']
    assert len(list((root/'core/workspace-snapshots').glob('*.zip')))==1
    say('PASS: exact replacement identity, one verified snapshot, source/user/session preserved, completed replay has no process change')
    if managed and scenario == 'return':
        # An explicit Delete cannot consume source selected by the factual Core, even though
        # the workspace contains disposable unfinished files and has no external writer lease.
        refused = delete_fixture_workspace()
        assert 'running Core uses this worktree' in refused.get('error', ''), refused
        assert sentinel.read_text() == 'preserve native fixture source'
        assert request('/control/v1/core/status', control=True)['launch'] == status['launch']
        assert read_receipt(activation_path)['phase'] == 'active'
        say('PASS: direct Delete refused the active Core workspace and preserved its exact process, activation and source')
    if scenario == 'direct':
        baseline = final['previousCore']
        first_activation = activation_id
        first_tree = tree
        first_sentinel = sentinel
        first_status = status
        # The authorized ordinary same-target restart must update activation ownership after
        # readiness, while preserving the baseline executable used by Return.
        run([cli, '--data-root', root, 'core', 'restart', '--keep-apps', '--project', pathlib.Path(tree['path'])/project, '--url', origin])
        restarted = request('/control/v1/core/status', control=True)
        owned_pids.add(restarted['launch']['processId'])
        final = read_receipt(activation_path)
        assert restarted['launch']['processId'] != first_status['launch']['processId']
        assert restarted['launch']['generationPath'] != first_status['launch']['generationPath']
        assert final['activatedCore'] == restarted['launch']
        assert final['generation'] == restarted['launch']['generationPath']
        assert final['previousCore'] == baseline
        assert request('/api/auth/session')['authenticated']
        assert_idle_preserved()
        say('PASS: ordinary same-workspace restart adopted the verified generation and retained baseline Return')
        source_revision = request('/api/core/development')['source']['revision']
        second_lease = str(uuid.uuid4())
        tree = request('/api/core/source/workspaces', {'requestId':str(uuid.uuid4()),
            'taskId':'native-direct-core-switch', 'leaseId':second_lease,
            'sourceRevision':source_revision, 'targetBranch':'main', 'label':'Second Core workspace'})
        sentinel = pathlib.Path(tree['path'])/'uncommitted-sentinel.txt'
        sentinel.write_text('preserve second workspace source')
        request(f"/api/development/workspaces/{tree['id']}/operations/release-lease",
            {'requestId':str(uuid.uuid4()),'leaseId':second_lease})
        # No Return is dispatched between the two confirmed workspaces.
        first_before_switch = read_receipt(root/'core/workspace-activations'/f'{first_activation}.json')
        initial_review = request(f"/api/development/workspaces/{tree['workspaceId']}/activation/plan", {'selection':{'coreSelected':False}})
        selection = {'coreSelected':True, 'coreWorktreeId':tree['id'], 'apps':[
            {'appId':row['id'],'selected':False,'worktreeId':row.get('worktreeId'),'runtime':row.get('targetRuntime')}
            for row in initial_review['plan']['participants'] if row['kind']=='app']}
        review = request(f"/api/development/workspaces/{tree['workspaceId']}/activation/plan", {'selection':selection})
        activation_id = str(uuid.uuid4())
        command = {'requestId':activation_id,'selection':selection,'planDigest':review['planDigest']}
        activation_path = root/'core/workspace-activations'/f'{activation_id}.json'
        helper_path = root/'core/workspace-activations/helpers'/f'{activation_id}.json'
        request(f"/api/development/workspaces/{tree['workspaceId']}/activation/apply", command)
        final = wait_for(completed,600)
        status = request('/control/v1/core/status',control=True)
        owned_pids.add(status['launch']['processId'])
        previous = read_receipt(root/'core/workspace-activations'/f'{first_activation}.json')
        assert final['replacesCoreActivationId'] == first_activation
        assert final['previousCore'] == restarted['launch']
        assert final['coreReturnTarget']['launch'] == baseline
        assert final['activatedCore'] == status['launch']
        assert status['launch']['projectPath'] == str(pathlib.Path(tree['path'])/project)
        assert previous['coreReturned'] and not previous.get('returns')
        assert not first_before_switch.get('coreReturned')
        assert first_sentinel.read_text() == 'preserve native fixture source'
        assert sentinel.read_text() == 'preserve second workspace source'
        assert request('/api/auth/session')['authenticated']
        before = read_receipt_bytes(activation_path)
        request(f"/api/development/workspaces/{tree['workspaceId']}/activation/apply", command)
        assert read_receipt_bytes(activation_path) == before
        assert request('/control/v1/core/status',control=True)['launch'] == status['launch']
        assert_idle_preserved()
        say('PASS: direct A-to-B handover retired only A Core ownership, preserved both sources/session and replay did not restart')
    if scenario in ('return', 'direct'):
        return_id = str(uuid.uuid4())
        payload = {'activationId':activation_id,'return':{'requestId':return_id,'apps':[],'core':True,'acceptDataChanges':True}}
        request(f"/api/development/workspaces/{tree['workspaceId']}/activation/return", payload)
        def returned():
            a=read_receipt(activation_path); helper=read_receipt(helper_path)
            if helper['state']=='failed': raise helper_failure('Return failed', a, helper)
            return a if a['phase']=='returned' and helper['state']=='completed' else None
        result=wait_for(returned,120)
        restored=request('/control/v1/core/status',control=True)
        owned_pids.add(restored['launch']['processId'])
        for key in ['mode','projectPath','generationPath']: assert restored['launch'][key] == initial['launch'][key], key
        assert restored['launch']['processId'] != status['launch']['processId']
        assert result['coreReturned'] and result['returns'][-1]['state']=='succeeded'
        assert request('/api/auth/session')['authenticated']
        assert sentinel.read_text()==('preserve second workspace source' if scenario == 'direct' else 'preserve native fixture source')
        if scenario == 'direct': assert first_sentinel.read_text()=='preserve native fixture source'
        before=read_receipt_bytes(activation_path)
        request(f"/api/development/workspaces/{tree['workspaceId']}/activation/return",payload)
        assert before==read_receipt_bytes(activation_path)
        assert request('/control/v1/core/status',control=True)['launch']==restored['launch']
        assert len(list((root/'core/workspace-snapshots').glob('*.zip')))==(2 if scenario == 'direct' else 1)
        if scenario == 'direct': assert_idle_preserved()
        say('PASS: reviewed HTTP Return restored exact prior target, kept current users/session/source/snapshot, and replay did not restart')
        if managed and scenario == 'return':
            # Switch the disposable Core to this tree again. Its second Return belongs to the
            # confirmed Delete and has to finish even if the initiating MCP call disconnects.
            selection = {'coreSelected': True}
            reviewed = request(f"/api/development/workspaces/{tree['workspaceId']}/activation/plan", {'selection': selection})
            activation_id = str(uuid.uuid4())
            activation_path = root/'core/workspace-activations'/f'{activation_id}.json'
            helper_path = root/'core/workspace-activations/helpers'/f'{activation_id}.json'
            request(f"/api/development/workspaces/{tree['workspaceId']}/activation/apply",
                {'requestId': activation_id, 'selection': selection, 'planDigest': reviewed['planDigest']})
            active = wait_for(completed, 600)
            owned_pids.add(active['activatedCore']['processId'])
            preflight = workspace_tool('get_workspace', {'workspaceId': tree['workspaceId'], 'deletionDetails': True})
            target, = preflight['returnTargets']
            assert target['kind'] == 'core' and target['operation'] == activation_id
            attached = request('/api/core-environments/from-workspace', {'requestId': str(uuid.uuid4()),
                'label': 'Workspace deletion child fixture', 'workspaceId': tree['workspaceId'], 'worktreeIds': [tree['id']]})
            attached = request('/api/core-environments/'+attached['id']+'/operations/start',
                {'requestId': str(uuid.uuid4()), 'expectedRevision': attached['revision']})
            assert attached['state'] == 'running' and attached['process']['pid'] > 0, attached
            attached_root = pathlib.Path(attached['dataRoot'])
            assert attached_root.exists()
            owned_pids.add(attached['process']['pid'])
            delete_request_id = str(uuid.uuid4())
            accepted = delete_fixture_workspace([target['key']])
            assert accepted['requestId'] == delete_request_id and accepted['state'] in ('pending', 'removed')
            def removal_receipt():
                receipt = workspace_tool('get_workspace', {'workspaceId': tree['workspaceId'], 'deletionRequestId': delete_request_id})
                return receipt if receipt['state'] == 'removed' else None
            removed = wait_for(removal_receipt, 180)
            assert removed.get('state') == 'removed', removed
            assert not pathlib.Path(tree['path']).exists()
            finished = request('/api/core-environments/'+attached['id'])
            assert finished['state'] == 'finished' and not attached_root.exists(), finished
            assert not alive(attached['process']['pid'])
            current = request('/control/v1/core/status', control=True)['launch']
            owned_pids.add(current['processId'])
            assert all(current.get(key) == restored['launch'].get(key) for key in ('mode', 'projectPath', 'generationPath'))
            assert current['processId'] != active['activatedCore']['processId']
            assert read_receipt(activation_path)['coreReturned'] and request('/api/auth/session')['authenticated']
            assert delete_fixture_workspace([target['key']])['state'] == 'removed'
            assert request('/control/v1/core/status', control=True)['launch'] == current
            request('/api/auth/credentials/'+delete_credential['id'], method='DELETE', confirm_settings=True)
            say('PASS: one confirmed Delete returned the self-hosted Core to its prior executable, Finished the owned child, erased the selected tree and replay preserved the replacement process')
    success=True
except BaseException as error:
    failure = error
    if not success: export_diagnostics('failure', error)
    raise
finally:
    cleanup_error = None
    if parent:
        root, origin, jar, browser, csrf = parent
        if child_id:
            try:
                child = request(f'/api/core-environments/{child_id}')
                finish_path = base/'finish-request.json'
                if not finish_path.exists():
                    finish_path.write_text(json.dumps({'requestId':str(uuid.uuid4()), 'expectedRevision':child['revision']}))
                child = request(f'/api/core-environments/{child_id}/operations/finish', json.loads(finish_path.read_text()))
                assert child['state'] == 'finished', child
                say('Parent Finish confirmed child resource removal')
                for fixture_image in [globals().get('desktop_fixture_image'), globals().get('task_fixture_image')]:
                    if fixture_image: run(['docker', 'image', 'rm', fixture_image])
            except Exception as error:
                cleanup_error = error
                success = False
                say('Parent Finish failed; retaining child evidence: '+str(error))
    try:
        if (root/'core/run/control.json').exists():
            discovery=read_receipt(root/'core/run/control.json');owned_pids.add(discovery['processId'])
            request('/control/v1/core/stop',{},control=True)
    except Exception as error: say('Cleanup control diagnostic: '+str(error))
    if process:
        try: process.wait(timeout=35)
        except subprocess.TimeoutExpired: process.terminate();process.wait(timeout=10)
    if server: server.shutdown();server.server_close()
    for pid in owned_pids:
        for _ in range(200):
            if not alive(pid): break
            time.sleep(.05)
        else:
            export_diagnostics('process-cleanup-failure', failure)
            raise RuntimeError('Fixture process did not exit; retain its resources: '+str(pid))
    if log: log.close()
    with socket.socket() as check:
        check.settimeout(1)
        assert check.connect_ex(('127.0.0.1',port))!=0
    if not success: export_diagnostics('after-cleanup', failure or cleanup_error)
    if success:
        def remove_readonly(function, path, error):
            # Git creates read-only object files on Windows. Only clear that attribute in this
            # owned fixture after process/port checks; other deletion failures remain visible.
            if not windows or not isinstance(error[1], PermissionError) or pathlib.Path(path).is_symlink() or not pathlib.Path(path).resolve().is_relative_to(base.resolve()):
                raise error[1]
            os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
            function(path)
        shutil.rmtree(base, onerror=remove_readonly)
        say('CLEANUP: test Core, helper and Git server stopped; port released; fixture root, credentials, builds and snapshots removed')
    else: say('Retained failed fixture diagnostics at '+str(base))
    if cleanup_error: raise RuntimeError('Managed fixture cleanup failed') from cleanup_error
