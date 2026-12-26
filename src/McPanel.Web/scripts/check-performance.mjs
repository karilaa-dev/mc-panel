import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { defaultGateClassicConfiguration } from "../src/lib/contracts.ts"
import {
  baseUrl,
  createEvidenceDir,
  defaultAuthPayload,
  openFixturePage,
  serverFixture,
  withBrowser,
} from "./browser-harness.mjs"
import { mockHub } from "./signalr-fixture.mjs"

const base = baseUrl()
const evidence = await createEvidenceDir("mcpanel-performance-")
const control = process.env.MCPANEL_PERF_BASELINE === "1"
const survival = serverFixture({
  id: "survival",
  state: "Running",
  playerCount: 2,
  cpuPercent: 3,
  memoryUsedMb: 650,
  uptimeSeconds: 600,
})
const edge = serverFixture({ id: "gate", name: "Edge Gate", kind: "Gate", version: "0.71.1", port: 25572 })
const servers = [survival, edge]
const gate = {
  serverId: "gate",
  installation: { installed: true, version: "0.71.1", latestVersion: "0.71.1", updateAvailable: false },
  runtime: { state: "Stopped", desiredRunning: false, activeConnections: 0, onlinePlayers: 0 },
  configuration: {
    mode: "Classic",
    defaultServerId: "survival",
    backendServerIds: ["survival"],
    externalBackends: [],
    backendHostnames: {},
    classicForwardingMode: "Velocity",
    hasVelocitySecret: true,
    hasBungeeGuardSecret: false,
    revision: "1",
    configurationDirty: false,
    listenerPort: 25572,
    startOnBoot: false,
    crashRecovery: true,
    memoryMb: 4096,
    classic: { ...defaultGateClassicConfiguration },
  },
  routes: [
    {
      serverId: "survival",
      serverName: "Survival",
      backendAddress: "127.0.0.1:25565",
      routeKind: "Direct",
      backendKind: "Managed",
    },
  ],
  warnings: [],
}
const sample = (count = 1) => {
  const now = Date.now()
  return {
    ...defaultAuthPayload("/system/status"),
    sampleTime: new Date(now).toISOString(),
    samples: Array.from({ length: count }, (_, i) => ({
      time: new Date(now - (count - i - 1) * 5000).toISOString(),
      cpu: 5 + 3 * Math.sin(i * 0.35),
      memory: 12 + Math.cos(i / 7),
    })),
  }
}
async function monitor(browser, route) {
  const { page, errors } = await openFixturePage(browser, { width: 1280, height: 900 })
  const requests = {}
  let frames = 0
  let joins = 0
  await mockHub(page, ({ summary, emit }) => {
    joins++
    if (!summary) errors.push("Non-console page requested console data")
    const timer = setInterval(() => {
      frames++
      emit("MetricsSampled", {
        host: sample(),
        servers: servers.map(({ id, state, playerCount, cpuPercent, memoryUsedMb, uptimeSeconds }) => ({
          id,
          state,
          playerCount,
          cpuPercent,
          memoryUsedMb,
          uptimeSeconds,
        })),
      })
    }, 5000)
    timer.unref()
    return () => clearInterval(timer)
  })
  await page.route("**/api/v1/**", (request) => {
    const path = new URL(request.request().url()).pathname.slice(7)
    requests[path] = (requests[path] ?? 0) + 1
    const body =
      {
        "/servers/survival/players": [
          { name: "River", online: true },
          { name: "Avery", online: true },
        ],
        "/servers": servers,
        "/servers/survival": survival,
        "/servers/gate": edge,
        "/servers/gate/gate": gate,
        "/catalog/gate": ["0.71.1"],
        "/system/status": sample(180),
        "/activity/jobs": { items: [], total: 0, page: 1, pageSize: 20, openCount: 0, kinds: [], retentionDays: 90 },
        "/activity/incidents": {
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
          openCount: 0,
          kinds: [],
          retentionDays: 90,
        },
      }[path] ??
      defaultAuthPayload(path) ??
      []
    return request.fulfill({ json: body })
  })

  const scripts = new Map()
  if (route === "/") {
    const session = await page.context().newCDPSession(page)
    await session.send("Network.enable")
    await session.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 80,
      downloadThroughput: 1024 * 1024,
      uploadThroughput: 512 * 1024,
    })
    page.on("response", (response) => {
      if (response.request().resourceType() === "script") {
        const filename = new URL(response.url()).pathname.split("/").at(-1)
        scripts.set(
          filename,
          response.body().then((bytes) => gzipSync(bytes).length)
        )
      }
    })
  }
  const start = Date.now()
  await page.goto(base + route)
  if (route === "/")
    await page.locator(".server-roster").getByRole("link", { name: "Survival", exact: true }).click({ trial: true })
  else if (route.endsWith("/gate")) await page.getByRole("tab", { name: "General", exact: true }).waitFor()
  else if (route.startsWith("/activity"))
    await page.getByRole("heading", { name: "Activity", exact: true }).first().waitFor()
  else await page.getByRole("heading", { name: "Survival", exact: true }).first().waitFor()
  const readyMs = Date.now() - start
  const readyScripts = [...scripts.values()]
  await page.waitForTimeout(Math.max(0, 31000 - readyMs))
  const result = { route, readyMs, requests, total: Object.values(requests).reduce((a, b) => a + b, 0), joins, frames }
  if (route === "/") {
    const sum = async (values) => (await Promise.all(values)).reduce((a, b) => a + b, 0)
    result.readyJsGzip = await sum(readyScripts)
    result.idleJsGzip = await sum([...scripts.values()])
    result.scripts = Object.fromEntries(
      await Promise.all([...scripts.entries()].map(async ([name, size]) => [name, await size]))
    )
    await page.screenshot({ path: join(evidence, "dashboard-idle.png"), fullPage: true })
  }
  await page.close()
  assert.deepEqual(errors, [])
  return result
}

await withBrowser(async (browser) => {
  const runs = await Promise.all(
    ["/servers/survival", "/servers/gate/gate", "/activity?view=jobs", "/"].map((route) => monitor(browser, route))
  )
  await writeFile(join(evidence, "performance.json"), JSON.stringify(runs, null, 2))
  for (const run of runs) {
    console.log(
      run.route,
      run.total,
      "API requests in 31 seconds ·",
      run.joins,
      "live connections ·",
      run.readyMs,
      "ms to ready"
    )
    if (run.scripts)
      console.log(
        "Dashboard JS in gzip bytes",
        run.readyJsGzip,
        "at first interaction ·",
        run.idleJsGzip,
        "after 31 seconds"
      )
  }
  if (!control) {
    for (const run of runs) {
      assert.equal(run.joins, 1, "Expected a single summary connection on " + run.route)
      assert.ok(run.frames >= 3, "Missing live updates on " + run.route)
      assert.ok(run.total <= 15, "Too many idle API requests on " + run.route)
    }
    const dashboard = runs.at(-1)
    assert.ok(dashboard.idleJsGzip < 350000, "Dashboard exceeded the compressed JS budget")
    assert.ok(
      !Object.keys(dashboard.scripts).some((name) =>
        /^(mods-page|code-editor|operations-pages|gate-proxy-page|velocity-backends-page|terminal-view|console-page|players-page|files-page|backups-page|create-server-page|server-settings-pages|auth-screen)-/.test(
          name
        )
      ),
      "Idle dashboard requested unrelated tools"
    )
  }
})
