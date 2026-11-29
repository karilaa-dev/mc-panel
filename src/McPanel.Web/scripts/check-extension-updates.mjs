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

try {
  for (const [theme, width, height] of [['light', 1440, 900], ['dark', 1440, 900], ['dark', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    const calls = [];
    let seen = false;
    let applied = false;
    let lithiumApplied = false;
    const updateRequests = [];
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
      else if (p === '/servers/one/mods/updates') {
        const request = req.postDataJSON();
        updateRequests.push(request);
        if (request.fileName === 'lithium-0.14.jar') lithiumApplied = true; else applied = true;
        body = { id: 'job', type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one', message: 'Mod updated' };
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
    assert.equal(updateRequests.length, 0, 'Cancel and Escape write nothing');
    assert.deepEqual(await updateAll.boundingBox(), updateAllBox, 'Update all keeps its place');

    await update.focus();
    await page.keyboard.press('Enter');
    await page.getByText('Sodium updated to mc1.21.1-0.6.13-fabric').waitFor();
    assert.ok(calls.includes('POST /servers/one/mods/updates'));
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
    assert.deepEqual(updateRequests.slice(1), [{ fileName: 'lithium-0.14.jar', versionId: 'lithium-015' }], 'Update all sends exactly the displayed pair');
    await page.getByRole('row').filter({ hasText: 'lithium-0.15.jar' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Update all', exact: true }).getAttribute('aria-disabled'), 'true', 'Nothing left to update');
    assertUniform(await rowHeights(page), 'Uniform rows after Update all');
    await page.screenshot({ path: join(evidence, `mods-updated-all-${theme}-${width}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Extension update views passed. Screenshots: ${evidence}`);
} finally {
  await browser.close();
}
