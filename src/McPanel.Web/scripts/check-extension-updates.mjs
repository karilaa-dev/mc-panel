// Run against a local Vite server or installed panel. All API traffic uses fixtures.
// MCPANEL_WEB_URL=http://127.0.0.1:5173 node scripts/check-extension-updates.mjs
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const base = process.env.MCPANEL_WEB_URL || 'http://127.0.0.1:5173';
const evidence = process.env.MCPANEL_EVIDENCE_DIR || await mkdtemp(join(tmpdir(), 'mcpanel-extension-updates-'));
const browser = await chromium.launch({ executablePath: process.env.MCPANEL_CHROMIUM_PATH || undefined });
const server = { id: 'one', name: 'Fabric survival', iconRevision: null, kind: 'Fabric', version: '1.21.1', state: 'Stopped', port: 25565, memoryMb: 4096, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: false };
const identified = (versionId, versionNumber, update, iconUrl = null) => ({ status: 'Identified', projectId: versionId.split('-')[0], versionId, versionNumber, checkedAt: '2026-11-29T08:00:00Z', update, iconUrl });
const mod = (fileName, name, version, modrinth, hasIcon = false) => ({ fileName, size: 1_400_000, metadataFormat: 'fabric.mod.json', status: 'Parsed', message: null, license: 'MIT', mods: [{ id: name.toLowerCase().replace(/\W/g, ''), name, version, description: `${name} for Fabric.`, authors: ['Author'] }], modrinth, hasIcon, iconRevision: hasIcon ? '5f3a9c2e1d7' : null });
// Rectangular icons with marked corners (a wide Modrinth icon, a tall JAR logo): a cover crop would cut the marks off.
const rectSvg = (width, height, color) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${color}"/><rect width="12" height="12" fill="#fff"/><rect x="${width - 12}" y="${height - 12}" width="12" height="12" fill="#000"/></svg>`;
// A realistic long JAR name with no spaces to break on.
const longJar = 'create-fabric-6.0.6.1+build.1730-mc1.21.1-bundled-with-ponder-flywheel-and-registrate.jar';
/** Every extension icon on the page is contain-fit: its whole rectangular image is drawn inside its box. */
async function assertIconsFit(page, label) {
  await page.waitForFunction(() => [...document.querySelectorAll('[data-slot=extension-icon] img')].every(img => img.complete && img.naturalWidth > 0));
  const fits = await page.$$eval('[data-slot=extension-icon] img', images => images.map(img => {
    const box = img.getBoundingClientRect();
    const frame = img.parentElement.getBoundingClientRect();
    const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    return { src: img.src, objectFit: getComputedStyle(img).objectFit, natural: [img.naturalWidth, img.naturalHeight], drawn: [img.naturalWidth * scale, img.naturalHeight * scale], box: [box.width, box.height], frame: [frame.width, frame.height] };
  }));
  assert.ok(fits.length > 0, `${label}: icons rendered`);
  for (const fit of fits) {
    assert.equal(fit.objectFit, 'contain', `${label}: ${fit.src} is contain-fit`);
    assert.notEqual(fit.natural[0], fit.natural[1], `${label}: fixture icon is rectangular`);
    assert.ok(fit.drawn[0] <= fit.frame[0] + 0.5 && fit.drawn[1] <= fit.frame[1] + 0.5, `${label}: whole icon inside its frame ${JSON.stringify(fit)}`);
    assert.ok(Math.abs(fit.box[0] - fit.frame[0]) < 0.5 && Math.abs(fit.box[1] - fit.frame[1]) < 0.5, `${label}: image fills its square frame`);
  }
}
/** Every file name line holds one line, and a long one is truncated inside its own box rather than overflowing. */
async function assertFileNamesTruncate(page, root, label) {
  const lines = await page.$$eval(`${root} [data-file-name]`, nodes => nodes.map(node => {
    const box = node.getBoundingClientRect();
    const container = node.closest('tr, [role=dialog], aside').getBoundingClientRect();
    return { text: node.textContent, height: box.height, lineHeight: parseFloat(getComputedStyle(node).lineHeight), truncated: node.scrollWidth > node.clientWidth, right: box.right, containerRight: container.right };
  }));
  assert.ok(lines.length > 0, `${label}: file names rendered`);
  for (const line of lines) {
    assert.ok(line.height <= line.lineHeight + 1, `${label}: ${line.text} keeps one line (${line.height}px)`);
    assert.ok(line.right <= line.containerRight + 0.5, `${label}: ${line.text} stays inside its container`);
  }
  const long = lines.find(line => line.text === longJar);
  if (long) assert.ok(long.truncated, `${label}: the long JAR name is truncated`);
}
/** Every visible inventory row, with its height. */
const rowHeights = page => page.$$eval('table.record-table tbody tr', rows => rows.map(row => row.getBoundingClientRect().height));
// Table layout can hand one row a sub-pixel remainder; content never adds more than that.
const assertUniform = (heights, label) => assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, `${label}: ${heights}`);

