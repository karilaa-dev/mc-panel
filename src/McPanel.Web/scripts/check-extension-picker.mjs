// Run against a local Vite server or installed panel. All API traffic uses fixtures.
// MCPANEL_WEB_URL=http://127.0.0.1:5173 node scripts/check-extension-picker.mjs
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const base = process.env.MCPANEL_WEB_URL || 'http://127.0.0.1:5173';
const evidence = process.env.MCPANEL_EVIDENCE_DIR || await mkdtemp(join(tmpdir(), 'mcpanel-extension-picker-'));
const browser = await chromium.launch({ executablePath: process.env.MCPANEL_CHROMIUM_PATH || undefined });
const servers = {
  fabric: { id: 'fabric', name: 'Fabric survival', iconRevision: null, kind: 'Fabric', version: '26.3', state: 'Stopped', port: 25565, memoryMb: 4096, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: false },
  proxy: { id: 'proxy', name: 'Proxy', iconRevision: null, kind: 'Velocity', version: '3.4.0', state: 'Stopped', port: 25577, memoryMb: 1024, playerCount: 0, maxPlayers: 0, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: false },
};
const catalog = { vanilla: ['26.3'], paper: ['26.3'], fabric: ['26.3'], forge: [], neoForge: [], paperBuilds: {}, fabricLoaders: [], fabricInstallers: [], forgeBuilds: {}, neoForgeBuilds: {}, fetchedAt: '2026-11-29T00:00:00Z' };
const project = (id, title, author, type, categories) => ({ id, slug: id, title, description: `${title} fixture.`, projectType: type, author, iconUrl: `https://cdn.modrinth.com/data/${id}/icon.png`, downloads: 79_400_000, versions: ['26.3'], categories, featuredGalleryUrl: null, followers: 3500, modifiedAt: '2026-11-27T00:00:00Z' });
const version = (projectId, id, versionNumber, versionType, publishedAt, installedVersions) => ({ id, projectId, name: versionNumber, versionNumber, versionType, publishedAt, gameVersions: ['26.3'], loaders: ['fabric', 'velocity'], fileName: `${id}.jar`, fileSize: 1000, fileSha512: `sha-${id}`, dependencies: [], installedVersions });
// Geckolib 5.5.7 is installed. The list offers a newer and an older build; the installed one is
// filtered out of it but still carries its release date.
const gecko = [{ versionId: 'gecko-557', versionNumber: '5.5.7', fileName: 'geckolib-fabric-5.5.7.jar', publishedAt: '2026-10-01T00:00:00Z', sha512: 'sha-installed-gecko' }];
const voice = [{ versionId: 'velocity-2.6.26', versionNumber: 'velocity-2.6.26', fileName: 'voicechat-velocity-2.6.26.jar', publishedAt: '2026-11-20T00:00:00Z', sha512: 'sha-installed-voice' }];
const versions = {
  // 5.5.7-hotfix shares the installed build's release date, so it has no direction: a plain replacement.
  geckolib: [version('geckolib', 'gecko-560', '5.6.0', 'release', '2026-11-01T00:00:00Z', gecko), version('geckolib', 'gecko-557h', '5.5.7-hotfix', 'release', '2026-10-01T00:00:00Z', gecko), version('geckolib', 'gecko-550', '5.5.0', 'release', '2026-08-01T00:00:00Z', gecko)],
  voicechat: [version('voicechat', 'velocity-2.6.26', 'velocity-2.6.26', 'alpha', '2026-11-20T00:00:00Z', voice), version('voicechat', 'velocity-2.6.25', 'velocity-2.6.25', 'alpha', '2026-11-01T00:00:00Z', voice)],
};
// Rectangular icons with marked corners: a wide one for the mod and a tall one for the plugin, so a
// cover crop would cut the marks off. Contain-fit must show each whole.
const rectSvg = (width, height) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#0b7285"/><rect width="12" height="12" fill="#fff"/><rect x="${width - 12}" y="${height - 12}" width="12" height="12" fill="#ffd43b"/></svg>`;
const icons = { geckolib: rectSvg(160, 64), voicechat: rectSvg(48, 120) };

