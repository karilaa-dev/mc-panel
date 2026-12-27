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
const evidence = await createEvidenceDir("mcpanel-resilience-")
const one = serverFixture({ name: "Survival", resolvedConnectionAddress: "play.example.test" })
const two = serverFixture({
  id: "two",
  name: "Creative",
  kind: "Vanilla",
  port: 25569,
  state: "Running",
  uptimeSeconds: 1500,
  cpuPercent: 9,
})
const props = (revision, value) => ({
  revision,
  minecraftVersion: "1.21.8",
  available: [],
  entries: [
    {
      key: "max-players",
      value,
      type: "integer",
      section: "General",
      catalogued: true,
      compatibility: "Supported",
      supportedRanges: [],
    },
  ],
})
const fixture = async (browser, options) => {
  const { page, errors } = await openFixturePage(browser, options)
  page.setDefaultTimeout(6000)
  const sessions = []
  await mockHub(page, (client) => {
    sessions.push(client)
  })
  const auth = { authenticated: true, setupRequired: false, admin: { username: "fixture" } }
  const data = {
    "/auth/status": auth,
    "/servers": [one, two],
    "/servers/one": one,
    "/servers/two": two,
    "/servers/one/properties": props("1", "20"),
    "/system/info": {
      version: "test",
      instancesDirectory: "/fixture/instances",
      dataDirectory: "/fixture",
      memoryAllocationLimitBytes: 8 * 1024 ** 3,
    },
    "/catalog": {
      vanilla: ["1.21.8"],
      paper: ["1.21.8"],
      fabric: [],
      forge: [],
      neoForge: [],
      paperBuilds: {},
      forgeBuilds: {},
      neoForgeBuilds: {},
      fabricLoaders: [],
      fabricInstallers: [],
      fetchedAt: new Date().toISOString(),
    },
    "/java": [
      {
        id: "java-21",
        major: 21,
        path: "/fixture/java",
        version: "21.0.7",
        vendor: "OpenJDK",
        architecture: "x64",
        isCustom: false,
      },
    ],
    "/system/status": {
      ...defaultAuthPayload("/system/status"),
      sampleTime: new Date().toISOString(),
      samples: Array.from({ length: 40 }, (_, i) => ({
        time: new Date(Date.now() - (40 - i) * 5000).toISOString(),
        cpu: 12 + Math.sin(i) * 6,
        memory: 70 + i / 4,
      })),
    },
  }
  const handlers = {}
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice(7)
    if (handlers[path]) return handlers[path](route, request)
    if (request.method() !== "GET") throw new Error("Unexpected " + request.method() + " " + path)
    return route.fulfill({ json: data[path] ?? defaultAuthPayload(path) ?? [] })
  })
  async function shot(name) {
    await assertFitsViewport(page, name + " exceeds window width", 1)
    await page.screenshot({ path: join(evidence, name + ".png") })
  }
  return { page, errors, data, handlers, sessions, shot }
}

