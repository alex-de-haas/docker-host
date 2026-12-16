"""Review and delete a verified HTTP-export catalogue through Core, then exercise the real native plugin runtime."""
import hashlib
import json
import shutil
import time
import uuid

from codex_marketplace_transport import native_catalogue_transport


def check(context, app_id, session, native, lifecycle, running_pid, legacy_reader, retained):
    base, root = context['base'], context['root']
    request, run, say = (context[key] for key in ('request', 'run', 'say'))
    data = root/'apps'/app_id/'data'
    home = data/'native-sessions'/session
    tmp = home/'.tmp'
    checkout, marker, lock = (tmp/key for key in ('plugins', 'plugins.sha', 'plugins.sync.lock'))
    assert not checkout.exists() and not marker.exists(), 'Native fixture must begin without a remote catalogue'
    tmp.mkdir(exist_ok=True)
    unknown = tmp/'unclassified-fixture'
    unknown.write_bytes(b'not part of a curated catalogue')
    # Git archive exports omit repository metadata, as in the upstream HTTP snapshot.
    # The synthetic GitHub response uses the actual immutable Git objects of this isolated repository.
    repo = base/'curated-upstream'
    repo.mkdir()
    def git(*args):
        return run(['git', *args], repo).strip()
    git('init', '-b', 'main')
    manifest = repo/'.agents/plugins/marketplace.json'
    manifest.parent.mkdir(parents=True)
    manifest.write_text('{"name":"openai-curated","plugins":[]}\n')
    def commit(edition):
        (repo/'edition.txt').write_text(edition+' revision\n')
        git('add', '.')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', edition)
        return git('rev-parse', 'HEAD')
    first = commit('first')
    responses = base/'curated-github.json'
    def publish(revision):
        tree = git('rev-parse', 'HEAD^{tree}')
        rows = []
        for line in git('ls-tree', '-rl', 'HEAD').splitlines():
            meta, name = line.split('\t')
            mode, kind, digest, length = meta.split()
            assert mode == '100644'
            rows.append({'type': kind, 'mode': mode, 'path': name, 'sha': digest, 'size': int(length)})
        endpoint = '/repos/openai/plugins/'
        responses.write_text(json.dumps({endpoint+'commits?per_page=1': [{'sha': revision, 'commit': {'tree': {'sha': tree}}}],
            endpoint+f'git/trees/{tree}?recursive=1': {'sha': tree, 'truncated': False, 'tree': rows}}))
        return rows
    rows = publish(first)
    paths = [row['path'] for row in rows]
    with native_catalogue_transport(base, repo, first, paths, context['env'], git_enabled=False) as env:
        native('refresh', session, [first, 'first'], env)
    assert not (checkout/'.git').exists() and marker.read_text().strip() == first
    lock_id = (lock.stat().st_dev, lock.stat().st_ino)
    expected_bytes = marker.stat().st_size + sum(row['size'] for row in rows)
    storage = '/api/storage/cleanup/'
    def preview(scope):
        return request(storage+'preview', {'mode': 'cache', **scope})['groups']
    def selected(groups):
        return next(row for row in groups if row['ownerId'] == app_id and row['groupId'] == 'codex-marketplace')
    request_log = base/'curated-github.json.requests'
    proof_root = data/'codex-marketplace-proofs'
    def requests_seen():
        return [json.loads(line) for line in request_log.read_text().splitlines()] if request_log.exists() else []
    def review_when_quiet(scope, revision):
        # Another old native app-server can keep the host-wide census or an exclusive generation gate occupied.
        # Retry only a read-only preview and only while the known test checkout remains exactly the expected revision.
        deadline = time.monotonic() + 60
        while True:
            assert checkout.is_dir() and marker.read_text().strip() == revision
            review = preview(scope)
            row = selected(review)
            if row['state'] == 'eligible':
                return review
            if (row['state'], row.get('reason')) != ('protected', 'no-verified-cleanup-candidates') or time.monotonic() >= deadline:
                raise AssertionError({'stage': 'marketplace eligibility', 'state': row['state'], 'reason': row.get('reason'),
                    'hasVerifiedRevision': (proof_root/(revision+'.json')).is_file(),
                    'officialRequestStates': [call['status'] for call in requests_seen()[-8:]]})
            time.sleep(4)
    def eligible(row):
        assert (row['eligibleBytes'], row['eligibleFiles']) == (expected_bytes, len(rows)+1)
    proof = proof_root/(first+'.json')
    assert not proof.exists()
    with legacy_reader():
        protected = selected(preview({}))
        assert (protected['state'], protected['reason']) == ('protected', 'no-verified-cleanup-candidates')
        assert not proof.exists()
    first_review = selected(review_when_quiet({}, first))
    eligible(first_review)
    assert proof.is_file()
    assert {call['resource'] for call in requests_seen() if call['status'] == 200} == set(json.loads(responses.read_text()))
    scope = {'appId': app_id, 'installationId': first_review['installationId']}
    before_pid = running_pid()
    lifecycle('stop')
    second = commit('second')
    assert first != second
    responses.write_text('{}')
    lifecycle('start')
    assert running_pid() != before_pid
    offline_review = review_when_quiet(scope, first)
    chosen = selected(offline_review)
    eligible(chosen)
    assert {row['groupId']: row['state'] for row in offline_review if row['groupId'] in ('native-context', 'provider-settings')} == {
        'native-context': 'protected', 'provider-settings': 'protected'}
    def reviewed_request(chosen):
        pick = {key: chosen[key] for key in ('ownerId', 'installationId', 'groupId', 'planDigest')}
        return {'mode': 'cache', **scope, 'requestId': str(uuid.uuid4()), 'groups': [pick]}
    apply = reviewed_request(chosen)
    completed = request(storage+'apply', apply)
    result, = completed['results']
    assert (result['state'], result['removedBytes']) == ('completed', expected_bytes), result
    assert not checkout.exists() and not marker.exists()
    assert (lock.stat().st_dev, lock.stat().st_ino) == lock_id and unknown.read_bytes() == b'not part of a curated catalogue'
    receipt_path = home/'.hosty-installed-plugin-bundles.json'
    durable_identity = receipt_path.read_bytes()
    verified = json.loads(durable_identity)
    assert verified['version'] == 1 and verified['config'] == hashlib.sha256((home/'config.toml').read_bytes()).hexdigest()
    bundle, = verified['installed']
    assert (bundle['marketplace'], bundle['plugin'], bundle['version']) == ('storage-fixture', 'offline-only', '1.0.0')
    members = [file for file in (home/'plugins/cache/storage-fixture/offline-only/1.0.0').rglob('*') if file.is_file()]
    assert len(bundle['digest']) == 64 and (bundle['files'], bundle['bytes']) == (len(members), sum(f.stat().st_size for f in members))
    # Native skill discovery must remain usable while *both* curated and local marketplace sources are absent.
    shutil.rmtree(base/('fixture-marketplace-'+session))
    native('offline-skill', session)
    assert not checkout.exists() and not marker.exists()
    retained()
    with native_catalogue_transport(base, repo, second, paths, context['env'], git_enabled=True) as env:
        native('refresh', session, [second, 'second'], env)
    assert ' of https://github.com/openai/plugins' in (checkout/'.git/FETCH_HEAD').read_text()
    publish(second)
    assert marker.read_text().strip() == second and (checkout/'edition.txt').read_text() == 'second revision\n'
    assert request(storage+'apply', apply) == completed
    assert marker.read_text().strip() == second and (checkout/'edition.txt').read_text() == 'second revision\n'
    git_review = selected(review_when_quiet(scope, second))
    git_members = [file for file in checkout.rglob('*') if file.is_file()] + [marker]
    assert (git_review['state'], git_review['eligibleFiles'], git_review['eligibleBytes']) == (
        'eligible', len(git_members), sum(member.stat().st_size for member in git_members)), git_review
    git_bytes = git_review['eligibleBytes']
    second_apply = reviewed_request(git_review)
    git_result, = request(storage+'apply', second_apply)['results']
    assert (git_result['state'], git_result['removedBytes']) == ('completed', git_bytes), git_result
    assert not checkout.exists() and not marker.exists() and (lock.stat().st_dev, lock.stat().st_ino) == lock_id
    native('offline-skill', session)
    native('invoke-skill', session)
    assert receipt_path.read_bytes() == durable_identity
    retained()
    say(f'PASS: Storage removed {len(rows)+1} verified catalogue files ({expected_bytes} bytes) offline after provider restart; '
        f'fresh offline Codex loaded the installed skill and synced a new Git revision, which exact replay preserved; '
        f'a new review removed {len(git_members)} Git files ({git_bytes} bytes) and the explicit native turn delivered the installed skill instructions to the loopback model')
