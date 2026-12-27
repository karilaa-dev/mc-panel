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

const base = baseUrl()
const evidence = await createEvidenceDir("mcpanel-console-")
const server = serverFixture({ id: "survival", state: "Running", uptimeSeconds: 200 })
const line = (sequence) => ({
  serverId: server.id,
  sequence,
  timestamp: new Date(1760000000000 + sequence * 1000).toISOString(),
  stream: "stdout",
  level: [170, 6501, 8306, 8320].includes(sequence) ? "error" : "info",
  text: "line-" + sequence + "-end",
})
const batch = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => line(i + from))
await withBrowser(async (browser) => {
  const { page, errors } = await openFixturePage(browser, { width: 1280, height: 820 })
  page.setDefaultTimeout(8000)
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true })
  )
  let connection
  let connections = 0
  let end = 6000
  let offline = false
  const calls = []
  const commands = []
  await mockHub(page, (client) => {
    assert.equal(client.summary, false, "The console cannot use the overview stream")
    connection = client
    if (++connections === 1) {
      end = 8305
      // This line arrives while HTTP is reading the window between subscription and the latest saved page.
      client.emit("ConsoleBatch", [line(8306), line(8306), { ...line(8307), serverId: "another" }])
    }
  })
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request()
    const { pathname, searchParams: p } = new URL(request.url())
    const path = pathname.slice(7)
    if (path === "/servers/survival/console") {
      if (request.method() === "POST") {
        commands.push(request.postDataJSON().command)
        return route.fulfill({ status: 204 })
      }
      const after = Number(p.get("after") || 0)
      const before = Number(p.get("before") || end + 1)
      calls.push([after, before])
      if (offline) return route.fulfill({ status: 503, json: { message: "History temporarily unavailable" } })
      const start = p.has("latest") ? Math.max(1, before - 2000) : after + 1
      return route.fulfill({ json: batch(start, Math.min(start + 1999, before - 1, end)) })
    }
    await route.fulfill({
      json: defaultAuthPayload(path) ?? { "/servers": [server], "/servers/survival": server }[path] ?? [],
    })
  })
  const checkLayout = async (width, height) => {
    await page.setViewportSize({ width, height })
    const command = page.getByRole("textbox", { name: "Console command" })
    await command.focus()
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const [input, log, nav] = await Promise.all([
      command.boundingBox(),
      page.getByRole("log").boundingBox(),
      page
        .getByRole("navigation", { name: "Server shortcuts" })
        .boundingBox({ timeout: 250 })
        .catch(() => null),
    ])
    assert.ok(
      input && input.y >= 0 && input.y + input.height <= (nav?.y ?? height) + 1,
      `Command hidden at ${width}×${height} ${JSON.stringify(input)}${JSON.stringify(nav)}`
    )
    assert.ok(log && log.height >= 76, `Too few console lines at ${width}×${height} (${log?.height}px)`)
    await assertFitsViewport(page, "Console overflow at " + width, 1)
    await page.screenshot({ path: join(evidence, `console-${width}x${height}.png`) })
  }
  const log = page.getByRole("log")
  const live = page.getByText("Live", { exact: true })
  const find = page.getByRole("textbox", { name: "Search console" })
  const earlier = page.getByRole("button", { name: "Load older" })
  const filtered = page.getByRole("switch", { name: "Errors only" })
  const copy = async (item) => {
    await page.getByRole("button", { name: "Console actions" }).click()
    await page.getByRole("menuitem", { name: item, exact: true }).click()
    const area = page.getByRole("textbox", { name: "Selected console output" })
    const value = await area.inputValue()
    await page.keyboard.press("Escape")
    await area.waitFor({ state: "hidden" })
    return value
  }
  try {
    await page.goto(base + "/servers/survival/console")
    await live.waitFor()
    await log
      .getByText(/line-8306-end/)
      .first()
      .waitFor({ state: "attached" })
    assert.deepEqual(
      calls.map(([after]) => after),
      [0, 5999, 7998]
    )
    assert.equal(connections, 1)
    await checkLayout(1280, 820)
    assert.match(await copy("Copy visible lines"), /line-8306-end/)
    await earlier.click()
    await page.waitForFunction(() => document.querySelector('[role="log"]').textContent.includes("line-4001-end"))
    await earlier.click()
    await earlier.waitFor({ state: "hidden" })
    assert.deepEqual(
      calls.slice(-2).map(([, before]) => before),
      [4001, 2001]
    )
    await filtered.click()
    await log
      .getByText(/line-170-end/)
      .first()
      .waitFor({ state: "attached" })
    const errorLines = await copy("Copy visible lines")
    assert.deepEqual(errorLines.match(/line-\d+-end/g), ["line-170-end", "line-6501-end", "line-8306-end"])
    await find.fill("line-6501-end")
    await find.press("Enter")
    assert.equal(await copy("Copy selection"), "line-6501-end")
    await find.fill("line-7000-end")
    await find.press("Enter")
    await page.getByText("No match in the displayed output").waitFor()
    await page.getByRole("button", { name: "Clear search" }).click()
    await page.getByText("No match in the displayed output").waitFor({ state: "hidden" })
    offline = true
    end = 8320
    await connection.disconnect()
    await page.getByText("Connected · History incomplete").waitFor()
    offline = false
    await page.getByRole("button", { name: "Retry history" }).click()
    await live.waitFor()
    await log
      .getByText(/line-8320-end/)
      .first()
      .waitFor({ state: "attached" })
    assert.deepEqual(
      calls.slice(-2).map(([after]) => after),
      [8305, 8305]
    )
    const command = page.getByRole("textbox", { name: "Console command" })
    await command.fill("list")
    await command.press("Enter")
    await page.waitForFunction(() => document.querySelector('[aria-label="Console command"]').value === "")
    await command.fill("unfinished")
    await command.press("ArrowUp")
    assert.equal(await command.inputValue(), "list")
    await command.press("ArrowDown")
    assert.equal(await command.inputValue(), "unfinished")
    await command.evaluate((input) =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, isComposing: true }))
    )
    assert.equal(await command.inputValue(), "unfinished")
    assert.deepEqual(commands, ["list"])
    for (const [width, height] of [
      [390, 844],
      [320, 568],
      [390, 400],
    ])
      await checkLayout(width, height)
    assert.deepEqual(errors, [])
    console.log("Console history, live overlap, reconnect, filtered search, fallback copy and keyboard layout passed")
  } finally {
    await page.screenshot({ path: join(evidence, "console-final.png") })
    await page.close()
  }
})
