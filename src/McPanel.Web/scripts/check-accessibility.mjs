import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import axe from "axe-core"
import { data, issue } from "./panel-fixtures.mjs"
import {
  assertFitsViewport,
  baseUrl,
  createEvidenceDir,
  defaultAuthPayload,
  openFixturePage,
  withBrowser,
} from "./browser-harness.mjs"
import { mockHub } from "./signalr-fixture.mjs"

const evidence = await createEvidenceDir("mcpanel-accessibility-")
const results = []
await withBrowser(async (browser) => {
  for (const [theme, width, height] of [
    ["light", 390, 844],
    ["dark", 1280, 880],
  ]) {
    const { page, errors } = await openFixturePage(browser, { width, height, theme })
    page.setDefaultTimeout(8000)
    let setup = false
    await mockHub(page, () => {})
    await page.route("**/api/v1/**", (route) => {
      const path = new URL(route.request().url()).pathname.slice(7)
      const payload =
        setup && path === "/auth/status"
          ? { setupRequired: true, authenticated: false }
          : (data[path] ?? defaultAuthPayload(path) ?? [])
      return route.fulfill({ json: payload })
    })
    const main = page.getByRole("main")
    const visit = async (route, name, wait, beforeScan) => {
      if (route !== null) await page.goto(baseUrl() + route)
      try {
        if (beforeScan) await beforeScan()
        await wait.waitFor()
      } catch (error) {
        errors.push(name + " did not load · " + error.message.split("\n")[0])
        await page.screenshot({ path: join(evidence, `a11y-${name}-${theme}.png`) })
        return
      }
      await page.addScriptTag({ content: axe.source })
      await page.evaluate(() => document.fonts.ready)
      if (name === "fleet") {
        await main.getByText("Host activity", { exact: true }).scrollIntoViewIfNeeded()
        await main.getByRole("slider", { name: "Host reading" }).waitFor()
        await main.evaluate((el) => (el.scrollTop = 0))
        await page.evaluate(() => window.scrollTo(0, 0))
        if (width > 600) await main.getByRole("link", { name: "Survival", exact: true }).hover()
      }
      if (name === "properties") {
        await main.getByRole("spinbutton", { name: "Max players" }).fill("24")
        await main.getByText("Unsaved changes", { exact: true }).first().waitFor()
      }
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
            .map((a) => a.finished.catch(() => {}))
        )
      )
      const scan = await page.evaluate(async () => {
        const result = await window.axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
          resultTypes: ["violations"],
        })
        return result.violations.map((rule) => ({
          id: rule.id,
          help: rule.help,
          impact: rule.impact,
          nodes: rule.nodes.map((node) => ({
            target: node.target.join(" "),
            description: node.failureSummary,
            html: node.html.slice(0, 190),
          })),
        }))
      })
      results.push({ name, theme, width, scan })
      try {
        await assertFitsViewport(page, name + " page overflow", 1)
      } catch (error) {
        errors.push(error.message)
      }
      const overflow = await page
        .locator("main")
        .first()
        .evaluate((el) => el.scrollWidth - el.clientWidth)
      if (overflow > 1) errors.push(name + " overflows main by " + overflow + " px")
      await page.screenshot({ path: join(evidence, `a11y-${name}-${theme}.png`), fullPage: width > 800 })
      if (scan.length) console.log(theme, name, scan.map((r) => r.id + " ×" + r.nodes.length).join(", "))
    }
    await visit("/", "fleet", main.getByRole("link", { name: "Survival", exact: true }))
    await visit("/servers/one", "overview", main.getByRole("heading", { name: "Survival", exact: true }))
    await visit("/servers/one/properties", "properties", main.getByRole("spinbutton", { name: "Max players" }))
    await visit("/servers/one/players", "players", main.getByRole("button", { name: "Manage River" }))
    await visit("/servers/one/files", "files", main.getByRole("button", { name: "notes.txt", exact: true }))
    await visit("/servers/one/runtime", "runtime", main.getByRole("button", { name: "Save runtime settings" }))
    await visit("/servers/one/icon", "icon", main.getByRole("heading", { name: "Server icon", exact: true }))
    await visit("/servers/one/backups", "backups", main.getByRole("button", { name: "Restore world.zip" }))
    await visit("/servers/one/schedules", "schedules", main.getByRole("button", { name: "Manage Main backup" }))
    await visit(null, "schedule-form", page.getByRole("dialog", { name: "New schedule" }), async () =>
      main.getByRole("button", { name: "New schedule" }).click()
    )
    await visit("/servers/one/console", "console", main.getByRole("textbox", { name: "Console command" }))
    await visit("/servers/gate/gate", "gate", main.getByRole("button", { name: "Save settings" }))
    await visit("/servers/gate/backends", "backends", main.getByRole("button", { name: "Save backends" }))
    await visit("/servers/other/velocity", "velocity", main.getByRole("button", { name: "Save configuration" }))
    await visit("/servers/one/plugins", "plugins", main.getByText("Utility extension", { exact: true }).first())
    await visit("/servers/fabric/mods", "mods", main.getByText("Utility extension", { exact: true }).first())
    await visit("/panel-settings", "settings", main.getByRole("button", { name: "Save system settings" }))
    await visit("/panel-settings?tab=account", "account", main.getByLabel("Current password", { exact: true }))
    await visit("/panel-settings?tab=backups", "exports", main.getByRole("heading", { name: "Saved exports" }))
    await visit("/panel-settings?tab=appearance", "appearance", main.getByRole("switch", { name: "Enable D shortcut" }))
    await visit("/activity", "activity", main.getByText(issue.message, { exact: true }))
    await visit("/java", "java", main.getByText(/fixture\/java/).first())
    await visit("/create", "create", main.getByRole("button", { name: "Vanilla", exact: true }))
    setup = true
    await visit("/", "setup", main.getByRole("button", { name: "Create administrator" }))
    if (errors.length) {
      console.log(theme, errors)
      results.push({ name: "page errors", theme, width, scan: errors })
    }
    await page.close()
  }
})
await writeFile(join(evidence, "accessibility.json"), JSON.stringify(results, null, 2))
const failed = results.filter((r) => r.scan.length)
assert.equal(
  failed.length,
  0,
  `Inspect ${failed.length} accessibility results in ${join(evidence, "accessibility.json")}`
)
console.log(
  results.length + " WCAG checks passed across shared navigation, forms, tables, incident and dashboard states"
)
