// Real Core password login, Harness identity and disposable child-Core workspace data.
// Supply { core, harness, link, email, password, outputDirectory?, shell?, shellLink?, shellAppId? } on stdin.
// The caller owns the child environment and its cleanup. No provider prompts are sent.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const { chromium } = await import(process.env.HOSTY_WORK_PLAYWRIGHT_MODULE || 'playwright');
let input = ''; for await (const chunk of process.stdin) input += chunk;
const config = JSON.parse(input); input = '';
const secrets = new Set([config.password]);
const redact = value => {
  let result = String(value);
  for (const secret of secrets) if (secret) result = result.split(secret).join('[REDACTED]');
  return result.replace(/([?&](?:code|state|setupToken|recoveryToken)=)[^&\s]+/gi, '$1[REDACTED]');
};
const browser = await chromium.launch({ headless: true, channel: process.env.HOSTY_WORK_BROWSER_CHANNEL || 'chrome' });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
let diagnosticPage = page;
page.setDefaultTimeout(30_000);
const errors = [], deleteRequests = [], sessionDeletes = [];
let messages = 0;
let fixtureDiagnostics = {};
page.on('pageerror', error => errors.push(redact(error.message)));
context.on('page', opened => opened.on('pageerror', error => errors.push(redact(error.message))));
context.on('request', request => {
  const pathname = new URL(request.url()).pathname;
  if (request.method() === 'POST' && pathname.endsWith('/messages')) messages++;
  if (request.method() === 'POST' && /^\/api\/development-workspaces\/[^/]+\/delete$/.test(pathname)) deleteRequests.push(pathname);
  if (request.method() === 'DELETE' && /^\/api\/sessions\/[^/]+$/.test(pathname)) sessionDeletes.push(pathname);
});