await withBrowser(async (browser) => {
  const { page, data, handlers, errors, shot, sessions } = await fixture(browser, {
    theme: null,
    width: 1280,
    height: 850,
  })
  await page.addInitScript(() => {
    for (const key of ["localStorage", "sessionStorage"])
      Object.defineProperty(window, key, {
        get() {
          throw new DOMException("Blocked", "SecurityError")
        },
      })
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async () => {
          throw new Error("denied")
        },
      },
    })
  })
  const main = page.getByRole("main")
  let allow = false
  handlers["/servers"] = (route) =>
    allow
      ? route.fulfill({ json: data["/servers"] })
      : route.fulfill({ status: 503, json: { title: "Fixture unavailable" } })
  try {
    await page.goto(base + "/")
    await main
      .getByText(/Fixture unavailable/)
      .first()
      .waitFor()
    assert.equal(await page.getByText("No servers yet").count(), 0)
    allow = true
    await main
      .getByRole("button", { name: /retry|try again/i })
      .first()
      .click()
    const address = main.getByRole("button", { name: "Copy join address play.example.test" })
    await address.click()
    await page.waitForFunction(() => window.getSelection()?.toString() === "play.example.test")
    await main.getByRole("combobox", { name: "Filter by state" }).click()
    await page.getByRole("option", { name: "Running", exact: true }).click()
    assert.equal(await main.getByRole("link", { name: "Survival", exact: true }).count(), 0)
    await main.getByRole("button", { name: "Clear filters" }).click()
    await shot("dashboard-filter")
    await main.getByRole("link", { name: "Survival", exact: true }).focus()
    await page.keyboard.press("Enter")
    await main.getByRole("heading", { level: 1, name: "Survival" }).waitFor()
    await page.waitForFunction(() => document.activeElement?.tagName === "H1")
    const receipt = {
      id: "started",
      type: "Start",
      progress: 100,
      state: "Failed",
      error: "Process exited before startup",
      serverId: one.id,
    }
    let actionCount = 0
    let receiptReads = 0
    handlers["/servers/one/actions/start"] = (route, request) => {
      actionCount++
      const id = request.headers()["idempotency-key"]
      assert.match(id, /^[a-f0-9-]{36}$/)
      handlers["/jobs/request/" + id] = (jobRoute) => {
        receiptReads++
        return jobRoute.fulfill({ json: receipt })
      }
      data["/jobs/started"] = receipt
      return route.fulfill({ status: 504, body: "Gateway timeout" })
    }
    await main.getByRole("button", { name: "Start", exact: true }).click()
    await main.getByText(/Start failed.*Process exited before startup/).waitFor()
    assert.equal(await main.getByRole("link", { name: "View job" }).getAttribute("href"), "/activity?job=started")
    assert.equal(actionCount, 1)
    assert.equal(receiptReads, 1)
    await shot("lifecycle-receipt")
    await main.getByRole("button", { name: "Dismiss", exact: true }).click()
    await page.getByRole("button", { name: "Switch server, Survival" }).focus()
    await page.keyboard.press("Enter")
    const dialog = page.getByRole("dialog", { name: "Switch server" })
    const search = dialog.getByRole("searchbox", { name: "Find server" })
    await search.fill("25569")
    await search.press("Tab")
    assert.match(await page.evaluate(() => document.activeElement?.innerText), /Creative/)
    await page.keyboard.press("Enter")
    await main.getByRole("heading", { level: 1, name: "Creative" }).waitFor()
    assert.match(await page.title(), /Creative/)
    await page.goto(base + "/servers/two/gate")
    await main.getByRole("heading", { name: "Page unavailable" }).waitFor()
    await main.getByRole("link", { name: "Server overview" }).click()
    await main.getByRole("heading", { name: "Creative" }).waitFor()
    await page.goto(base + "/servers/one/properties")
    const input = page.getByRole("spinbutton", { name: "Max players" })
    const save = page.getByRole("button", { name: "Save changes", exact: true }).first()
    await input.fill("24")
    const saves = []
    let finish
    const held = new Promise((resolve) => {
      finish = resolve
    })
    handlers["/servers/one/properties"] = async (route, request) => {
      if (request.method() !== "GET") {
        const body = request.postDataJSON()
        saves.push(body)
        await held
        data["/servers/one/properties"] = props(String(1 + saves.length), body.values["max-players"])
      }
      return route.fulfill({ json: data["/servers/one/properties"] })
    }
    const sending = page.waitForRequest(
      (request) => request.method() === "PUT" && request.url().endsWith("/properties")
    )
    await save.click()
    await sending
    await input.fill("32")
    finish()
    await page.getByText("Server properties saved", { exact: true }).first().waitFor()
    assert.equal(await input.inputValue(), "32")
    await page.getByText("Unsaved changes", { exact: true }).first().waitFor()
    await shot("properties-slow-save")
    await save.click()
    await page.getByText("Unsaved changes", { exact: true }).first().waitFor({ state: "hidden" })
    assert.deepEqual(
      saves.map((request) => [request.revision, request.values["max-players"]]),
      [
        ["1", "24"],
        ["2", "32"],
      ]
    )
    assert.ok(sessions.length > 0 && sessions.every((client) => client.summary))
    assert.deepEqual(errors, [])
    console.log(
      "Unavailable API, denied storage, manual copy, keyboard switch, unsupported route and delayed save passed"
    )
  } finally {
    await page.screenshot({ path: join(evidence, "resilience-desktop-final.png") })
    await page.close()
  }
})

await withBrowser(async (browser) => {
  const { page, data, handlers, errors } = await fixture(browser, { theme: "light", width: 1100, height: 780 })
  const receipt = { id: "short-job", type: "Start", state: "Completed", serverId: "one", progress: 100 }
  let posts = 0,
    reads = 0
  let outstanding
  handlers["/servers/one/actions/start"] = (route, request) => {
    posts++
    const key = request.headers()["idempotency-key"]
    handlers["/jobs/request/" + key] = (jobRoute) => {
      reads++
      return jobRoute.fulfill({ json: receipt })
    }
    data["/jobs/short-job"] = receipt
    outstanding = route
    // Do not resolve this request. A restart can lose the response after the job has already finished.
  }
  try {
    await page.goto(base + "/servers/one")
    const pageMain = page.getByRole("main")
    const request = page.waitForRequest((r) => r.url().endsWith("/one/actions/start"))
    await pageMain.getByRole("button", { name: "Start", exact: true }).click()
    await request
    await page.reload()
    await pageMain.getByText("Start completed", { exact: true }).waitFor()
    assert.equal(posts, 1)
    assert.equal(reads, 1)
    assert.equal(await page.evaluate(() => sessionStorage.getItem("mc-panel:operation-requests")), null)
    await page.reload()
    await pageMain.getByRole("button", { name: "Start", exact: true }).waitFor()
    assert.equal(await pageMain.getByText("Start completed", { exact: true }).count(), 0)
    assert.equal(reads, 1)
    assert.deepEqual(errors, [])
    console.log("Reload after acceptance found the completed operation without repeating it")
  } finally {
    await outstanding?.abort().catch(() => {})
    await page.close()
  }
})

