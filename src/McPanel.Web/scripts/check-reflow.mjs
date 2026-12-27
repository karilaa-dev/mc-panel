import assert from "node:assert/strict"
import { join } from "node:path"
import { data } from "./panel-fixtures.mjs"
import {
  assertFitsViewport,
  baseUrl,
  createEvidenceDir,
  defaultAuthPayload,
  openFixturePage,
  withBrowser,
} from "./browser-harness.mjs"
import { mockHub } from "./signalr-fixture.mjs"

const evidence = await createEvidenceDir("mcpanel-reflow-")

// Test narrow screens with enlarged text. Include clipped controls inside children that hide overflow.
function clippedControls() {
  const root = document.querySelector('[role="dialog"]') ?? document.querySelector("main")
  const clipping = []
  if (root.matches("main")) {
    for (const link of document.querySelectorAll(".panel-shortcuts a")) {
      const label = link.querySelector("span")
      if (!label || label.scrollWidth > label.clientWidth + 1 || link.clientWidth < 44)
        clipping.push("Clipped shortcut · " + link.textContent)
    }
  }
  for (const field of root.querySelectorAll('a,button,input,select,textarea,[tabindex="0"]')) {
    const rect = field.getBoundingClientRect()
    if (rect.width <= 2 || rect.height <= 2) continue
    let parent = field.parentElement,
      reason
    const detail = (el) => el.localName + "." + el.className?.toString().split(" ").slice(0, 2).join(".")
    const name = field.getAttribute("aria-label") || field.textContent.trim().slice(0, 36) || field.type
    while (parent) {
      const { x, width } = parent.getBoundingClientRect()
      const style = getComputedStyle(parent)
      if (["auto", "scroll"].includes(style.overflowX) && parent.scrollWidth > parent.clientWidth + 1) {
        if (rect.width > width + 3) reason = detail(parent) + " too narrow"
        break
      }
      if (style.overflowX !== "visible" && (rect.x < x - 3 || rect.right > x + width + 3)) {
        reason = "clipped by " + detail(parent)
        break
      }
      parent = parent.parentElement
    }
    if (!parent && (rect.x < -3 || rect.right > innerWidth + 3)) reason = "outside window"
    if (reason) clipping.push(name + " " + reason + " (" + Math.round(rect.x) + "..." + Math.round(rect.right) + ")")
  }
  if (root.scrollWidth > root.clientWidth + 1)
    clipping.push("overflow by " + (root.scrollWidth - root.clientWidth) + " px")
  return clipping
}

await withBrowser(async (browser) => {
  const { page, errors } = await openFixturePage(browser, { theme: "light", width: 320, height: 568 })
  await mockHub(page, () => {})
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice(7)
    return route.fulfill({ json: data[path] ?? defaultAuthPayload(path) ?? [] })
  })
  page.setDefaultTimeout(8000)
  const capture = async (name) => {
    await page.evaluate(() => document.fonts.ready)
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
          .map((a) => a.finished.catch(() => {}))
      )
    )
    await assertFitsViewport(page, name + " viewport", 1).catch((e) => errors.push(e.message))
    const issues = await page.evaluate(clippedControls)
    for (const text of issues) errors.push(name + " · " + text)
    await page.screenshot({ path: join(evidence, "text-" + name + ".png") })
  }
  const paths = [
    "/",
    "/servers/one",
    ...["properties", "players", "files", "runtime", "icon", "backups", "schedules", "console", "plugins"].map(
      (tool) => "/servers/one/" + tool
    ),
    "/servers/gate/gate",
    "/servers/gate/backends",
    "/servers/other/velocity",
    "/panel-settings",
    "/panel-settings?tab=account",
    "/panel-settings?tab=backups",
    "/panel-settings?tab=appearance",
    "/activity",
    "/java",
    "/create",
  ]
  for (const path of paths) {
    await page.goto(baseUrl() + path)
    await page.addStyleTag({ content: ":root {font-size:20px !important}" })
    await page.getByRole("main").getByRole("heading", { level: 1 }).waitFor()
    await page.waitForLoadState("networkidle")
    await capture(path.split("/").pop().replace("?tab=", "-") || "fleet")
    if (path.endsWith("/schedules")) {
      await page.getByRole("button", { name: "New schedule" }).click()
      const save = page.getByRole("button", { name: "Save schedule" })
      await save.waitFor()
      await capture("schedule-dialog")
      await save.focus()
      await page.keyboard.press("Shift+Tab")
      await page.keyboard.press("Shift+Tab")
      await page.waitForFunction(() => {
        const element = document.activeElement
        if (!element?.closest('[role="dialog"]')) return false
        const box = element.getBoundingClientRect()
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })
    }
  }
  await page.close()
  assert.deepEqual(errors, [])
  console.log(
    "320 px with 125% text · " + (paths.length + 1) + " layouts and reverse tab in the schedule dialog passed"
  )
})