try {
  await page.goto(config.core + '/login?returnTo=%2Fapi%2Fauth%2Fsession');
  config.core = new URL(page.url()).origin;
  config.harness = new URL(config.harness).origin;
  await page.getByLabel('Email', { exact: true }).fill(config.email);
  await page.getByLabel('Password', { exact: true }).fill(config.password); config.password = '';
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/login' && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Sign in', exact: true }).click(),
  ]);
  const identity = await (await page.request.get(config.core + '/api/auth/session')).json();
  assert.equal(identity.authenticated, true, 'Normal child Core password login succeeds');
  const csrf = await (await page.request.get(config.core + '/api/auth/csrf')).json(); secrets.add(csrf.token);
  const appId = config.appId || 'hosty.harness';
  const verifier = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''); secrets.add(verifier);
  const launch = await page.request.post(config.core + '/api/apps/' + encodeURIComponent(appId) + '/launch-code', {
    headers: { Origin: config.core, 'X-Hosty-CSRF': csrf.token },
    data: { redirectUri: config.link, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), codeChallengeMethod: 'S256' },
  });
  assert.equal(launch.status(), 200, 'Core issues the ordinary application launch code');
  const code = (await launch.json()).code; secrets.add(code);
  const exchange = await page.request.post(config.harness + '/api/auth/app-code', {
    headers: { Origin: config.harness }, data: { code, codeVerifier: verifier },
  });
  assert.equal(exchange.status(), 200, 'Harness accepts Core PKCE identity');

  const api = async (route, data, method = data === undefined ? 'GET' : 'POST') => {
    const response = await page.request.fetch(config.harness + '/api' + route, {
      method, headers: { Origin: config.harness }, ...(data === undefined ? {} : { data }), timeout: 180_000,
    });
    assert.equal(response.status(), 200, 'Synthetic child Harness API operation succeeds');
    return response.json();
  };
  const suffix = randomUUID().slice(0, 8);
  const titles = {
    standalone: 'Sessions QA standalone ' + suffix,
    first: 'Sessions QA implementation ' + suffix,
    second: 'Sessions QA review ' + suffix,
    workspace: 'Sessions QA workspace ' + suffix,
  };
  const standalone = await api('/sessions', { title: titles.standalone });
  const first = await api('/sessions', { title: titles.first });
  const nav = page.locator('nav[aria-label="Sessions"]');
  // Keep the background selection inspectable while Radix hides it from accessibility.
  const row = (title, list = nav) => list.locator('button').filter({ has: page.getByTitle(title, { exact: true }) });
  const region = title => page.getByRole('region', { name: title, exact: true });
  const details = page.getByRole('complementary', { name: 'Workspace details', exact: true });
  await page.goto(config.harness + '/chats/?session=' + encodeURIComponent(first.id));
  await nav.getByRole('button', { name: 'Pin ' + titles.first, exact: true }).click();
  const pinned = nav.getByRole('region', { name: 'Pinned', exact: true });
  await pinned.getByRole('button', { name: 'Unpin ' + titles.first, exact: true }).waitFor();
  const tree = await api('/sessions/' + first.id + '/workspaces', {
    action: 'prepare', requestId: randomUUID(), appId: config.sourceAppId || appId,
    targetBranch: 'main', name: titles.workspace,
  });
  assert.ok(tree.workspaceId && tree.id && tree.path && tree.branch, 'Core prepares a real disposable workspace');
  const unpinWorkspace = pinned.getByRole('button', { name: 'Unpin ' + titles.workspace, exact: true });
  await unpinWorkspace.waitFor();
  assert.equal(await row(titles.first).count(), 0, 'The originating chat has no duplicate navigation row');
  await row(titles.standalone).click();
  await region(titles.standalone).waitFor();
  await details.waitFor({ state: 'hidden' });
  await row(titles.workspace, pinned).click();
  await page.waitForFunction(id => new URL(location.href).searchParams.get('session') === id, first.id);
  await region(titles.first).waitFor();
  await details.waitFor();
  await page.reload();
  await unpinWorkspace.click();
  await pinned.waitFor({ state: 'hidden' });
  // Preparation initially discloses the workspace name for the owner's idle binding.
  // Explicit metadata updates publish the synthetic chat titles without starting a worker.
  await api('/sessions/' + first.id, { title: titles.first }, 'PATCH');
  const participants = await api('/development-workspaces/' + tree.workspaceId + '/participants');
  const second = await api('/workspace-sessions', {
    requestId: randomUUID(), workspaceId: tree.workspaceId, expectedRevision: participants.revision,
  });
  await api('/sessions/' + second.id, { title: titles.second }, 'PATCH');
  const readyParticipants = await api('/development-workspaces/' + tree.workspaceId + '/participants');
  fixtureDiagnostics = { participants: readyParticipants.sessions.map(binding => ({
    title: binding.title, attached: binding.attached, canOpen: binding.canOpen,
    first: binding.sessionId === first.id, second: binding.sessionId === second.id,
    matchesFirstTitle: binding.title === titles.first, matchesSecondTitle: binding.title === titles.second,
  })) };

  const trash = () => nav.getByRole('button', { name: 'Delete workspace ' + titles.workspace, exact: true });
  const showNav = async () => {
    if (!await nav.isVisible()) await page.getByRole('button', { name: 'Show sessions', exact: true }).click();
    await nav.waitFor();
  };
  const assertGrouped = async () => {
    await row(titles.workspace).waitFor(); await row(titles.standalone).waitFor();
    assert.equal(await row(titles.workspace).count(), 1, 'One row represents the workspace');
    assert.equal(await row(titles.first).count(), 0, 'The first attached chat is not duplicated in Sessions');
    assert.equal(await row(titles.second).count(), 0, 'The second attached chat is not duplicated in Sessions');
    assert.equal(await nav.getByRole('button', { name: 'New session', exact: true }).isEnabled(), true);
  };
  const screenshot = async name => {
    if (!config.outputDirectory) return;
    await mkdir(config.outputDirectory, { recursive: true });
    await page.screenshot({ path: path.join(config.outputDirectory, name + '.png'), fullPage: true });
  };
  const openDelete = async () => {
    await row(titles.workspace).hover();
    await page.waitForFunction(element => getComputedStyle(element).opacity === '1', await trash().elementHandle());
    const url = page.url(), priorDeletes = deleteRequests.length;
    await trash().click();
    const dialog = page.getByRole('dialog', { name: 'Delete workspace?', exact: true });
    await dialog.waitFor();
    await dialog.getByRole('heading', { name: titles.workspace, exact: true }).waitFor();
    await dialog.getByText('Local branch: ' + tree.branch, { exact: true }).waitFor();
    assert.equal(await dialog.getByText(tree.path, { exact: true }).count(), 1, 'The existing dialog shows real Core deletion details');
    assert.equal(page.url(), url, 'Opening row Delete preserves the current URL');
    assert.equal(await row(titles.standalone).getAttribute('aria-current'), 'page', 'Delete does not select its workspace');
    assert.equal(deleteRequests.length, priorDeletes, 'Opening the dialog sends no deletion command');
    assert.equal(await dialog.getByRole('checkbox', { name: 'Also delete all my attached sessions', exact: true }).isChecked(), false,
      'Attached sessions are retained by default');
    return dialog;
  };

  await page.goto(config.harness + '/chats/?session=' + encodeURIComponent(standalone.id));
  await nav.waitFor(); await region(titles.standalone).waitFor(); await assertGrouped();
  await screenshot('work-desktop');

  await nav.getByRole('textbox', { name: 'Search sessions', exact: true }).fill(titles.second);
  await row(titles.workspace).waitFor();
  assert.equal(await row(titles.second).count(), 0, 'Searching an attached title still returns the workspace');
  await row(titles.standalone).waitFor({ state: 'detached' });
  await nav.getByRole('textbox', { name: 'Search sessions', exact: true }).fill('');
  await row(titles.workspace).click();
  const sessions = details.getByRole('region', { name: 'Workspace sessions', exact: true });
  await sessions.getByRole('button', { name: 'Open session ' + titles.first, exact: true }).waitFor();
  await sessions.getByRole('button', { name: 'Open session ' + titles.second, exact: true }).waitFor();
  await sessions.getByRole('button', { name: 'Open session ' + titles.second, exact: true }).click();
  await region(titles.second).waitFor();
  await page.waitForFunction(id => new URL(location.href).searchParams.get('session') === id, second.id);
  assert.equal(await row(titles.workspace).getAttribute('aria-current'), 'page');
  await screenshot('work-desktop-details');

  await row(titles.standalone).click(); await region(titles.standalone).waitFor();
  await page.waitForFunction(id => new URL(location.href).searchParams.get('session') === id, standalone.id);
  let dialog = await openDelete(); await screenshot('work-delete');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(element => document.activeElement === element, await trash().elementHandle());
  assert.equal(await trash().evaluate(element => document.activeElement === element), true, 'Cancel restores the row trash focus');
  assert.equal(deleteRequests.length, 0);

  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'dark' });
  await showNav(); await assertGrouped();
  assert.ok(await page.locator('html').evaluate(element => element.scrollWidth <= innerWidth), 'Narrow Sessions does not overflow horizontally');
  await screenshot('work-narrow-dark');
  await row(titles.workspace).click();
  await page.getByRole('button', { name: 'Workspace details', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Workspace', exact: true });
  await sheet.getByRole('region', { name: 'Workspace sessions', exact: true })
    .getByRole('button', { name: 'Open session ' + titles.second, exact: true }).waitFor();
  assert.ok(await sheet.evaluate(element => element.scrollWidth <= element.clientWidth), 'Narrow workspace details fit the sheet');
  await screenshot('work-narrow-details-dark');
  await sheet.getByRole('button', { name: 'Back to conversation', exact: true }).click();
  await showNav(); await row(titles.standalone).click(); await region(titles.standalone).waitFor();
  await page.waitForFunction(id => new URL(location.href).searchParams.get('session') === id, standalone.id);
  await showNav(); dialog = await openDelete();
  await screenshot('work-narrow-delete-dark');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(element => document.activeElement === element, await trash().elementHandle());
  assert.equal(await trash().evaluate(element => document.activeElement === element), true, 'Narrow Cancel restores trash focus');

  await page.setViewportSize({ width: 1440, height: 1000 }); await page.emulateMedia({ colorScheme: 'light' });
  const alias = await context.newPage(); diagnosticPage = alias;
  await alias.goto(config.harness + '/development/?session=' + encodeURIComponent(second.id));
  await alias.locator('nav[aria-label="Sessions"]').waitFor();
  await alias.getByRole('region', { name: titles.second, exact: true }).waitFor();
  assert.equal(new URL(alias.url()).searchParams.get('session'), second.id, 'The compatibility page preserves explicit conversation selection');
  const advertised = alias.getByRole('navigation', { name: 'App pages', exact: true });
  await advertised.getByRole('link', { name: 'Sessions', exact: true }).waitFor();
  assert.equal(await advertised.getByRole('link', { name: /^(Chats|Workspaces)$/ }).count(), 0, 'Standalone advertises one unified destination');
  await alias.close(); diagnosticPage = page;

  if (config.shell) {
    config.shell = new URL(config.shell).origin;
    const shellCsrf = await (await page.request.get(config.core + '/api/auth/csrf')).json(); secrets.add(shellCsrf.token);
    const shellVerifier = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''); secrets.add(shellVerifier);
    const shellLaunch = await page.request.post(config.core + '/api/apps/' + encodeURIComponent(config.shellAppId) + '/launch-code', {
      headers: { Origin: config.core, 'X-Hosty-CSRF': shellCsrf.token },
      data: { redirectUri: config.shellLink, codeChallenge: createHash('sha256').update(shellVerifier).digest('base64url'), codeChallengeMethod: 'S256' },
    });
    const shellAuthorization = await shellLaunch.json();
    assert.equal(shellLaunch.status(), 200, 'Core authorizes the child Shell' + (shellLaunch.status() === 200 ? '' : ': ' + shellAuthorization.code));
    const shellCode = shellAuthorization.code; secrets.add(shellCode);
    assert.equal((await page.request.post(config.shell + '/api/auth/app-code', {
      headers: { Origin: config.shell }, data: { code: shellCode, codeVerifier: shellVerifier },
    })).status(), 200, 'Child Shell accepts normal Core app identity');
    const shellPage = await context.newPage(); diagnosticPage = shellPage;
    shellPage.setDefaultTimeout(60_000);
    await shellPage.goto(config.shell + '/workspace?app=' + encodeURIComponent(appId)
      + '&path=' + encodeURIComponent('/development?session=' + second.id));
    const embedded = shellPage.frameLocator('iframe[title^="Hosty Harness:"]');
    await embedded.locator('nav[aria-label="Sessions"]').waitFor();
    await embedded.getByRole('region', { name: titles.second, exact: true }).waitFor();
    assert.equal(await embedded.getByRole('navigation', { name: 'App pages', exact: true }).isVisible(), false, 'Embedded Harness delegates page navigation to Shell');
    const hostNav = shellPage.getByRole('navigation', { name: 'Host navigation', exact: true });
    const expand = hostNav.getByRole('button', { name: 'Expand Hosty Harness pages', exact: true });
    if (await expand.count()) await expand.click();
    await hostNav.getByRole('button', { name: 'Sessions', exact: true }).click();
    await embedded.locator('nav[aria-label="Sessions"]').waitFor();
    await shellPage.waitForFunction(() => new URL(location.href).searchParams.get('path')?.startsWith('/chats'));
    assert.equal(await hostNav.getByRole('button', { name: /^(Chats|Workspaces)$/ }).count(), 0, 'Shell advertises the same single Sessions destination');
    const embeddedDocument = await embedded.locator('html').elementHandle();
    await embedded.locator('nav[aria-label="Sessions"] button').filter({ hasText: titles.standalone }).click();
    await embedded.getByRole('region', { name: titles.standalone, exact: true }).waitFor();
    const selectionReported = async id => shellPage.waitForFunction(id => {
      const route = new URL(location.href).searchParams.get('path');
      return route && new URL(route, location.origin).searchParams.get('session') === id;
    }, id);
    await selectionReported(standalone.id);
    assert.equal(await embedded.locator('html').evaluate((element, previous) => element === previous, embeddedDocument), true, 'Shell selection reporting preserves the iframe document');
    const draft = 'Unsent Sessions QA draft ' + suffix;
    await embedded.getByRole('textbox', { name: 'Message', exact: true }).fill(draft);
    await embedded.locator('nav[aria-label="Sessions"] button').filter({ hasText: titles.workspace }).click();
    await embedded.getByRole('region', { name: 'Workspace sessions', exact: true })
      .getByRole('button', { name: 'Open session ' + titles.second, exact: true }).click();
    await embedded.getByRole('region', { name: titles.second, exact: true }).waitFor();
    await selectionReported(second.id);
    await embedded.locator('nav[aria-label="Sessions"] button').filter({ hasText: titles.standalone }).click();
    await embedded.getByRole('region', { name: titles.standalone, exact: true }).waitFor();
    await selectionReported(standalone.id);
    assert.equal(await embedded.locator('html').evaluate((element, previous) => element === previous, embeddedDocument), true, 'Embedded session switching keeps the same document');
    assert.equal(await embedded.getByRole('textbox', { name: 'Message', exact: true }).inputValue(), draft, 'Session switching preserves the dirty composer draft');
    if (config.outputDirectory) await shellPage.screenshot({ path: path.join(config.outputDirectory, 'work-shell-embedded.png'), fullPage: true });
    await shellPage.reload();
    await embedded.getByRole('region', { name: titles.standalone, exact: true }).waitFor();
    assert.equal(await embedded.getByRole('textbox', { name: 'Message', exact: true }).inputValue(), draft, 'Reloading the reported Shell destination restores the selected chat and saved draft');
    await shellPage.close(); diagnosticPage = page;
    console.log('PASS: source Shell/Core URLs, normal Shell app identity, embedded compatibility route, one Sessions destination, selection reporting without iframe reload, preserved drafts and Shell reload restoration.');
  }

  dialog = await openDelete();
  const currentUrl = page.url();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await row(titles.workspace).waitFor({ state: 'detached', timeout: 180_000 });
  assert.deepEqual(deleteRequests, ['/api/development-workspaces/' + tree.workspaceId + '/delete'], 'Only the explicitly confirmed disposable workspace is deleted');
  assert.deepEqual(sessionDeletes, [], 'Workspace row deletion deletes no chat');
  assert.equal(page.url(), currentUrl, 'Deleting another workspace preserves the current chat URL');
  await row(titles.first).waitFor(); await row(titles.second).waitFor(); await row(titles.standalone).waitFor();
  assert.equal(await row(titles.standalone).getAttribute('aria-current'), 'page');
  await page.waitForFunction(element => document.activeElement === element, await nav.getByRole('button', { name: 'New session', exact: true }).elementHandle());
  assert.equal(await nav.getByRole('button', { name: 'New session', exact: true }).evaluate(element => document.activeElement === element), true, 'Removed-row focus falls back to New session');
  for (const session of [standalone, first, second]) assert.equal((await api('/sessions/' + session.id)).id, session.id, 'Accessible chats survive workspace deletion');
  await screenshot('work-retained-chats');
  assert.equal(messages, 0, 'The acceptance sends no provider prompts');
  assert.deepEqual(errors, [], 'Sessions has no browser runtime errors');
  console.log('PASS: child Core password login and PKCE, session pin transfer and workspace navigation, unified Sessions grouping/search, workspace sessions, desktop/narrow layout, hover Delete details/cancel/focus, explicit workspace deletion and retained chats.');
} catch (error) {
  const failureUrl = new URL(diagnosticPage.url());
  if (config.outputDirectory && [config.harness, config.shell].includes(failureUrl.origin)
      && ['/chats', '/development', '/workspace'].some(route => failureUrl.pathname.startsWith(route))) {
    try {
      await mkdir(config.outputDirectory, { recursive: true });
      await diagnosticPage.screenshot({ path: path.join(config.outputDirectory, 'work-failure.png'), fullPage: true });
      const visibleSurface = await diagnosticPage.evaluate(() => {
        const surface = document.querySelector('.harness-conversation');
        const details = surface?.querySelector('aside[aria-label="Workspace details"]');
        return {
          route: location.pathname, queryKeys: [...new URL(location.href).searchParams.keys()],
          headings: [...surface?.querySelectorAll('h1,h2,h3') ?? []].map(element => element.textContent?.trim()),
          selected: [...surface?.querySelectorAll('nav button[aria-current="page"]') ?? []].map(element => element.textContent?.trim()),
          frames: [...document.querySelectorAll('iframe')].map(element => ({
            title: element.title.split(':', 1)[0], route: new URL(element.src, location.href).pathname,
          })),
          sessionButtons: [...surface?.querySelectorAll('[aria-label="Workspace sessions"] button') ?? []]
            .map(element => ({ label: element.getAttribute('aria-label'), text: element.textContent?.trim() })),
          details: details ? { width: details.getBoundingClientRect().width, display: getComputedStyle(details).display,
            visible: Boolean(details.getClientRects().length), parentDisplay: getComputedStyle(details.parentElement).display } : null,
        };
      });
      await writeFile(path.join(config.outputDirectory, 'work-failure.json'), redact(JSON.stringify({ ...fixtureDiagnostics, ...visibleSurface }, null, 2)));
    } catch { /* Preserve the original acceptance failure when diagnostics are unavailable. */ }
  }
  console.error(redact(error instanceof Error ? error.stack || error.message : error));
  process.exitCode = 1;
} finally { await browser.close(); }
