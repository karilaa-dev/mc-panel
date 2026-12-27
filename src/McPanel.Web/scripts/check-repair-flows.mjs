// The same built app and API fixtures run on each engine. No device or live server is required.
import assert from "node:assert/strict"
import { join } from "node:path"
import { chromium, firefox, webkit } from "playwright"
import axe from "axe-core"
import {
  assertFitsViewport,
  baseUrl,
  createEvidenceDir,
  defaultAuthPayload,
  serverFixture,
} from "./browser-harness.mjs"
import { mockHub } from "./signalr-fixture.mjs"

const engines = { chromium, firefox, webkit }
const evidence = await createEvidenceDir("mcpanel-repairs-")
const modifiedAt = "2026-12-24T15:00:00Z"
for (const engine of (process.env.MCPANEL_REPAIR_BROWSERS || "chromium").split(",")) {
  const browser = await engines[engine].launch({
    executablePath: process.env[`MCPANEL_${engine.toUpperCase()}_PATH`] || undefined,
  })
  try {
    const page = await browser.newPage({
      viewport: { width: 360, height: 738 },
      hasTouch: engine !== "firefox",
      isMobile: engine !== "firefox",
      reducedMotion: "reduce",
    })
    page.setDefaultTimeout(8000)
    // Playwright Firefox supports a narrow desktop viewport, without mobile emulation.
    const activate = (locator) => (engine === "firefox" ? locator.click() : locator.tap())
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await mockHub(page, () => {})
    const server = serverFixture({
      state: "Running",
      recoveryRequired: true,
      recoveryReason: "ZIP extraction was interrupted.",
    })
    const folder = { name: "world", path: "world", isDirectory: true, size: 0, modifiedAt }
    let repairs = 0,
      previews = 0,
      deletes = 0,
      receipt
    const files = "/servers/one/files"
    await page.route("**/api/v1/**", async (route) => {
      const req = route.request()
      const path = new URL(req.url()).pathname.slice(7)
      if (req.method() === "POST" && path.endsWith("/recover")) {
        repairs++
        server.recoveryRequired = false
        server.state = "Stopped"
        return route.fulfill({ json: { recovered: true } })
      }
      if (req.method() === "DELETE" && path === files) {
        deletes++
        const revision = req.headers()["x-file-revision"]
        if (revision !== "revision-" + deletes) errors.push("Deletion used a stale confirmation")
        if (deletes === 1)
          return route.fulfill({ status: 409, json: { code: "FILE_REVISION_CONFLICT", detail: "The folder changed." } })
        receipt = req.headers()["x-mcpanel-write-id"]
        return route.abort()
      }
      if (req.method() !== "GET") errors.push("Unexpected write to " + path)
      if (path.startsWith("/write-receipts/")) {
        if (!receipt || path !== "/write-receipts/" + receipt) errors.push("Missing receipt")
        return route.fulfill({ json: { status: 204 } })
      }
      if (path === files + "/delete-preview")
        return route.fulfill({
          json: { ...folder, files: previews + 1, size: 1200, revision: "revision-" + ++previews },
        })
      const json =
        {
          "/servers": [server],
          "/servers/one": server,
          "/servers/one/backups": [
            {
              id: "safe",
              fileName: "safe-copy.zip",
              createdAt: modifiedAt,
              verifiedAt: modifiedAt,
              state: "Completed",
              size: 2048,
            },
          ],
          "/servers/one/backups/settings": { excludedPaths: [] },
          [files]: deletes > 1 ? [] : [folder],
        }[path] ??
        defaultAuthPayload(path) ??
        []
      return route.fulfill({ json })
    })
    await page.goto(baseUrl() + files)
    const main = page.getByRole("main")
    await main.getByRole("heading", { name: "Recovery required" }).waitFor()
    const recover = main.getByRole("button", { name: "Retry recovery" })
    await main.getByText(/Stop the workload from the server overview/).waitFor()
    assert.ok(await recover.isDisabled(), "Repair must wait for the surviving workload to stop")
    server.state = "Error"
    await main.getByRole("button", { name: "Refresh status" }).press("Enter")
    await main.getByText(/verify that the process has stopped/).waitFor()
    assert.ok(await recover.isEnabled())
    await activate(main.getByText("Backup history · Read only"))
    await main.getByText(/safe-copy.zip/).waitFor()
    await assertFitsViewport(page, engine + " recovery screen")
    assert.equal(await main.getByRole("button", { name: "Restore" }).count(), 0)
    await page.addScriptTag({ content: axe.source })
    const violations = await page.evaluate(async () =>
      (
        await window.axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
          resultTypes: ["violations"],
        })
      ).violations.map((rule) => [rule.id, rule.nodes.map((n) => n.target)])
    )
    assert.deepEqual(violations, [], engine + " recovery accessibility " + JSON.stringify(violations))
    await page.screenshot({ path: join(evidence, `recovery-${engine}.png`) })
    await recover.focus()
    await page.keyboard.press("Enter")
    const confirm = page.getByRole("alertdialog")
    await confirm.waitFor()
    await page.keyboard.press("Escape")
    await confirm.waitFor({ state: "detached" })
    assert.equal(repairs, 0)
    await recover.evaluate((button) => button.scrollIntoView({ block: "center" }))
    await recover.press("Enter")
    await confirm.getByRole("button", { name: "Retry recovery" }).press("Enter")
    const add = main.getByRole("button", { name: "New folder" })
    await add.waitFor()
    assert.equal(repairs, 1)
    await activate(add)
    const dialog = page.getByRole("dialog", { name: "Create folder" })
    const field = dialog.getByRole("textbox", { name: "Name" })
    await field.fill("Draft")
    await page.setViewportSize({ width: 360, height: 390 })
    await page.waitForFunction(
      () =>
        parseFloat(document.documentElement.style.getPropertyValue("--panel-visible-height")) ===
          window.visualViewport.height && window.visualViewport.height < 425
    )
    await field.focus()
    assert.ok(await field.evaluate((f) => parseFloat(getComputedStyle(f).fontSize) >= 16))
    await assertFitsViewport(page, engine + " short viewport")
    await page.waitForFunction(() => {
      const dialog = document.querySelector(".panel-modal")
      const bounds = dialog?.getBoundingClientRect()
      return (
        bounds &&
        bounds.top >= visualViewport.offsetTop - 1 &&
        bounds.bottom <= visualViewport.offsetTop + visualViewport.height + 1
      )
    })
    await page.screenshot({ path: join(evidence, `keyboard-${engine}.png`) })
    // A soft keyboard can also resize only the visual viewport and pan it over the layout viewport.
    await page.setViewportSize({ width: 360, height: 738 })
    await page.waitForFunction(() => window.visualViewport.height > 700)
    await page.evaluate(() => {
      const viewport = window.visualViewport
      Object.defineProperty(viewport, "height", { configurable: true, value: 365 })
      Object.defineProperty(viewport, "offsetTop", { configurable: true, value: 76 })
      viewport.dispatchEvent(new Event("resize"))
    })
    await page.waitForFunction(() => {
      const bounds = document.querySelector(".panel-modal")?.getBoundingClientRect()
      return bounds && bounds.top >= 75 && bounds.bottom <= 442
    })
    await page.evaluate(() => {
      const viewport = window.visualViewport
      delete viewport.height
      delete viewport.offsetTop
      viewport.dispatchEvent(new Event("resize"))
    })
    await field.fill("")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "detached" })
    await page.setViewportSize({ width: 360, height: 738 })
    await activate(main.getByRole("button", { name: "Actions for world" }))
    await activate(page.getByRole("menuitem", { name: "Delete" }))
    await confirm.getByText(/1 file will be deleted/).waitFor()
    const remove = confirm.getByRole("button", { name: "Delete", exact: true })
    await activate(remove)
    await confirm.getByText("The folder changed.").waitFor()
    assert.ok(await remove.isDisabled())
    await activate(confirm.getByRole("button", { name: "Review current contents" }))
    await confirm.getByText(/2 files will be deleted/).waitFor()
    await activate(remove)
    await confirm.waitFor({ state: "detached" })
    assert.equal(deletes, 2)
    assert.equal(previews, 2)
    assert.ok(receipt)
    assert.deepEqual(errors, [])
    console.log(engine, "recovery, keyboard, accessibility, stale deletion and lost acknowledgement passed")
  } catch (error) {
    await browser
      .contexts()[0]
      ?.pages()[0]
      ?.screenshot({ path: join(evidence, `failure-${engine}.png`) })
    throw error
  } finally {
    await browser.close()
  }
}