await withBrowser(async (browser) => {
  const { page, data, handlers, errors, shot, sessions } = await fixture(browser, {
    theme: "light",
    width: 320,
    height: 640,
  })
  const main = page.getByRole("main")
  const forward = main.getByRole("button", { name: "Continue", exact: true })
  const submitted = []
  const job = { id: "new-job", type: "Install", state: "Running", progress: 32, serverId: "new" }
  const created = serverFixture({ id: "new", name: "Garden", kind: "Vanilla", port: 25566, state: "Installing" })
  data["/servers/new"] = created
  data["/jobs/new-job"] = job
  handlers["/servers"] = (route, request) => {
    if (request.method() === "GET") return route.fulfill({ json: data["/servers"] })
    submitted.push(request.postDataJSON())
    data["/servers"] = [one, two, created]
    // Simulate accepted work whose response was lost before the client read the job id.
    handlers["/jobs/request/" + submitted[0].clientRequestId] = (route) => route.fulfill({ json: job })
    return route.abort("connectionfailed")
  }
  try {
    await page.goto(base + "/")
    await main.getByRole("link", { name: "Survival", exact: true }).waitFor()
    await shot("fleet-320")
    assert.equal(
      await main.getByRole("slider", { name: "Host reading" }).count(),
      0,
      "Offscreen chart must wait for scrolling"
    )
    await main.getByText("Host activity", { exact: true }).scrollIntoViewIfNeeded()
    await main.getByRole("slider", { name: "Host reading" }).focus()
    await page.keyboard.press("Home")
    await shot("chart-320")
    await page.goto(base + "/create")
    await main.getByRole("button", { name: "Vanilla", exact: true }).click()
    await forward.click()
    await forward.click()
    await main.getByText("Compatible runtime found", { exact: true }).waitFor()
    await shot("creation-java-320")
    await forward.click()
    const name = main.getByRole("textbox", { name: "Server name", exact: true })
    await name.fill("Garden")
    assert.equal(await main.getByRole("spinbutton", { name: "Game port" }).inputValue(), "25566")
    const submit = main.getByRole("button", { name: "Create server", exact: true })
    const eula = main.getByRole("checkbox", { name: /I accept the Minecraft EULA/ })
    assert.equal(await submit.isDisabled(), true)
    await eula.check()
    await shot("creation-review-320")
    assert.ok(sessions.length > 0)
    sessions.at(-1).emit("SessionRevoked", {})
    await page.getByText("Your session ended", { exact: true }).waitFor()
    await shot("expired-320")
    handlers["/auth/login"] = (route) => route.fulfill({ json: { username: "fixture" } })
    await page.getByLabel("Username", { exact: true }).fill("fixture")
    await page.getByLabel("Password", { exact: true }).fill("temporary-fixture-only")
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    await page.getByText(/Server name, port and memory restored/).waitFor()
    await main.getByRole("button", { name: "Vanilla", exact: true }).click()
    for (let step = 0; step < 3; step++) await forward.click()
    assert.equal(await name.inputValue(), "Garden")
    assert.equal(await eula.isChecked(), false)
    await eula.check()
    await submit.click()
    await page.getByText("Previous request unconfirmed", { exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Installation confirmation")
    assert.ok(submitted[0].clientRequestId)
    const receipt = await page.evaluate(() => sessionStorage.getItem("mc-panel:operation-requests"))
    assert.ok(receipt?.includes(submitted[0].clientRequestId) && !receipt.includes("Garden"))
    await page.reload()
    await page.getByText("Previous request unconfirmed", { exact: true }).waitFor()
    assert.equal(submitted.length, 1, "A reload must never replay creation")
    await page.getByRole("button", { name: "Look up job", exact: true }).click()
    await page.waitForURL(base + "/servers/new/creating/new-job")
    assert.ok(!(await page.evaluate(() => sessionStorage.getItem("mc-panel:operation-requests")))?.includes(submitted[0].clientRequestId))
    await main.getByRole("heading", { name: "Creating Garden", exact: true }).waitFor()
    assert.equal(await page.getByRole("alertdialog").count(), 0)
    await page.getByRole("navigation", { name: "Servers" }).getByRole("link", { name: "Garden", exact: true }).waitFor()
    assert.equal(await page.getByText(/No confirmation received/).count(), 0)
    assert.equal(submitted.length, 1)
    await shot("creation-job-320")
    assert.deepEqual(errors, [])
    console.log("Narrow dashboard, creation review, session recovery, EULA reset and lost-response lookup passed")
  } finally {
    await page.screenshot({ path: join(evidence, "resilience-phone-final.png") })
    await page.close()
  }
})
