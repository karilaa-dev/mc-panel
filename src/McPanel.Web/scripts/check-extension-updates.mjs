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
const identified = (versionId, versionNumber, update) => ({ status: 'Identified', projectId: versionId.split('-')[0], versionId, versionNumber, checkedAt: '2026-11-29T08:00:00Z', update });
const mod = (fileName, name, version, modrinth) => ({ fileName, size: 1_400_000, metadataFormat: 'fabric.mod.json', status: 'Parsed', message: null, license: 'MIT', mods: [{ id: name.toLowerCase().replace(/\W/g, ''), name, version, description: `${name} for Fabric.`, authors: ['Author'] }], modrinth });

try {
  for (const [theme, width, height] of [['light', 1440, 900], ['dark', 1440, 900], ['dark', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    const calls = [];
    let seen = false;
    let applied = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme);
    await page.route('**/api/v1/**', async route => {
      const req = route.request();
      const p = new URL(req.url()).pathname.replace('/api/v1', '');
      calls.push(`${req.method()} ${p}`);
      const summary = () => ({ folder: 'mods', available: applied ? 1 : 2, unseen: seen ? 0 : 2, pending: 0, checkedAt: '2026-11-29T08:00:00Z' });
      let body = [];
      if (p === '/auth/status') body = { authenticated: true, setupRequired: false };
      else if (p === '/auth/antiforgery') body = { token: 'test-token' };
      else if (p === '/servers') body = [server];
      else if (p === '/servers/one') body = server;
      else if (p === '/servers/one/extension-updates') body = summary();
      else if (p === '/servers/one/extension-updates/seen') { seen = true; body = summary(); }
      else if (p === '/servers/one/mods/updates') { applied = true; body = { id: 'job', type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one', message: 'Mod updated to mc1.21.1-0.6.13-fabric' }; }
      else if (p === '/jobs/job') body = { id: 'job', type: 'InstallMod', state: 'Completed', progress: 100, serverId: 'one' };
      else if (p === '/servers/one/mods') body = [
        mod('fabric-api-0.116.jar', 'Fabric API', '0.116.0+1.21.1', identified('fabricapi-116', '0.116.0+1.21.1', null)),
        mod('local-tweaks.jar', 'Local Tweaks', '1.0.0', { status: 'Unlisted', checkedAt: null }),
        applied
          ? mod('sodium-fabric-0.6.13+mc1.21.1.jar', 'Sodium', '0.6.13+mc1.21.1', identified('sodium-0613', 'mc1.21.1-0.6.13-fabric', null))
          : mod('sodium-fabric-0.5.11+mc1.21.jar', 'Sodium', '0.5.11+mc1.21', identified('sodium-0511', 'mc1.21-0.5.11', { versionId: 'sodium-0613', versionNumber: 'mc1.21.1-0.6.13-fabric', versionName: 'Sodium 0.6.13', publishedAt: '2026-11-20T00:00:00Z', seen: seen })),
        mod('lithium-0.14.jar', 'Lithium', '0.14.3', identified('lithium-0143', 'mc1.21.1-0.14.3', { versionId: 'lithium-015', versionNumber: 'mc1.21.1-0.15.0', versionName: 'Lithium 0.15', publishedAt: '2026-11-22T00:00:00Z', seen: true })),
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
    await sodium.getByText('mc1.21.1-0.6.13-fabric available').waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-testid=unread-indicator]'));
    assert.ok(calls.includes('POST /servers/one/extension-updates/seen'), 'Opening the list marks updates seen');
    // Nothing scrolls sideways and the update control stays inside its row.
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll');
    const update = sodium.getByRole('button', { name: 'Update Sodium to mc1.21.1-0.6.13-fabric' });
    const box = await update.boundingBox();
    assert.ok(box && box.height >= 24 && box.width >= 24, 'Update target is at least 24px');
    await page.screenshot({ path: join(evidence, `mods-updates-${theme}-${width}.png`), fullPage: true });

    await update.focus();
    await page.keyboard.press('Enter');
    await page.getByText('Sodium updated to mc1.21.1-0.6.13-fabric').waitFor();
    assert.ok(calls.includes('POST /servers/one/mods/updates'));
    await page.getByRole('row').filter({ hasText: '0.6.13+mc1.21.1' }).waitFor();
    assert.equal(await page.getByRole('complementary', { name: 'Selected mod details' }).count(), 0, 'Updating does not select the row');
    await page.screenshot({ path: join(evidence, `mods-updated-${theme}-${width}.png`), fullPage: true });

    await page.getByRole('row').filter({ hasText: 'Lithium' }).click();
    const details = width >= 1024 ? page.getByRole('complementary', { name: 'Selected mod details' }) : page.getByRole('dialog');
    await details.getByText('mc1.21.1-0.14.3 installed · mc1.21.1-0.15.0 available').waitFor();
    await page.screenshot({ path: join(evidence, `mods-details-${theme}-${width}.png`) });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Extension update views passed. Screenshots: ${evidence}`);
} finally {
  await browser.close();
}