async function open(page, serverId, kind, title) {
  await page.goto(`${base}/servers/${serverId}/${kind === 'plugin' ? 'plugins' : 'mods'}`);
  await page.getByRole('tab', { name: 'Browse Modrinth' }).click();
  await page.getByRole('button', { name: `Choose ${title}` }).click();
  const dialog = page.getByRole('dialog', { name: title });
  await dialog.waitFor();
  return dialog;
}

/**
 * The dialog icon fills its 40px slot exactly, and the rectangular image inside it is contain-fit:
 * its whole drawn content lies inside the visible box.
 */
async function assertIconFits(dialog) {
  // Measure once the open transition has finished scaling the dialog.
  await dialog.evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
  const slot = await dialog.locator('[data-slot=dialog-icon]').boundingBox();
  const avatar = await dialog.locator('[data-slot=dialog-icon] [data-slot=avatar]').boundingBox();
  const image = dialog.locator('[data-slot=dialog-icon] img');
  await image.waitFor();
  const img = await image.boundingBox();
  for (const box of [avatar, img]) {
    assert.ok(box, 'Icon is rendered');
    assert.deepEqual([Math.round(box.width), Math.round(box.height)], [40, 40], 'Icon is drawn at 40px');
    assert.deepEqual([Math.round(box.x), Math.round(box.y)], [Math.round(slot.x), Math.round(slot.y)], 'Icon sits inside its slot');
  }
  await image.evaluate(img => img.decode());
  const fit = await image.evaluate(img => {
    const box = img.getBoundingClientRect();
    const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    return { objectFit: getComputedStyle(img).objectFit, natural: [img.naturalWidth, img.naturalHeight], drawn: [img.naturalWidth * scale, img.naturalHeight * scale], box: [box.width, box.height] };
  });
  assert.equal(fit.objectFit, 'contain', 'Icon is contain-fit');
  assert.notEqual(fit.natural[0], fit.natural[1], 'The fixture icon is rectangular');
  assert.ok(fit.drawn[0] <= fit.box[0] + 0.5 && fit.drawn[1] <= fit.box[1] + 0.5, `Whole icon is drawn inside its box: ${JSON.stringify(fit)}`);
  assert.ok(Math.max(...fit.drawn) >= 39.5, 'The long side fills the box');
}

