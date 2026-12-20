import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

// Invoked by the managed Shell fixture. Credentials remain in memory and browser state
// is discarded at exit. Do not print Playwright errors: their call logs may include inputs.
let stage = "configuration";
let browser;
let page;
try {
  const config = JSON.parse(readFileSync(0, "utf8"));
  const { chromium } = await import(pathToFileURL(config.playwrightModule).href);
  browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, colorScheme: "dark" });
  page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", () => pageErrors.push("page_error"));
  async function waitForCheck(read, timeout = 150000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      const value = await read();
      if (value) return value;
      await delay(250);
    }
    throw new Error("Browser observation deadline exceeded");
  }

  const dialog = page.getByRole("dialog", { name: "Clean up storage" });
  const ownerButton = group => dialog.getByRole("button", { name: group.ownerLabel, exact: true });
  const checkboxFor = (group, scope = dialog) => scope.getByRole("checkbox", { name: group.label, exact: true });
  async function openCleanup(appId) {
    const reply = page.waitForResponse(response => {
      if (response.url() !== config.appOrigin + "/api/core/api/storage/cleanup/preview" || response.request().method() !== "POST") return false;
      const scope = response.request().postDataJSON();
      return scope.mode === "optional" && scope.includeBackups === true && scope.appId === appId;
    });
    await page.getByRole("button", { name: /^Clean up[… .]*$/ }).click();
    const response = await reply;
    assert.equal(response.status(), 200);
    return response.json();
  }
  async function openOwner(group) {
    const button = ownerButton(group);
    await button.waitFor();
    assert.equal(await button.getAttribute("aria-expanded"), "false");
    const sectionId = await button.getAttribute("aria-controls");
    assert(sectionId);
    await button.click();
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    return dialog.locator(`[id=${JSON.stringify(sectionId)}]`);
  }
  async function applyCleanup() {
    const reply = page.waitForResponse(response => response.url() === config.appOrigin + "/api/core/api/storage/cleanup/apply" && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Delete selected items", exact: true }).click();
    const response = await reply;
    assert.equal(response.status(), 200);
    const scope = response.request().postDataJSON();
    assert.equal(scope.mode, "optional");
    assert.equal(scope.includeBackups, true);
    return (await response.json()).results.filter(row => row.source === "backup");
  }
  async function backupIds(appId) {
    return page.evaluate(async id => {
      const response = await fetch("/api/core/api/apps/" + id + "/backups", { cache: "no-store" });
      if (!response.ok) throw new Error("Could not read fixture backups");
      return (await response.json()).backups.map(item => item.backupId).sort();
    }, appId);
  }

  stage = "Core login page";
  await page.goto(config.coreOrigin + "/login?returnTo=%2Faccount%2Ftokens", { waitUntil: "domcontentloaded" });
  stage = "normal password submission";
  await page.getByLabel("Email", { exact: true }).fill(config.email);
  await page.getByLabel("Password", { exact: true }).fill(config.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  stage = "authenticated Core session";
  await page.waitForURL(config.coreOrigin + "/account/tokens", { waitUntil: "domcontentloaded" });
  await waitForCheck(() => page.evaluate(async () => (await (await fetch("/api/auth/session", { cache: "no-store" })).json()).authenticated === true));

  stage = "Core launch and Settings navigation";
  await page.goto(config.appUrl, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor({ timeout: 60000 });
  await page.goto(config.appOrigin + "/settings?tab=host&section=storage", { waitUntil: "domcontentloaded" });
  stage = "Storage heading";
  await page.getByRole("heading", { name: "Storage", exact: true }).waitFor({ timeout: 60000 });
  stage = "Host heading";
  await page.getByRole("heading", { name: "Host", level: 1, exact: true }).waitFor();
  stage = "selected Storage tab";
  assert.equal(await page.getByRole("tab", { name: "Storage", exact: true }).getAttribute("aria-selected"), "true");
  stage = "Hosty storage overview";
  await page.getByRole("heading", { name: "Hosty storage", exact: true }).waitFor();
  const categories = page.getByRole("list", { name: "Storage categories", exact: true });
  await categories.waitFor();
  assert.equal(await categories.getByRole("button").count(), 6);
  assert.equal(await page.locator('button[title^="Applications:"]').count(), 1);

  stage = "host cleanup review";
  const hostPreview = await openCleanup();
  assert(hostPreview.groups.some(group => group.ownerId === "hosty:core"));
  const [first, second, removed] = config.archiveOwners;
  const initialIds = await backupIds(first);
  assert.equal(initialIds.length, 2);
  const firstGroup = hostPreview.groups.find(group => group.ownerId === first && group.source === "backup");
  assert.equal(firstGroup.eligibleFiles, 2);
  await ownerButton(firstGroup).waitFor();
  for (const name of ["Include nonessential data", "Delete all backups"]) {
    assert.equal(await dialog.getByRole("checkbox", { name, exact: true }).count(), 0);
  }
  assert.equal(await checkboxFor(firstGroup).count(), 0);
  const firstOwner = await openOwner(firstGroup);
  const firstGroupCheckbox = checkboxFor(firstGroup, firstOwner);
  assert.equal(await firstGroupCheckbox.isChecked(), false);
  await firstGroupCheckbox.check();
  await dialog.getByRole("region", { name: "Cleanup summary" }).getByText("Selected for deletion", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await dialog.evaluate(element => element.scrollWidth > element.clientWidth), false);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1100 });
  assert.deepEqual(await backupIds(first), initialIds);

  stage = "recount and cached measurement";
  const before = await page.evaluate(async () => (await (await fetch("/api/core/api/storage", { cache: "no-store" })).json()).snapshot.id);
  const refreshResponse = page.waitForResponse(response => response.url() === config.appOrigin + "/api/core/api/storage/refresh" && response.request().method() === "POST");
  await page.getByRole("button", { name: "Recount now", exact: true }).click();
  assert.equal((await refreshResponse).status(), 202);
  const completed = await waitForCheck(() => page.evaluate(async before => {
    const state = await (await fetch("/api/core/api/storage", { cache: "no-store" })).json();
    return state.snapshot && state.snapshot.id !== before && !state.isScanning ? state : null;
  }, before));
  await waitForCheck(() => page.locator("time").first().getAttribute("datetime").then(value => value === completed.snapshot.measuredAt));
  await page.getByRole("button", { name: "Recount now", exact: true }).waitFor();

  stage = "category and resource disclosure";
  const applications = categories.getByRole("button", { name: /^Applications/ });
  await applications.click();
  assert.equal(await applications.getAttribute("aria-pressed"), "true");
  const applicationResources = page.getByRole("list", { name: "Applications resources", exact: true });
  await applicationResources.getByRole("button", { name: /^Hosty Shell/ }).click();
  await page.getByText("Path inside Hosty", { exact: true }).waitFor();
  const applicationLink = page.getByRole("link", { name: "Application storage", exact: true });
  assert.equal(await applicationLink.getAttribute("href"), "/apps/hosty.shell?section=storage");

  stage = "responsive overview";
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await page.setViewportSize({ width: 1440, height: 1100 });

  stage = "application Storage tab and overview return";
  await applicationLink.click();
  await page.getByRole("heading", { name: "Application storage", exact: true }).waitFor({ timeout: 60000 });
  await page.getByRole("heading", { name: "Related resources", exact: true }).waitFor();
  stage = "application cleanup review";
  const appReview = await openCleanup("hosty.shell");
  assert.equal(await dialog.getByRole("tab", { name: /Uninstalled apps/ }).count(), 0);
  assert(appReview.groups.every(group => group.ownerId === "hosty.shell"));
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  const contents = page.getByRole("list", { name: "Application contents", exact: true });
  await contents.getByRole("button", { name: /^Cache/ }).click();
  await page.getByText(/^Logical file size:/).waitFor();
  await page.getByRole("link", { name: "Hosty storage overview", exact: true }).click();
  await page.getByRole("heading", { name: "Hosty storage", exact: true }).waitFor();
  assert.equal(new URL(page.url()).search, "?tab=host&section=storage");
  stage = "per-app backup removal";
  await page.goto(config.appOrigin + "/apps/" + first + "?section=storage", { waitUntil: "domcontentloaded" });
  const firstPreview = await openCleanup(first);
  const archive = firstPreview.groups.find(group => group.source === "backup" && group.ownerId === first);
  assert.equal(archive.eligibleFiles, 2);
  assert(archive.eligibleBytes > 0 && firstPreview.groups.every(group => group.ownerId === first));
  const archiveCheckbox = checkboxFor(archive);
  await archiveCheckbox.waitFor();
  assert.equal(await archiveCheckbox.isChecked(), false);
  await archiveCheckbox.check();
  const lateId = await page.evaluate(async appId => {
    const csrf = await (await fetch("/api/core/api/auth/csrf")).json();
    const reply = await fetch("/api/core/api/apps/" + appId + "/backups", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Hosty-CSRF": csrf.token }, body: "{}" });
    if (!reply.ok) throw new Error("Could not create the later fixture backup");
    return (await reply.json()).backup.backupId;
  }, first);
  const applied = await applyCleanup();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].state, "completed");
  assert.deepEqual(await backupIds(first), [lateId]);
  assert.equal((await backupIds(second)).length, 1);

  stage = "uninstalled app folder review";
  await page.goto(config.appOrigin + "/settings?tab=host&section=storage", { waitUntil: "domcontentloaded" });
  await openCleanup();
  const folderPreview = page.waitForResponse(response => response.url() === config.appOrigin + "/api/core/api/storage/cleanup/preview"
    && response.request().method() === "POST" && response.request().postDataJSON().mode === "uninstalled");
  await dialog.getByRole("tab", { name: /Uninstalled apps/ }).click();
  const previewReplyFolders = await folderPreview;
  assert.equal(previewReplyFolders.status(), 200);
  const inventory = await previewReplyFolders.json();
  assert(inventory.groups.some(group => group.ownerId === removed && group.state === "eligible"),
    "Missing retained app in folder inventory. Partial review = " + inventory.partial);
  stage = "uninstalled app selection";
  const folder = dialog.getByRole("checkbox", { name: removed, exact: true });
  await folder.waitFor();
  assert.equal(await folder.isChecked(), false);
  assert.equal(await dialog.getByRole("checkbox", { name: first, exact: true }).count(), 0);
  const reviewFolders = dialog.getByRole("button", { name: "Review folders", exact: true });
  assert(await reviewFolders.isDisabled());
  await folder.check();
  await page.setViewportSize({ width: 390, height: 844 });
  await reviewFolders.click();
  stage = "uninstalled app confirmation";
  const confirmationDialog = page.getByRole("dialog", { name: "Delete 1 app folder?", exact: true });
  await confirmationDialog.getByText("apps/" + removed + "/", { exact: true }).waitFor();
  assert.equal(await confirmationDialog.evaluate(element => element.scrollWidth > element.clientWidth), false);
  await confirmationDialog.getByRole("button", { name: "Back", exact: true }).click();
  assert(await folder.isChecked());
  await reviewFolders.click();
  stage = "uninstalled app deletion";
  const folderReply = page.waitForResponse(response => response.url() === config.appOrigin + "/api/core/api/storage/cleanup/apply"
    && response.request().method() === "POST");
  await confirmationDialog.getByRole("button", { name: "Delete folders", exact: true }).click();
  const folderResponse = await folderReply;
  assert.equal(folderResponse.status(), 200);
  assert.equal(folderResponse.request().postDataJSON().mode, "uninstalled");
  assert.deepEqual((await folderResponse.json()).results.map(row => [row.ownerId, row.source, row.state]),
    [[removed, "app-folder", "completed"]]);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 1100 });

  stage = "host-wide backup removal";
  await page.goto(config.appOrigin + "/settings?tab=host&section=storage", { waitUntil: "domcontentloaded" });
  const hostReview = await openCleanup();
  const reviewed = hostReview.groups.filter(group => group.source === "backup" && group.state === "eligible");
  assert.deepEqual(reviewed.map(group => group.ownerId).sort(), [first, second, removed].sort());
  assert(reviewed.every(group => group.eligibleFiles === 1 && group.eligibleBytes > 0));
  const firstHostGroup = reviewed.find(group => group.ownerId === first);
  const firstOwnerSelection = dialog.getByRole("checkbox", { name: "Select all for " + firstHostGroup.ownerLabel, exact: true });
  await firstOwnerSelection.waitFor();
  assert.equal(await firstOwnerSelection.isChecked(), false);
  await firstOwnerSelection.check();
  const firstHostOwner = await openOwner(firstHostGroup);
  assert.equal(await checkboxFor(firstHostGroup, firstHostOwner).isChecked(), true);
  const removedGroup = reviewed.find(group => group.ownerId === removed);
  const removedOwner = await openOwner(removedGroup);
  const removedCheckbox = checkboxFor(removedGroup, removedOwner);
  assert.equal(await removedCheckbox.isChecked(), false);
  await removedCheckbox.check();
  const secondGroup = reviewed.find(group => group.ownerId === second);
  const secondOwner = await openOwner(secondGroup);
  assert.equal(await checkboxFor(secondGroup, secondOwner).isChecked(), false);
  const hostResults = await applyCleanup();
  assert.deepEqual(hostResults.map(row => [row.ownerId, row.state]).sort(), [[first, "completed"], [removed, "completed"]].sort());
  assert.deepEqual(await backupIds(first), []);
  assert.equal((await backupIds(second)).length, 1);
  await dialog.waitFor({ state: "hidden" });
  const remaining = await openCleanup();
  const remainingGroup = remaining.groups.find(group => group.ownerId === second && group.source === "backup" && group.state === "eligible");
  assert(remainingGroup);
  const remainingOwner = await openOwner(remainingGroup);
  await checkboxFor(remainingGroup, remainingOwner).check();
  const remainingResults = await applyCleanup();
  assert.deepEqual(remainingResults.map(row => [row.ownerId, row.state]), [[second, "completed"]]);
  assert.deepEqual(await backupIds(second), []);
  assert.deepEqual(pageErrors, []);
  console.log("PASS: real browser login, host and installation cleanup, reviewed app folder removal, separate backup removal, recount and mobile layout");
  if (process.platform !== "win32") await checkReset();
  await context.close();

  async function checkReset() {
    stage = "single application reset";
    assert.equal(await page.getByRole("button", { name: "Reset app…", exact: true }).count(), 0);
    const resetAppId = config.resetAppId;
    await page.goto(config.appOrigin + "/apps/" + resetAppId + "?section=storage", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Reset app…", exact: true }).waitFor();
    const beforeReset = await page.evaluate(async appId => {
      const csrf = await (await fetch("/api/core/api/auth/csrf")).json();
      const reply = await fetch("/api/core/api/apps/" + appId + "/backups", { method: "POST",
        headers: { "Content-Type": "application/json", "X-Hosty-CSRF": csrf.token }, body: "{}" });
      if (!reply.ok) throw new Error("Could not create the fixture's existing backup");
      return (await reply.json()).backup.backupId;
    }, resetAppId);
    await page.getByRole("button", { name: "Reset app…", exact: true }).click();
    const resetDialog = page.getByRole("dialog", { name: "Reset Reset fixture", exact: true });
    assert(await resetDialog.getByRole("checkbox", { name: "Create a backup before resetting" }).isChecked());
    const resetRoute = config.appOrigin + "/api/core/api/storage/apps/" + resetAppId + "/reset";
    const previewReply = page.waitForResponse(response => response.url() === resetRoute + "/preview" && response.request().method() === "POST");
    await resetDialog.getByRole("button", { name: "Review reset", exact: true }).click();
    const resetPreview = await previewReply;
    assert.equal(resetPreview.status(), 200);
    const reviewedReset = await resetPreview.json();
    assert.equal(reviewedReset.appId, resetAppId);
    assert.equal(reviewedReset.checkpoint, true);
    assert.equal(reviewedReset.wasRunning, true);
    await resetDialog.getByText("Unclassified primary data, private", { exact: true }).waitFor();
    const resetButton = resetDialog.getByRole("button", { name: "Reset app", exact: true });
    assert(await resetButton.isDisabled());
    const confirmation = resetDialog.getByRole("textbox", { name: "Type " + resetAppId + " to confirm", exact: true });
    await confirmation.fill(resetAppId + " ");
    assert(await resetButton.isDisabled());
    await confirmation.fill(resetAppId);
    const beforeStart = await (await fetch(config.resetHealthUrl)).json();
    // Complete the first authorized request in Core but drop its response to the browser.
    // An uncertain operator retries the original reviewed action and receives its receipt.
    let originalResult;
    let originalStatus;
    let replacementPid;
    await page.route(resetRoute + "/apply", async route => {
      if (originalResult) return route.continue();
      try {
        const original = await route.fetch();
        originalStatus = original.status();
        originalResult = await original.json();
        if (originalStatus === 200) replacementPid = (await (await fetch(config.resetHealthUrl)).json()).pid;
      } finally {
        await route.abort("failed");
      }
    });
    const responseLost = page.waitForEvent("requestfailed", request => request.url() === resetRoute + "/apply");
    await resetButton.click();
    await responseLost;
    assert.equal(originalStatus, 200);
    assert.equal(originalResult.requestId, reviewedReset.requestId);
    assert.equal(originalResult.phase, "completed");
    assert.notEqual(replacementPid, beforeStart.pid);
    const resetReply = page.waitForResponse(response => response.url() === resetRoute + "/apply" && response.request().method() === "POST");
    await resetDialog.getByRole("button", { name: "Retry reset", exact: true }).click();
    const reset = await resetReply;
    assert.equal(reset.status(), 200);
    assert.deepEqual(await reset.json(), originalResult);
    assert.equal((await (await fetch(config.resetHealthUrl)).json()).pid, replacementPid);
    await resetDialog.getByText("Reset fixture was reset. The app is running again.", { exact: true }).waitFor();
    const resetBackups = await backupIds(resetAppId);
    assert.equal(resetBackups.length, 2);
    assert(resetBackups.includes(beforeReset));
    console.log("PASS: running app reset, healthy replacement, and exact receipt on retry after the response was lost");
    assert.deepEqual(pageErrors, []);
  }
} catch (error) {
  const route = page ? new URL(page.url()) : null;
  const safePath = route && ["/login", "/account/tokens", "/api/auth/session", "/settings", "/dashboard"].includes(route.pathname) ? route.pathname : "other";
  const safeDetail = ["Storage heading", "Host heading", "selected Storage tab", "Hosty storage overview", "recount and cached measurement", "category and resource disclosure", "responsive overview", "application Storage tab and overview return", "host cleanup review", "application cleanup review", "per-app backup removal", "host-wide backup removal", "uninstalled app folder review", "uninstalled app selection", "uninstalled app confirmation", "uninstalled app deletion", "single application reset"].includes(stage) ? "; " + error.message.split("\n")[0] : "";
  console.error("Storage browser acceptance failed at " + stage + " (" + error.name + "; " + (route?.origin ?? "no-page") + safePath + safeDetail + ")");
  process.exitCode = 1;
} finally {
  await browser?.close();
}