/**
 * Thirty updates: the confirmation keeps its title and actions in view while the list scrolls, the
 * batch stays disabled when the page is left and opened again mid-request, the job reads stay
 * bounded, and the files that were not updated stay listed on the page in a bounded list.
 */
async function checkLargeBatch(theme, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  const count = 30;
  // Enough failures that the on-page list has to scroll.
  const failing = new Set(Array.from({ length: 12 }, (_, index) => `mod-${String(index * 2 + 1).padStart(2, '0')}.jar`));
  const updated = new Set();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let batches = 0;
  let inventoryReads = 0;
  let jobReads = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(theme => localStorage.setItem('theme', theme), theme);
  await page.route('**/api/v1/**', async route => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/api/v1', '');
    const name = index => `mod-${String(index).padStart(2, '0')}.jar`;
    let body = [];
    if (p === '/auth/status') body = { authenticated: true, setupRequired: false };
    else if (p === '/auth/antiforgery') body = { token: 'test-token' };
    else if (p === '/servers') body = [server];
    else if (p === '/servers/one') body = server;
    else if (p === '/servers/one/extension-updates') body = { folder: 'mods', available: count - updated.size, unseen: 0, pending: 0, checkedAt: '2026-11-29T08:00:00Z' };
    else if (p === '/servers/one/mods') {
      inventoryReads++;
      body = Array.from({ length: count }, (_, index) => updated.has(name(index))
        ? mod(name(index), `Mod ${index}`, '2.0.0', identified(`mod${index}-2`, '2.0.0', null))
        : mod(name(index), `Mod ${index} with a fairly long display name`, '1.0.0', identified(`mod${index}-1`, '1.0.0', { versionId: `mod${index}-2`, versionNumber: '2.0.0', versionName: null, publishedAt: null, seen: true })));
    }
    else if (p === '/servers/one/mods/updates/preview') body = { replacements: [] };
    else if (p === '/servers/one/mods/updates/batch') {
      batches++;
      const { updates } = req.postDataJSON();
      await held;
      body = { results: updates.map(({ fileName, versionId }) => failing.has(fileName)
        ? { fileName, versionId, job: null, error: { code: 'UPDATE_CHANGED', message: 'The available update changed. Refresh the list and try again.' } }
        : { fileName, versionId, job: { id: `job-${fileName}`, type: 'InstallMod', state: 'Queued', progress: 0, serverId: 'one' }, error: null }) };
    }
    else if (p.startsWith('/jobs/job-')) {
      jobReads++;
      const fileName = p.slice('/jobs/job-'.length);
      updated.add(fileName);
      body = { id: `job-${fileName}`, type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one' };
    }
    await route.fulfill({ json: body });
  });
  await page.goto(base + '/servers/one/mods');
  const updateAll = page.getByRole('button', { name: /Update all$/ });
  await page.getByRole('row').filter({ hasText: 'mod-29.jar' }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Update all' && !button.hasAttribute('aria-disabled')));
  await updateAll.click();
  const confirm = page.getByRole('alertdialog', { name: `Update ${count} mods?` });
  await confirm.waitFor();
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
  // The dialog fits the viewport; its title and both actions are fully visible without scrolling it.
  const inView = async locator => {
    const box = await locator.boundingBox();
    return box && box.y >= 0 && box.y + box.height <= height + 0.5 && box.x >= 0 && box.x + box.width <= width + 0.5;
  };
  assert.ok(await inView(confirm), `Large confirmation fits ${width}x${height}`);
  assert.ok(await inView(confirm.getByRole('heading', { name: `Update ${count} mods?` })), 'Title in view');
  assert.ok(await inView(confirm.getByRole('button', { name: 'Update all' })), 'Confirm in view');
  assert.ok(await inView(confirm.getByRole('button', { name: 'Cancel' })), 'Cancel in view');
  assert.equal(await confirm.evaluate(dialog => dialog.scrollHeight <= dialog.clientHeight + 1), true, 'The dialog itself does not scroll');
  const list = confirm.getByRole('list', { name: 'Updates to apply' });
  assert.equal(await list.locator('li').count(), count);
  assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight), 'The list scrolls');
  await list.focus();
  await page.keyboard.press('End');
  await page.waitForFunction(() => document.querySelector('[aria-label="Updates to apply"]').scrollTop > 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll with the long confirmation');
  await page.screenshot({ path: join(evidence, `mods-update-all-long-${theme}-${width}.png`) });
  await confirm.getByRole('button', { name: 'Update all' }).click();
  await confirm.waitFor({ state: 'detached' });

  // Leave the page and come back inside the SPA while the request is still open.
  const navigate = path => page.evaluate(path => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')); }, path);
  await navigate('/servers/one/files');
  await page.getByRole('row').filter({ hasText: 'mod-29.jar' }).waitFor({ state: 'detached' });
  await navigate('/servers/one/mods');
  await page.getByRole('row').filter({ hasText: 'mod-29.jar' }).waitFor();
  assert.ok(await updateAll.isDisabled(), 'Update all stays disabled after returning');
  assert.ok(await page.getByRole('button', { name: /^Update Mod 3 with/ }).isDisabled(), 'Row updates stay disabled after returning');
  await updateAll.click({ force: true });
  assert.equal(await page.getByRole('alertdialog').count(), 0, 'No second confirmation opens');
  const readsBefore = inventoryReads;
  release();

  await page.getByText(`${count - failing.size} of ${count} mods updated`).waitFor({ timeout: 60_000 });
  const problems = page.getByRole('list', { name: 'mods not updated' });
  await problems.waitFor();
  assert.deepEqual(await problems.locator('[data-update-problem]').evaluateAll(items => items.map(item => item.dataset.updateProblem)), [...failing]);
  assert.equal(batches, 1, 'One request admits the whole snapshot');
  assert.ok(jobReads <= (count - failing.size) + 3, `Job reads stay near one per job (${jobReads})`);
  assert.ok(inventoryReads - readsBefore <= 6, `Inventory is not re-read per finished job (${inventoryReads - readsBefore})`);
  const problemsBox = await problems.boundingBox();
  assert.ok(problemsBox && problemsBox.height <= 192 + 1, `Problem list is bounded (${problemsBox?.height})`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll with the report');
  await problems.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, `mods-update-all-report-${theme}-${width}.png`) });
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await problems.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  await page.close();
}

