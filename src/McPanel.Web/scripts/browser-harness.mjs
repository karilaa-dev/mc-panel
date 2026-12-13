import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright"

export const baseUrl = (fallback = "http://127.0.0.1:5173") => process.env.MCPANEL_WEB_URL || fallback

export const createEvidenceDir = (prefix) => process.env.MCPANEL_EVIDENCE_DIR || mkdtemp(join(tmpdir(), prefix))

export async function withBrowser(run) {
  const browser = await chromium.launch({ executablePath: process.env.MCPANEL_CHROMIUM_PATH || undefined })
  try { return await run(browser) } finally { await browser.close() }
}

export async function openFixturePage(browser, { theme = "dark", width = 1440, height = 1000, captureBaseUiErrors = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height } })
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  if (captureBaseUiErrors)
    page.on("console", (message) => { if (message.type() === "error" && message.text().startsWith("Base UI:")) errors.push(message.text()) })
  if (theme) await page.addInitScript((value) => localStorage.setItem("theme", value), theme)
  return { page, errors }
}

export const defaultAuthPayload = (path) => {
  if (path === "/auth/status") return { authenticated: true, setupRequired: false }
  if (path === "/auth/antiforgery") return { token: "test-token" }
  if (path === "/system/status") return { cpuPercent: 5, memoryUsedBytes: 1e9, memoryTotalBytes: 8e9, diskUsedBytes: 2e9, diskTotalBytes: 1e11, samples: [] }
  if (path === "/system/settings") return { keepServersRunningOnPanelStop: true, globalServerHost: "localhost", revision: "1" }
  return undefined
}

export async function assertFitsViewport(page, label, tolerance = 0) {
  assert.ok(await page.evaluate((pad) => document.documentElement.scrollWidth <= innerWidth + pad, tolerance), label)
}

export const rectSvg = (width, height, color = "#0b7285", corner = "#ffd43b") =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${color}"/><rect width="12" height="12" fill="#fff"/><rect x="${width - 12}" y="${height - 12}" width="12" height="12" fill="${corner}"/></svg>`

export const serverFixture = (overrides = {}) => ({
  id: "one", name: "Survival", iconRevision: null, kind: "Paper", version: "1.21.8", state: "Stopped",
  port: 25565, memoryMb: 4096, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0,
  uptimeSeconds: 0, restartRequired: false, startOnBoot: false, ...overrides,
})
