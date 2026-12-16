import assert from "node:assert/strict"
import { baseUrl, defaultAuthPayload, openFixturePage, serverFixture, withBrowser } from "./browser-harness.mjs"

await withBrowser(async (browser) => {
  const { page, errors } = await openFixturePage(browser)
  const server = serverFixture()
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length)
    const json = defaultAuthPayload(path) ?? (path === "/servers" ? [server] : path === "/servers/one" ? server : [])
    return route.fulfill({ json })
  })
  await page.goto(baseUrl() + "/servers/one/icon")
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1024
    return canvas.toDataURL().split(",")[1]
  })
  await page.getByLabel("Choose panel icon").setInputFiles({ name: "square.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") })
  const frame = page.locator(".reactEasyCrop_CropArea")
  await frame.waitFor()
  const dialog = page.getByRole("dialog", { name: "Crop panel icon" })
  await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)))
  const image = page.locator(".reactEasyCrop_Image")
  const ratio = async () => (await image.boundingBox()).width / (await frame.boundingBox()).width
  assert.ok(Math.abs(await ratio() - 1) < 0.001, "The entire square should fit at minimum zoom")
  const zoom = page.getByRole("slider", { name: "Icon zoom" })
  await zoom.press("End")
  assert.ok(Math.abs(await ratio() - 4) < 0.001)
  await zoom.press("Home")
  assert.ok(Math.abs(await ratio() - 1) < 0.001)
  assert.deepEqual(errors, [])
})