/**
 * Update all with replacements: an update that would replace another installed file is listed
 * under its own update before anything is queued, and only that update carries the confirmation.
 * A job that finds an unconfirmed replacement while it runs is offered again, and confirming
 * retries just that update; the report merges into the original batch.
 */
async function checkBulkReplacement(theme, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  const batchRequests = [];
  const updated = new Set();
  const previewCalls = new Map();
  const replacement = (installed, incoming, reason) => ({
    installed: { fileName: installed, name: 'Shared Library', version: '1.0.0' }, installedSha512: `sha-${installed}`,
    incoming: { fileName: incoming, name: 'Shared Library', version: '2.0.0' }, incomingSha512: `sha-${incoming}`, reason,
  });
  let failedOnce = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(theme => localStorage.setItem('theme', theme), theme);
  await page.route('**/api/v1/**', async route => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/api/v1', '');
    const name = index => `mod-${String(index).padStart(2, '0')}.jar`;
    let body = [];
    if (p === '/auth/status') body = { authenticated: true, setupRequired: false };
    else if (p === '/auth/antiforgery') body = { token: 'test-token' };
    else if (p === '/servers') body = [server];
    else if (p === '/servers/one') body = server;
    else if (p === '/servers/one/extension-updates') body = { folder: 'mods', available: 3 - updated.size, unseen: 0, pending: 0, checkedAt: '2026-11-29T08:00:00Z' };
    else if (p === '/servers/one/mods') body = Array.from({ length: 3 }, (_, index) => updated.has(name(index))
      ? mod(name(index), `Mod ${index}`, '2.0.0', identified(`mod${index}-2`, '2.0.0', null))
      : mod(name(index), `Mod ${index}`, '1.0.0', identified(`mod${index}-1`, '1.0.0', { versionId: `mod${index}-2`, versionNumber: '2.0.0', versionName: null, publishedAt: null, seen: true })));
    else if (p === '/servers/one/mods/updates/preview') {
      const { fileName } = req.postDataJSON();
      const calls = (previewCalls.get(fileName) ?? 0) + 1;
      previewCalls.set(fileName, calls);
      // mod-01 conflicts up front; mod-02 only after its first job found the conflict.
      body = { replacements: fileName === 'mod-01.jar' ? [replacement('lib-1.0.jar', 'lib-2.0.jar', 'dependency-version')]
        : fileName === 'mod-02.jar' && calls > 1 ? [replacement('lib-legacy.jar', 'lib-2.0.jar', 'same-plugin-id')] : [] };
    }
    else if (p === '/servers/one/mods/updates/batch') {
      const request = req.postDataJSON();
      batchRequests.push(request);
      body = { results: request.updates.map(({ fileName, versionId }) => ({ fileName, versionId, job: { id: `job-${fileName}`, type: 'InstallMod', state: 'Queued', progress: 0, serverId: 'one' }, error: null })) };
    }
    else if (p.startsWith('/jobs/job-')) {
      const fileName = p.slice('/jobs/job-'.length);
      if (fileName === 'mod-02.jar' && !failedOnce) {
        failedOnce = true;
        body = { id: `job-${fileName}`, type: 'InstallMod', state: 'Failed', progress: 100, serverId: 'one', error: 'Shared Library 1.0.0 (lib-legacy.jar) is already installed and would be replaced by Shared Library 2.0.0 (lib-2.0.jar). Confirm the replacement to continue.' };
      } else {
        updated.add(fileName);
        body = { id: `job-${fileName}`, type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one' };
      }
    }
    await route.fulfill({ json: body });
  });
  await page.goto(base + '/servers/one/mods');
  await page.getByRole('row').filter({ hasText: 'mod-02.jar' }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Update all' && !button.hasAttribute('aria-disabled')));
  await page.getByRole('button', { name: /Update all$/ }).click();
  await page.getByRole('alertdialog', { name: 'Update 3 mods?' }).getByRole('button', { name: 'Update all' }).click();

  // Before anything is queued: the conflicting update, with the file it replaces under it.
  let prompt = page.getByRole('alertdialog', { name: 'Replace an installed file?' });
  await prompt.waitFor();
  assert.equal(batchRequests.length, 0, 'Nothing is queued before the replacement is confirmed');
  assert.deepEqual(await prompt.locator('[data-replace-target]').evaluateAll(items => items.map(item => item.dataset.replaceTarget)), ['mod-01.jar']);
  await prompt.getByText('lib-1.0.jar').waitFor();
  const skip = prompt.getByRole('button', { name: 'Update 2 without conflicts' });
  await skip.waitFor();
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
  {
    // The longest footer label stays inside the dialog and wraps rather than clipping on a phone.
    const [skipBox, promptBox] = [await skip.boundingBox(), await prompt.boundingBox()];
    assert.ok(skipBox.x >= promptBox.x - 1 && skipBox.x + skipBox.width <= promptBox.x + promptBox.width + 1, 'The secondary action fits the dialog');
    assert.ok(await skip.evaluate(button => button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1), 'The secondary action label is not clipped');
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll with the replace prompt');
  await page.screenshot({ path: join(evidence, `mods-update-all-replace-${theme}-${width}.png`) });
  await prompt.getByRole('button', { name: 'Replace and update all' }).click();
  await prompt.waitFor({ state: 'detached' });

  prompt = page.getByRole('alertdialog', { name: 'Replace an installed file?' });
  await prompt.getByRole('button', { name: 'Replace and retry' }).waitFor({ timeout: 30_000 });
  // One batch, in the displayed order; only mod-01 carries its confirmation.
  assert.deepEqual(batchRequests[0], { updates: [
    { fileName: 'mod-00.jar', versionId: 'mod0-2', installedVersionId: 'mod0-1' },
    { fileName: 'mod-01.jar', versionId: 'mod1-2', installedVersionId: 'mod1-1', replace: [{ fileName: 'lib-1.0.jar', sha512: 'sha-lib-1.0.jar', incomingSha512: 'sha-lib-2.0.jar' }] },
    { fileName: 'mod-02.jar', versionId: 'mod2-2', installedVersionId: 'mod2-1' },
  ] });
  // The job that found a conflict while it ran is offered again, alone.
  assert.deepEqual(await prompt.locator('[data-replace-target]').evaluateAll(items => items.map(item => item.dataset.replaceTarget)), ['mod-02.jar']);
  await prompt.getByText('lib-legacy.jar').waitFor();
  await page.screenshot({ path: join(evidence, `mods-update-all-retry-${theme}-${width}.png`) });
  await prompt.getByRole('button', { name: 'Replace and retry' }).click();
  await page.getByText('3 mods updated').waitFor({ timeout: 30_000 });
  assert.deepEqual(batchRequests[1], { updates: [
    { fileName: 'mod-02.jar', versionId: 'mod2-2', installedVersionId: 'mod2-1', replace: [{ fileName: 'lib-legacy.jar', sha512: 'sha-lib-legacy.jar', incomingSha512: 'sha-lib-2.0.jar' }] },
  ] }, 'The retry sends only the update that needed the replacement');
  assert.equal(batchRequests.length, 2);
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  for (const [theme, width, height] of [['light', 1440, 900], ['dark', 1440, 900], ['dark', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    const calls = [];
    let seen = false;
    let applied = false;
    let lithiumApplied = false;
    const updateRequests = [];
    const previewRequests = [];
    const batchRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme);
    await page.route('https://cdn.modrinth.com/**', route => route.fulfill({ contentType: 'image/svg+xml', body: rectSvg(160, 64, '#2f9e44') }));
    await page.route('**/api/v1/**', async route => {
      const req = route.request();
      const p = new URL(req.url()).pathname.replace('/api/v1', '');
      if (p === '/servers/one/mods/icon') return route.fulfill({ contentType: 'image/svg+xml', body: rectSvg(48, 120, '#1971c2') });
      calls.push(`${req.method()} ${p}`);
      const summary = () => ({ folder: 'mods', available: (applied ? 0 : 1) + (lithiumApplied ? 0 : 1), unseen: seen ? 0 : 2, pending: 0, checkedAt: '2026-11-29T08:00:00Z' });
      let body = [];
      if (p === '/auth/status') body = { authenticated: true, setupRequired: false };
      else if (p === '/auth/antiforgery') body = { token: 'test-token' };
      else if (p === '/servers') body = [server];
      else if (p === '/servers/one') body = server;
      else if (p === '/servers/one/extension-updates') body = summary();
      else if (p === '/servers/one/extension-updates/seen') { seen = true; body = summary(); }
      else if (p === '/servers/one/mods/updates/preview') { previewRequests.push(req.postDataJSON()); body = { replacements: [] }; }
      else if (p === '/servers/one/mods/updates') {
        const request = req.postDataJSON();
        updateRequests.push(request);
        if (request.fileName === 'lithium-0.14.jar') lithiumApplied = true; else applied = true;
        body = { id: 'job', type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one', message: 'Mod updated' };
      }
      else if (p === '/servers/one/mods/updates/batch') {
        const request = req.postDataJSON();
        batchRequests.push(request);
        if (request.updates.some(update => update.fileName === 'lithium-0.14.jar')) lithiumApplied = true;
        body = { results: request.updates.map(({ fileName, versionId }) => ({ fileName, versionId, job: { id: 'job', type: 'InstallMod', state: 'Queued', progress: 0, serverId: 'one' }, error: null })) };
      }
      else if (p === '/jobs/job') body = { id: 'job', type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one' };
      else if (p === '/servers/one/mods') body = [
        mod('fabric-api-0.116.jar', 'Fabric API', '0.116.0+1.21.1', identified('fabricapi-116', '0.116.0+1.21.1', null, 'https://cdn.modrinth.com/data/P7dR8mSH/icon.png')),
        mod('local-tweaks.jar', 'Local Tweaks', '1.0.0', { status: 'Unlisted', checkedAt: null }, true),
        mod(longJar, 'A mod with a remarkably long display name that would otherwise wrap onto another line', '1.0.0-very-long-version-string+build.1234', null),
        applied
          ? mod('sodium-fabric-0.6.13+mc1.21.1.jar', 'Sodium', '0.6.13+mc1.21.1', identified('sodium-0613', 'mc1.21.1-0.6.13-fabric', null))
          : mod('sodium-fabric-0.5.11+mc1.21.jar', 'Sodium', '0.5.11+mc1.21', identified('sodium-0511', 'mc1.21-0.5.11', { versionId: 'sodium-0613', versionNumber: 'mc1.21.1-0.6.13-fabric', versionName: 'Sodium 0.6.13', publishedAt: '2026-11-20T00:00:00Z', seen: seen })),
        lithiumApplied
          ? mod('lithium-0.15.jar', 'Lithium', '0.15.0', identified('lithium-015', 'mc1.21.1-0.15.0', null))
          : mod('lithium-0.14.jar', 'Lithium', '0.14.3', identified('lithium-0143', 'mc1.21.1-0.14.3', { versionId: 'lithium-015', versionNumber: 'mc1.21.1-0.15.0', versionName: 'Lithium 0.15', publishedAt: '2026-11-22T00:00:00Z', seen: true })),
      ];
      await route.fulfill({ json: body });
    });

    // The indicator is visible from any page of the server, without opening Mods.
    await page.goto(base + '/servers/one/files');
    const navigation = page.locator('a[href="/servers/one/mods"]').first();
    await navigation.waitFor();
    if (width >= 1024) {
      await page.locator('[data-testid=unread-indicator]').waitFor();
      assert.equal(await navigation.getAttribute('aria-description'), '2 new updates');
      await page.screenshot({ path: join(evidence, `sidebar-unread-${theme}-${width}.png`), clip: { x: 0, y: 0, width: 320, height: height } });
    }

    await page.goto(base + '/servers/one/mods');
    const sodium = page.getByRole('row').filter({ hasText: 'Sodium' });
    await sodium.getByRole('button', { name: 'Update Sodium to mc1.21.1-0.6.13-fabric' }).waitFor();
    // Rows with and without an update, long names and the default glyph all share one height.
    await page.waitForFunction(() => [...document.querySelectorAll('[data-slot=extension-icon] img')].every(img => img.complete && img.naturalWidth > 0));
    let heights = await rowHeights(page);
    assertUniform(heights, 'Uniform rows');
    await assertIconsFit(page, 'Inventory');
    await assertFileNamesTruncate(page, 'table.record-table', `Inventory ${width}`);
    assert.equal(await page.locator('tr', { hasText: 'Fabric API' }).locator('[data-slot=extension-icon]').getAttribute('data-source'), 'modrinth');
    assert.equal(await page.locator('tr', { hasText: 'Local Tweaks' }).locator('[data-slot=extension-icon]').getAttribute('data-source'), 'jar');
    assert.equal(await page.locator('tr', { hasText: 'remarkably long' }).locator('[data-slot=extension-icon]').getAttribute('data-source'), 'fallback');
    await page.waitForFunction(() => !document.querySelector('[data-testid=unread-indicator]'));
    assert.ok(calls.includes('POST /servers/one/extension-updates/seen'), 'Opening the list marks updates seen');
    // Nothing scrolls sideways and the update control stays inside its row.
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll');
    const update = sodium.getByRole('button', { name: 'Update Sodium to mc1.21.1-0.6.13-fabric' });
    const box = await update.boundingBox();
    assert.ok(box && box.height >= 24 && box.width >= 24, 'Update target is at least 24px');
    await page.screenshot({ path: join(evidence, `mods-updates-${theme}-${width}.png`), fullPage: true });

    // Update all confirms the exact pairs first; Cancel and Escape write nothing.
    const updateAll = page.getByRole('button', { name: 'Update all', exact: true });
    const updateAllBox = await updateAll.boundingBox();
    await updateAll.click();
    let confirm = page.getByRole('alertdialog', { name: 'Update 2 mods?' });
    await confirm.waitFor();
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const targets = await confirm.locator('[data-update-target]').evaluateAll(items => items.map(item => {
      const copy = item.cloneNode(true);
      copy.querySelectorAll('.sr-only').forEach(node => node.remove());
      return [...copy.children].map(child => child.textContent).join(' ').replace(/\s+/g, ' ').trim();
    }));
    assert.deepEqual(targets, ['Sodium mc1.21-0.5.11 → mc1.21.1-0.6.13-fabric', 'Lithium mc1.21.1-0.14.3 → mc1.21.1-0.15.0'], 'Confirmation lists each update');
    const dialogBox = await confirm.boundingBox();
    assert.ok(dialogBox && dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= width + 0.5 && dialogBox.y >= 0 && dialogBox.y + dialogBox.height <= height + 0.5, `Confirmation fits the viewport ${JSON.stringify(dialogBox)}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll with confirmation open');
    assert.ok(await confirm.evaluate(dialog => dialog.contains(document.activeElement)), 'Focus moves into the confirmation');
    await page.screenshot({ path: join(evidence, `mods-update-all-${theme}-${width}.png`) });
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'detached' });
    await updateAll.click();
    confirm = page.getByRole('alertdialog', { name: 'Update 2 mods?' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await confirm.waitFor({ state: 'detached' });
    assert.equal(updateRequests.length + batchRequests.length, 0, 'Cancel and Escape write nothing');
    assert.deepEqual(await updateAll.boundingBox(), updateAllBox, 'Update all keeps its place');

    await update.focus();
    await page.keyboard.press('Enter');
    await page.getByText('Sodium updated to mc1.21.1-0.6.13-fabric').waitFor();
    assert.deepEqual(updateRequests, [{ fileName: 'sodium-fabric-0.5.11+mc1.21.jar', versionId: 'sodium-0613', installedVersionId: 'sodium-0511' }], 'A single update names the installed version shown');
    await page.getByRole('row').filter({ hasText: '0.6.13+mc1.21.1' }).waitFor();
    assert.equal(await page.getByRole('complementary', { name: 'Selected mod details' }).count(), 0, 'Updating does not select the row');
    await page.screenshot({ path: join(evidence, `mods-updated-${theme}-${width}.png`), fullPage: true });

    // Open details from the keyboard, as a focused row.
    await page.getByRole('row').filter({ hasText: 'Lithium' }).focus();
    await page.keyboard.press('Enter');
    const details = width >= 1024 ? page.getByRole('complementary', { name: 'Selected mod details' }) : page.getByRole('dialog');
    await details.getByText('mc1.21.1-0.14.3 installed · mc1.21.1-0.15.0 available').waitFor();
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    await page.waitForTimeout(300);
    // With details open the list narrows; rows still keep one height, icons stay whole and names truncate.
    heights = await rowHeights(page);
    assertUniform(heights, 'Uniform rows with details open');
    await assertIconsFit(page, 'Inventory with details');
    await assertFileNamesTruncate(page, 'table.record-table', `Inventory with details ${width}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll with details open');
    await page.screenshot({ path: join(evidence, `mods-details-${theme}-${width}.png`) });
    if (width < 1024) await page.keyboard.press('Escape');
    await page.getByRole('row').filter({ hasText: 'Fabric API' }).click();
    const fabricIcon = (width >= 1024 ? page.getByRole('complementary', { name: 'Selected mod details' }) : page.getByRole('dialog')).locator('[data-slot=extension-icon]');
    assert.equal(await fabricIcon.getAttribute('data-source'), 'modrinth');
    const iconBox = await fabricIcon.boundingBox();
    assert.ok(iconBox && Math.round(iconBox.width) === 40 && Math.round(iconBox.height) === 40, 'Details icon is 40px');
    if (width < 1024) await page.keyboard.press('Escape');
    // The long JAR's details: its name truncates on the header line and the icon box keeps its size.
    await page.getByRole('row').filter({ hasText: 'remarkably long' }).click();
    const longDetails = width >= 1024 ? page.getByRole('complementary', { name: 'Selected mod details' }) : page.getByRole('dialog');
    await longDetails.getByText('Source file').waitFor();
    // Measure once the sheet has finished sliding in.
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    await page.waitForTimeout(300);
    await assertFileNamesTruncate(page, width >= 1024 ? 'aside' : '[role=dialog]', `Long details ${width}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll with long details');
    await page.screenshot({ path: join(evidence, `mods-details-long-${theme}-${width}.png`) });
    await page.screenshot({ path: join(evidence, `mods-details-icon-${theme}-${width}.png`) });
    if (width < 1024) await page.keyboard.press('Escape');

    // After the single update, Update all applies the one remaining displayed pair.
    await page.getByRole('button', { name: 'Update all', exact: true }).click();
    confirm = page.getByRole('alertdialog', { name: 'Update 1 mod?' });
    assert.deepEqual(await confirm.locator('[data-update-target]').evaluateAll(items => items.map(item => item.dataset.updateTarget)), ['lithium-0.14.jar']);
    await confirm.getByRole('button', { name: 'Update all' }).click();
    await page.getByText('1 mod updated').waitFor();
    await confirm.waitFor({ state: 'detached' });
    assert.deepEqual(batchRequests, [{ updates: [{ fileName: 'lithium-0.14.jar', versionId: 'lithium-015', installedVersionId: 'lithium-0143' }] }], 'Update all sends exactly the displayed pair in one request');
    await page.getByRole('row').filter({ hasText: 'lithium-0.15.jar' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Update all', exact: true }).getAttribute('aria-disabled'), 'true', 'Nothing left to update');
    assertUniform(await rowHeights(page), 'Uniform rows after Update all');
    await page.screenshot({ path: join(evidence, `mods-updated-all-${theme}-${width}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    await page.close();
    await checkLargeBatch(theme, width, height);
    await checkBulkReplacement(theme, width, height);
  }
  console.log(`Extension update views passed. Screenshots: ${evidence}`);
} finally {
  await browser.close();
}