try {
  for (const [theme, width, height] of [['dark', 1440, 900], ['light', 1440, 900], ['dark', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    const installs = [];
    const previews = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(theme => localStorage.setItem('theme', theme), theme);
    await page.route('https://cdn.modrinth.com/**', route => route.fulfill({ contentType: 'image/svg+xml', body: icons[new URL(route.request().url()).pathname.split('/')[2]] ?? rectSvg(64, 64) }));
    await page.route('**/api/v1/**', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const p = url.pathname.replace('/api/v1', '');
      let body = [];
      if (p === '/auth/status') body = { authenticated: true, setupRequired: false };
      else if (p === '/auth/antiforgery') body = { token: 'test-token' };
      else if (p === '/servers') body = Object.values(servers);
      else if (p === '/servers/fabric') body = servers.fabric;
      else if (p === '/servers/proxy') body = servers.proxy;
      else if (p.endsWith('/extension-updates')) body = { folder: p.includes('proxy') ? 'plugins' : 'mods', available: 0, unseen: 0, pending: 0, checkedAt: null };
      else if (p === '/catalog') body = catalog;
      else if (p.startsWith('/modrinth/projects/') || p.startsWith('/modrinth/project/')) {
        const id = p.split('/')[3];
        body = versions[id] ?? [];
      } else if (p.endsWith('/modrinth/preview') && req.method() === 'POST') {
        previews.push(JSON.parse(req.postData()));
        body = { replacements: [] };
      } else if (p.endsWith('/modrinth') && req.method() === 'POST') {
        installs.push(JSON.parse(req.postData()));
        body = { id: 'job', type: 'InstallPlugin', state: 'Completed', progress: 100, serverId: 'proxy', message: 'Completed' };
      } else if (p === '/jobs/job') body = { id: 'job', type: 'InstallPlugin', state: 'Completed', progress: 100, serverId: 'proxy' };
      await route.fulfill({ json: body });
    });
    // Search results depend on the server's kind.
    await page.route('**/api/v1/modrinth/search**', route => {
      const plugin = new URL(route.request().url()).searchParams.get('serverId') === 'proxy';
      route.fulfill({ json: { projects: [plugin ? project('voicechat', 'Simple Voice Chat', 'henkelmax', 'plugin', ['velocity']) : project('geckolib', 'Geckolib', 'Gecko', 'mod', ['fabric', 'library'])], offset: 0, limit: 20, total: 1 } });
    });

    // The exact installed plugin version is a reinstall, and it asks the server for one.
    let dialog = await open(page, 'proxy', 'plugin', 'Simple Voice Chat');
    const reinstall = dialog.getByRole('button', { name: 'Reinstall plugin' });
    await reinstall.waitFor();
    await dialog.getByText('Reinstalling downloads it again').waitFor();
    await assertIconFits(dialog);
    await page.screenshot({ path: join(evidence, `picker-reinstall-${theme}-${width}.png`) });
    await reinstall.click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('Plugin reinstalled').waitFor();
    // The install names the copy the dialog showed, with its content and the content replacing it.
    assert.deepEqual(installs.at(-1), { projectId: 'voicechat', versionId: 'velocity-2.6.26', selectedDependencyProjectIds: [], reinstall: true,
      projectCopies: [{ fileName: 'voicechat-velocity-2.6.26.jar', sha512: 'sha-installed-voice', incomingSha512: 'sha-velocity-2.6.26' }] });
    // The install first asks what it would replace beyond the project's own copies; nothing here.
    assert.deepEqual(previews.at(-1), { projectId: 'voicechat', versionId: 'velocity-2.6.26', selectedDependencyProjectIds: [], reinstall: true });

    // A newer mod build is an update; an older one, compared with the filtered installed date, a downgrade.
    dialog = await open(page, 'fabric', 'mod', 'Geckolib');
    await dialog.getByRole('button', { name: 'Update mod' }).waitFor();
    await assertIconFits(dialog);
    await page.screenshot({ path: join(evidence, `picker-update-${theme}-${width}.png`) });
    await dialog.getByRole('combobox', { name: 'Mod version' }).click();
    await page.getByRole('option', { name: /^5\.5\.0/ }).click();
    await dialog.getByRole('button', { name: 'Downgrade mod' }).waitFor();
    await dialog.getByText('This version is older').waitFor();
    await page.screenshot({ path: join(evidence, `picker-downgrade-${theme}-${width}.png`) });
    // The same release date as the installed copy: no direction, so a neutral replacement.
    await dialog.getByRole('combobox', { name: 'Mod version' }).click();
    await page.getByRole('option', { name: /^5\.5\.7-hotfix/ }).click();
    const replace = dialog.getByRole('button', { name: 'Replace mod' });
    await replace.waitFor();
    await dialog.getByText('Replacing swaps it for this version in place').waitFor();
    // The dialog's prompt text is not clipped by the dialog or its body.
    const clipped = await dialog.evaluate(element => [...element.querySelectorAll('[role=status], [data-slot=dialog-header] *')]
      .filter(node => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== 'visible').map(node => node.textContent));
    assert.deepEqual(clipped, [], 'No prompt text is clipped');
    await replace.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(installs.at(-1), { projectId: 'geckolib', versionId: 'gecko-557h', selectedDependencyProjectIds: [], reinstall: false,
      projectCopies: [{ fileName: 'geckolib-fabric-5.5.7.jar', sha512: 'sha-installed-gecko', incomingSha512: 'sha-gecko-557h' }] });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal page scroll');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Extension picker views passed. Screenshots: ${evidence}`);
} finally {
  await browser.close();
}
