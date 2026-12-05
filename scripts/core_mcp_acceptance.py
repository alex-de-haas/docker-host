"""Canonical Core acceptance composed into the isolated managed session journey."""
import json
import pathlib
import urllib.error
import urllib.request
import uuid


def mcp_client(origin, token):
    sequence = 0
    def rpc(method, params):
        nonlocal sequence
        sequence += 1
        body = {'jsonrpc': '2.0', 'id': sequence, 'method': method, 'params': params}
        req = urllib.request.Request(origin+'/api/mcp', data=json.dumps(body).encode(), headers={
            'Authorization': 'Bearer '+token, 'Accept': 'application/json, text/event-stream', 'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=180) as response:
            raw = response.read().decode()
        envelopes = [json.loads(raw)] if raw.lstrip().startswith('{') else [json.loads(line[5:]) for line in raw.splitlines() if line.startswith('data:')]
        envelope = next(value for value in envelopes if value.get('id') == sequence)
        assert 'error' not in envelope, envelope.get('error')
        return envelope['result']
    def tool(name, arguments=None):
        result = rpc('tools/call', {'name': name, 'arguments': arguments or {}})
        assert not result.get('isError'), result
        return result.get('structuredContent') or json.loads(next(c['text'] for c in result['content'] if c['type'] == 'text'))
    rpc('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'canonical-core-acceptance', 'version': '1'}})
    return rpc, tool


def empty_core(context):
    request, say, origin = (context[key] for key in ('request', 'say', 'origin'))
    assert request('/api/apps')['apps'] == []
    for domain in ('tasks', 'history', 'agent-sessions'):
        assert request('/api/'+domain+'/v1/providers')['providers'] == []
    credential = request('/api/auth/credentials', {'label': 'Disposable canonical MCP acceptance', 'audience': 'hosty:core',
        'scopes': ['mcp:read', 'mcp:workspaces', 'mcp:environments-read', 'mcp:environments-manage',
                   'mcp:tasks-read', 'mcp:history-read', 'mcp:agent-sessions-read']}, confirm_settings=True)
    context['diagnostic_secrets'].add(credential['token'])
    rpc, tool = mcp_client(origin, credential['token'])
    catalog = rpc('tools/list', {})['tools']
    names = {entry['name'] for entry in catalog}
    assert {'prepare_workspace', 'environment_create', 'history_search', 'task_list', 'agent_run_get'} <= names
    for entry in catalog:
        descriptor = entry['_meta']['io.hosty/core-tool']
        assert descriptor['owner'] == 'hosty:core' and descriptor['schemaVersion'] == 1
    assert tool('list_workspaces')['workspaces'] == []
    child = None
    try:
        create = {'requestId': str(uuid.uuid4()), 'label': 'Sessionless canonical MCP fixture', 'mode': 'current'}
        child = tool('environment_create', {'input': create})
        assert tool('environment_create', {'input': create})['id'] == child['id']
        start = {'requestId': str(uuid.uuid4()), 'expectedRevision': child['revision']}
        child = tool('environment_start', {'environmentId': child['id'], 'input': start})
        assert child['state'] == 'running' and child['process']['pid'] > 0
        observed = tool('environment_status', {'environmentId': child['id']})
        assert observed['process']['pid'] == child['process']['pid']
        assert any(e['id'] == child['id'] for e in tool('environment_list')['environments'])
        child = tool('environment_stop', {'environmentId': child['id'], 'input': {'requestId': str(uuid.uuid4()), 'expectedRevision': observed['revision']}})
        assert child['state'] == 'stopped'
    finally:
        if child:
            observed = tool('environment_status', {'environmentId': child['id']})
            finished = tool('environment_finish', {'environmentId': child['id'], 'input': {'requestId': str(uuid.uuid4()), 'expectedRevision': observed['revision']}})
            assert finished['state'] == 'finished'
            assert not pathlib.Path(child['dataRoot']).exists()
    request('/api/auth/credentials/'+credential['id'], method='DELETE', confirm_settings=True)
    say('PASS: empty Core registry, canonical MCP feature metadata and replayed sessionless environment lifecycle with verified disposal')


def harness_history(context, owner, member, conversation):
    origin, say = context['origin'], context['say']
    def call(browser, path, body=None, expected=200):
        return browser.call(origin, '/api/history/v1'+path, body, expected=expected)
    providers = call(owner, '/providers')['providers']
    source = next(p for p in providers if p['appId'] == 'hosty.harness')
    provider = {key: source[key] for key in ('appId', 'installationId', 'key')}
    reference = {'provider': provider, 'id': conversation['id']}
    value = call(owner, '/conversations/get', {'conversation': reference})
    assert value['ref'] == reference
    call(member, '/conversations/get', {'conversation': reference}, expected=(403, 404))
    capabilities = call(owner, '/capabilities', {'provider': provider})
    assert capabilities['version'] == 1
    assert any(extension['name'] == 'hosty.harness/prompt-suggestion' and extension['version'] == 1
        for extension in capabilities['extensions']), 'Harness must declare its namespaced suggestion extension through Core validation'
    shared = call(owner, '/shares/create', {'ref': reference, 'requestId': str(uuid.uuid4()), 'expectedRevision': value['revision'],
        'selection': {'includeFutureEntries': True}, 'recipientUserIds': [member.user], 'includeAttachments': False, 'extensions': []})
    assert call(member, '/conversations/get', {'conversation': reference})['ref'] == reference
    call(member, '/entries/query', {'conversation': reference})
    call(member, '/shares/create', {'ref': reference, 'requestId': str(uuid.uuid4()), 'expectedRevision': shared['conversationRevision'],
        'selection': {'includeFutureEntries': True}, 'recipientUserIds': [owner.user]}, expected=403)
    revoked = call(owner, '/shares/revoke', {'ref': reference, 'grantId': shared['grant']['id'], 'requestId': str(uuid.uuid4()),
        'expectedRevision': shared['conversationRevision']})
    assert revoked['grant']['state'] == 'revoked'
    call(member, '/entries/query', {'conversation': reference}, expected=(403, 404))
    catalog = owner.harness('/settings/tools')
    core = next(c for c in catalog['catalogs'] if c['provider'] == 'hosty:core')
    local = next(c for c in catalog['catalogs'] if c.get('localOwner'))
    assert local['localOwner']['appId'] == 'hosty.harness' and local['localOwner']['installationId'] == source['installationId']
    private_names = {t['name'] for t in local['tools']}
    assert 'task_result' in private_names and 'prepare' not in private_names and 'environment_start' not in private_names
    assert 'environment_start' in {t['name'] for t in core['tools']}
    assert catalog['settings']['mcpCoreMigration']['version'] == 1
    say('PASS: authoritative Harness history, named-user sharing/revocation, no resharing and canonical/private catalog ownership')


def external_session(context, app, app_origin, call, providers, timed):
    """Call the external MCP against the installed Harness and independent Codex fixture."""
    request, say, origin, wait_for = (context[key] for key in ('request', 'say', 'origin', 'wait_for'))
    account = providers.configure_for_harness(app_origin, call, 'codex', 'External session fixture',
                                              secret='synthetic-external-session-fixture')
    profile_name = 'External MCP fixture'
    directory = call(app_origin, '/api/profiles')
    directory = call(app_origin, '/api/profiles', {'expectedRevision': directory['revision'],
        'profile': {'name': profile_name, 'description': 'Isolated external launch', 'instructions': '',
                    'connectionId': account['id'], 'model': None, 'reasoningEffort': None, 'skillIds': []}})
    saved = next(p for p in directory['profiles'] if p['name'] == profile_name)
    settings = '/api/agent-launch-access'
    profile_grant = {'kind': 'profiles', 'id': saved['id'], 'enabled': True,
                     'bindingRevision': account['bindingRevision'], 'profileRevision': saved['revision']}
    connection_grant = {'kind': 'connections', 'id': account['id'], 'enabled': True,
                        'bindingRevision': account['bindingRevision']}
    credential = request('/api/auth/credentials', {'label': 'Disposable external session MCP', 'audience': 'hosty:core',
        'scopes': ['mcp:read', 'mcp:agent-sessions-read', 'mcp:agent-sessions-start', 'mcp:history-read']},
        confirm_settings=True)
    context['diagnostic_secrets'].add(credential['token'])
    try:
        rpc, tool = mcp_client(origin, credential['token'])
        entries = tool('agent_session_providers')['providers']
        source = next(p for p in entries if p['appId'] == app and 'session.start' in p['capabilities'])
        provider = {key: source[key] for key in ('appId', 'installationId', 'key')}
        arguments = {'input': {'provider': provider}}
        def options():
            result = tool('agent_session_launch_options', arguments)
            return {'connections': [row for row in result['connections'] if row['connectionId'] == account['id']],
                    'profiles': [row for row in result['profiles'] if row['id'] == saved['id']]}
        def rejected(start):
            result = rpc('tools/call', {'name': 'start_session', 'arguments': {'input': start}})
            assert result.get('isError') and 'agent_launch_unavailable' in json.dumps(result), result
        profile_start = {'provider': provider, 'profileId': saved['id'], 'profileRevision': saved['revision'],
                         'prompt': 'Say hello from the profile launch fixture', 'requestId': str(uuid.uuid4())}
        direct_start = {'provider': provider, 'direct': {'connectionId': account['id'], 'bindingRevision': account['bindingRevision']},
                        'prompt': 'Say hello from the direct launch fixture', 'requestId': str(uuid.uuid4())}
        assert options() == {'connections': [], 'profiles': []}
        assert all(p['id'] != saved['id'] for p in tool('agent_session_profiles', arguments)['profiles'])
        rejected(profile_start)
        rejected(direct_start)
        view = call(app_origin, settings, profile_grant, method='PUT')
        profile_row = next(p for p in view['profiles'] if p['id'] == saved['id'])
        assert profile_row['checked'] and profile_row['connectionName'] == account['name']
        assert options()['connections'] == []
        rejected({**direct_start, 'requestId': str(uuid.uuid4())})
        profiles = tool('agent_session_profiles', arguments)['profiles']
        profile = next(p for p in profiles if p['name'] == profile_name)
        assert set(profile) == {'id', 'revision', 'name', 'description'}
        assert profile['id'] == saved['id'] and profile['revision'] == saved['revision']
        start = {**profile_start, 'requestId': str(uuid.uuid4())}
        receipt = tool('start_session', {'input': start})
        assert tool('start_session', {'input': start}) == receipt
        conflict = rpc('tools/call', {'name': 'start_session', 'arguments': {'input': {**start, 'prompt': 'Changed prompt'}}})
        assert conflict['isError']
        def completed():
            observed = rpc('tools/call', {'name': 'agent_run_get', 'arguments': {'input': {'run': receipt['run']}}})
            if observed.get('isError'):
                assert 'not_found' in json.dumps(observed), observed
                return False
            run = observed['structuredContent']
            assert run['conversation'] == receipt['conversation'], run
            if not run['stopConfirmed'] or run['state'] == 'unknown':
                return False
            assert run['state'] == 'succeeded', run
            return run
        wait_for(completed, 90)
        def final_response():
            history = tool('history_read', {'input': {'conversation': receipt['conversation'], 'kinds': ['message']}})
            messages = [entry for entry in history['entries'] if entry['data']['kind'] == 'message']
            users = [entry for entry in messages if entry['data']['role'] == 'user']
            replies = [entry for entry in messages if entry['data']['role'] == 'assistant'
                       and entry['data']['state'] == 'complete']
            assert len(users) == 1
            return any(entry.get('run') == receipt['run'] and entry['data']['parts'][0]['text'] == 'hello'
                       for entry in replies)
        wait_for(final_response, 90)
        call(app_origin, settings, connection_grant, method='PUT')
        call(app_origin, settings, {**profile_grant, 'enabled': False}, method='PUT')
        timed('restart')
        assert options()['profiles'] == []
        assert options()['connections'] == [{'connectionId': account['id'], 'bindingRevision': account['bindingRevision'],
                                              'name': account['name'], 'providerName': account['provider']['name']}]
        assert tool('start_session', {'input': start}) == receipt
        rejected({**profile_start, 'requestId': str(uuid.uuid4())})
        rejected({**direct_start, 'direct': {**direct_start['direct'], 'bindingRevision': '0' * 64}, 'requestId': str(uuid.uuid4())})
        receipt = tool('start_session', {'input': {**direct_start, 'requestId': str(uuid.uuid4())}})
        wait_for(completed, 90)
        wait_for(final_response, 90)
    finally:
        request('/api/auth/credentials/'+credential['id'], method='DELETE', confirm_settings=True)
    say('PASS: external Core MCP enforced independent launch grants across restart and read replies from profile and direct fixture launches')
