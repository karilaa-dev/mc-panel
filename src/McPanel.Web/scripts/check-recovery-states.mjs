import assert from "node:assert/strict"
import { join } from "node:path"
import {
  assertFitsViewport,
  baseUrl,
  createEvidenceDir,
  defaultAuthPayload,
  openFixturePage,
  serverFixture,
  withBrowser,
} from "./browser-harness.mjs"
import { mockHub } from "./signalr-fixture.mjs"
import { data } from "./panel-fixtures.mjs"

const evidence = await createEvidenceDir("mcpanel-recovery-")
const incident = {
  id: "s1",
  serverId: "one",
  code: "SCHEDULE_11111111111111111111111111111111",
  message: "Last scheduled backup failed",
  openedAt: "2026-12-25T10:00:00Z",
}
const one = {
  ...data["/servers/one"],
  uptimeSeconds: 128760,
  cpuPercent: 8,
  memoryUsedMb: 2970,
  resolvedConnectionAddress: "play.example.com",
}
const servers = [
  one,
  serverFixture({ id: "fabric", kind: "Fabric", name: "Creative", port: 25566 }),
  serverFixture({ id: "velocity", name: "Velocity", kind: "Velocity", version: "3.5.1", port: 25567 }),
  serverFixture({ id: "gate", name: "Gate", kind: "Gate", version: "0.71.1", port: 25568 }),
  serverFixture({ id: "forge", name: "Modded survival with friends", kind: "Forge", state: "Crashed", port: 25569 }),
]
const logs = [
  "Starting minecraft server version 1.21.8",
  "Loading server properties",
  "Preparing level world",
  "Done (7.892s)! For help, type help",
  "River joined the game",
  "Avery joined the game",
  "Saving the game",
  "Saved the game",
  "Avery has made the advancement [Stone Age]",
  "Saved player data",
  "Saving chunks for level world",
  "All dimensions are saved",
].map((text, i) => ({
  serverId: "one",
  sequence: i + 1,
  text,
  stream: "stdout",
  level: "info",
  timestamp: new Date(incident.openedAt).toISOString(),
}))
const fixture = {
  ...data,
  "/servers": servers,
  "/servers/one": one,
  "/servers/one/console": logs,
  "/servers/one/files": [
    "world",
    "plugins",
    "logs",
    "server.properties",
    "server.jar",
    "ops.json",
    "whitelist.json",
    "banned-ips.json",
  ].map((name, i) => ({
    name,
    path: name,
    isDirectory: i < 3,
    size: i < 3 ? 0 : 2048,
    modifiedAt: incident.openedAt,
    ...(i === 3 ? { managedBy: "properties" } : {}),
  })),
  "/incidents": [incident],
  "/activity/incidents": { ...data["/activity/incidents"], items: [incident], kinds: [incident.code] },
}
const capture = async (page, name, mainHeight) => {
  await page.evaluate(() => document.fonts.ready)
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
        .map((a) => a.finished.catch(() => {}))
    )
  )
  await assertFitsViewport(page, name, 1)
  const options = { path: join(evidence, "implemented-" + name + ".png") }
  if (mainHeight) {
    const box = await page.getByRole("main").boundingBox()
    assert.ok(box && Math.abs(box.width - 1096) < 2, "Match desktop content width for " + name + " · " + box?.width)
    options.clip = { x: Math.round(box.x), y: Math.round(box.y), width: 1096, height: mainHeight }
  }
  await page.screenshot(options)
}
const visit = async (browser, theme, width, height) => {
  const { page, errors } = await openFixturePage(browser, { theme, width, height })
  page.setDefaultTimeout(9000)
  const failures = new Set()
  await mockHub(page, () => {})
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname.slice(7)
    if (failures.has(path))
      return route.fulfill({
        status: 503,
        json: { code: "TEMPORARILY_UNAVAILABLE", message: "The service is temporarily unavailable." },
      })
    return route.fulfill({ json: fixture[path] ?? defaultAuthPayload(path) ?? [] })
  })
  return { page, errors, failures, main: page.getByRole("main"), go: (path) => page.goto(baseUrl() + path) }
}
await withBrowser(async (browser) => {
  const { page, main, go, errors } = await visit(browser, "dark", 390, 844)
  await go("/servers/one/console")
  await main.getByText("Live", { exact: true }).waitFor()
  const prompt = main.getByRole("textbox", { name: "Console command" })
  await prompt.waitFor()
  await main.locator(".xterm-screen").waitFor()
  await page.waitForFunction(() => document.querySelector('[role="log"]')?.textContent?.includes("All dimensions"))
  await capture(page, "console-collapsed")
  await page.getByRole("button", { name: "Show server summary" }).click()
  await page.getByRole("region", { name: "Server summary" }).waitFor()
  await capture(page, "console-expanded")
  await page.getByRole("button", { name: "Hide server summary" }).click()
  await go("/create")
  await main.getByRole("button", { name: "Vanilla", exact: true }).waitFor()
  await capture(page, "creation-progress")
  await go("/activity")
  const history = main.getByRole("link", { name: "View run history" })
  await history.waitFor()
  assert.equal(
    await history.getAttribute("href"),
    "/servers/one/schedules?schedule=11111111-1111-1111-1111-111111111111"
  )
  assert.ok((await history.boundingBox()).y < 640, "The repair link needs to fit above the fold")
  await capture(page, "activity-schedule")
  const filters = main.getByRole("button", { name: "Filters", exact: true })
  assert.equal(await filters.getAttribute("aria-expanded"), "false")
  await filters.click()
  await main.getByRole("combobox", { name: "Time range" }).click()
  await page.getByRole("option", { name: "Last day", exact: true }).click()
  assert.equal(new URL(page.url()).searchParams.get("hours"), "24")
  const active = main.getByRole("button", { name: "Filters (1)" })
  await active.click()
  assert.equal(await active.getAttribute("aria-expanded"), "false")
  assert.equal(await main.getByRole("combobox", { name: "Time range" }).count(), 0)
  await go("/servers/one/files")
  await main.getByText("server.properties", { exact: true }).first().waitFor()
  await capture(page, "files-first-view")
  await main
    .getByText("world", { exact: true })
    .first()
    .evaluate((el) => el.closest("section").scrollIntoView({ block: "start" }))
  await capture(page, "files-scrolled")
  assert.deepEqual(errors, [])
  await page.close()
})
await withBrowser(async (browser) => {
  const { page, main, go, errors, failures } = await visit(browser, "light", 1366, 768)
  await go("/")
  await main.getByRole("link", { name: "Survival", exact: true }).waitFor()
  await capture(page, "dashboard")
  for (const [name, path, endpoint, heading, empty, height] of [
    ["java", "/java", "/java", "Java runtimes unavailable", "No Java installation found", 712],
    [
      "runtime",
      "/servers/one/runtime",
      "/servers/one/runtime",
      "Runtime settings unavailable",
      "Save runtime settings",
      532,
    ],
    ["players", "/servers/one/players", "/servers/one/players", "Could not load player lists", "No known players", 447],
  ]) {
    failures.add(endpoint)
    await go(path)
    await main.getByText(heading, { exact: true }).waitFor()
    await main.getByText("The service is temporarily unavailable.", { exact: true }).waitFor()
    assert.equal(await main.getByText(empty, { exact: true }).count(), 0)
    await capture(page, "unavailable-" + name, height)
    failures.clear()
    await main.getByRole("button", { name: "Retry", exact: true }).first().click()
    await main.getByText(heading, { exact: true }).waitFor({ state: "hidden" })
  }
  one.state = "Crashed"
  one.playerCount = 0
  one.memoryUsedMb = 0
  await go("/servers/one/backups")
  await main.getByRole("button", { name: "Keep stopped" }).waitFor()
  assert.ok(await main.getByRole("button", { name: "Restore world.zip" }).isDisabled())
  await capture(page, "crashed-backups", 586)
  assert.deepEqual(errors, [])
  await page.close()
  console.log(
    "Service failures, scoped retry, stopped recovery and schedule repair links passed at desktop and phone widths"
  )
})
