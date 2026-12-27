// Linux only. Exercise the published API, its Unix socket runtime and bundled UI
// with a disposable database and a tiny stdin/stdout fixture. No Minecraft assets,
// accounts, remote server, host service, sudo or shared data directory are used.
import assert from "node:assert/strict"
import { spawn, execFile } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { once } from "node:events"
import { setTimeout as pause } from "node:timers/promises"
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { withBrowser } from "./browser-harness.mjs"

const run = promisify(execFile)
assert.equal(process.platform, "linux", "The persistent runtime needs Linux")
assert.ok(process.argv[2], "Pass the published application directory")
const app = resolve(process.argv[2], "McPanel.Api.dll")
const javaHome = process.env.JAVA_HOME
assert.ok(javaHome, "Point JAVA_HOME at a JDK 17 or later")
await Promise.all(
  [app, resolve(process.argv[2], "wwwroot/index.html"), join(javaHome, "bin/javac")].map((path) => access(path))
)
const root = await mkdtemp("/tmp/mcpanel-ui-")
const data = join(root, "data")
const source = join(root, "source")
const env = {
  HOME: root,
  TZ: "UTC",
  PATH: process.env.PATH,
  JAVA_HOME: javaHome,
  DOTNET_ROOT: process.env.DOTNET_ROOT,
  DOTNET_CLI_TELEMETRY_OPTOUT: "1",
  DOTNET_NOLOGO: "1",
  MCPANEL_DATA_DIR: data,
  MCPANEL_CONFIG_DIR: join(root, "config"),
  DOTNET_ENVIRONMENT: "Production",
  ASPNETCORE_ENVIRONMENT: "Production",
  ASPNETCORE_URLS: "http://127.0.0.1:0",
}
const options = { cwd: root, env, timeout: 60_000 }
const subprocesses = []
const name = "Test meadow"
let token, base
function service(args, environment) {
  const child = spawn("dotnet", [app, ...args], {
    cwd: root,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  })
  subprocesses.push(child)
  child.on("error", (error) => {
    child.fault = error.message
  })
  // Consume the one-use token in memory. Never log child output or trace setup.
  child.stderr.resume()
  let buffered = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    const lines = (buffered + chunk).split("\n")
    buffered = lines.pop()
    for (const line of lines) {
      token ??= line.match(/First-run setup token:\s*(\S+)/)?.[1]
      base ??= line.match(/Now listening on:\s*(http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    }
  })
  return child
}
async function until(condition, label, timeout = 25_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    for (const child of subprocesses)
      if (child.exitCode !== null || child.signalCode || child.fault)
        throw new Error(`A temporary service stopped during ${label}`)
    if (await condition()) return
    await pause(180)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
async function importFixture() {
  await mkdir(source)
  // No network listener. The real panel observes the process through its runtime.
  await writeFile(
    join(root, "Sample.java"),
    `import java.io.*;
public class Sample {
  public static void main(String[] args) throws Exception {
    System.out.println("Done (0.01s)! For help, type help");
    var input=new BufferedReader(new InputStreamReader(System.in));
    String line;
    while((line=input.readLine())!=null && !line.equals("stop")){
      System.out.println("Received "+line);
    }
  }
}`
  )
  await run(join(javaHome, "bin/javac"), ["--release", "17", "Sample.java"], options)
  await run(
    join(javaHome, "bin/jar"),
    ["--create", "--file", join(source, "server.jar"), "--main-class", "Sample", "Sample.class"],
    options
  )
  await writeFile(join(source, "world-note.txt"), "before backup")
  await writeFile(join(source, "server.properties"), "server-port=25592\nmax-players=20\nmotd=Test meadow\n")
  const args = [
    app,
    "--mcpanel-import-server",
    source,
    "--name",
    name,
    "--kind",
    "vanilla",
    "--version",
    "1.20.4",
    "--launch-target",
    "server.jar",
    "--java-runtime",
    join(javaHome, "bin/java"),
    "--memory-mb",
    "1024",
    "--accept-eula",
    "--json",
  ]
  const check = JSON.parse((await run("dotnet", [...args, "--dry-run"], options)).stdout)
  assert.ok(check.ok && check.dryRun)
  const imported = JSON.parse((await run("dotnet", args, options)).stdout)
  assert.ok(imported.ok && imported.serverId)
  console.log("Temporary Java process validated and imported offline")
  return imported.serverId
}
try {
  const id = await importFixture()
  // Simulate a panel shutdown between installing one ZIP member and marking the
  // transaction committed. The test deliberately uses a persisted journal fixture.
  const slot = id.replaceAll("-", "")
  const working = join(data, "staging", "zip-transaction-" + slot)
  const notePath = join(data, "instances", slot, "world-note.txt")
  const digest = (value) => createHash("sha256").update(value).digest("hex").toUpperCase()
  await mkdir(join(working, "incoming"), { recursive: true })
  await rename(notePath, join(working, "old-0"))
  await writeFile(notePath, "interrupted extraction")
  await writeFile(
    join(working, "plan.json"),
    JSON.stringify({
      ServerId: id,
      Directories: [],
      Entries: [
        {
          Source: "world-note.txt",
          Target: "world-note.txt",
          Digest: digest("interrupted extraction"),
          Original: digest("before backup"),
        },
      ],
    })
  )
  // Skip host cgroup delegation in this child only. The API runs in Production
  // and must contact the separate runtime over the temporary Unix socket.
  service(["--mcpanel-runtime-host"], {
    ...env,
    DOTNET_ENVIRONMENT: "Development",
    ASPNETCORE_ENVIRONMENT: "Development",
  })
  await until(
    () =>
      access(join(data, "runtime", "control.sock")).then(
        () => true,
        () => false
      ),
    "runtime socket"
  )
  service([], env)
  await until(() => token && base, "first-run setup", 55_000)
  assert.equal(await readFile(notePath, "utf8"), "before backup")
  await assert.rejects(access(working), { code: "ENOENT" })
  console.log("Startup rolled back a simulated interrupted ZIP replacement")
  const live = await fetch(base + "/health/live")
  assert.equal((await live.json()).status, "live")
  const response = await fetch(base + "/health/ready")
  assert.equal(response.status, 200)
  const health = await response.json()
  assert.ok(health.status === "ready" && health.runtimeVersion && health.schema >= 7)
  console.log(`Runtime and panel ready · schema ${health.schema} · runtime ${health.runtimeVersion}`)
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 1250, height: 860 }, timezoneId: "Asia/Tokyo" })
    page.setDefaultTimeout(15_000)
    const errors = []
    const sockets = []
    page.on("pageerror", (e) => errors.push(e.name))
    page.on("websocket", (s) => sockets.push(new URL(s.url()).pathname))
    const button = (name) => page.getByRole("button", { name, exact: true })
    const main = page.getByRole("main")
    const read = async (path) => {
      const result = await page.request.get(base + "/api/v1" + path)
      assert.equal(result.status(), 200, `GET ${path}`)
      return result.json()
    }
    const serverPath = "/servers/" + id
    await page.goto(base)
    const set = async (field, value) => {
      const locator = page.getByLabel(field, { exact: true })
      await locator.waitFor()
      try {
        await locator.fill(value)
      } catch {
        throw new Error("Could not fill " + field)
      }
    }
    await set("One-time setup token", token)
    token = undefined
    await set("Username", "fixtureadmin")
    await set("Password", randomBytes(24).toString("hex"))
    await button("Create administrator").click()
    await main.getByRole("link", { name, exact: true }).click()
    await main.getByRole("heading", { name, exact: true, level: 1 }).waitFor()
    await until(() => sockets.includes("/hubs/panel"), "authenticated updates")
    console.log("Setup, authenticated navigation and the live connection passed")
    await page.goto(base + serverPath + "/properties")
    const limit = main.getByRole("spinbutton", { name: "Max players", exact: true })
    await limit.fill("31")
    await main.getByRole("button", { name: "Save changes", exact: true }).first().click()
    await until(
      async () =>
        (await read(serverPath + "/properties")).entries.some((e) => e.key === "max-players" && e.value === "31"),
      "properties save"
    )
    await main.getByText("Unsaved changes", { exact: true }).waitFor({ state: "hidden" })
    await page.reload()
    await limit.waitFor()
    assert.equal(await limit.inputValue(), "31")
    console.log("Saved property and read it back from the API after reload")
    await page.goto(base + serverPath)
    const perform = async (action, state) => {
      const accepted = page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("/actions/" + action.toLowerCase())
      )
      await main.getByRole("button", { name: action, exact: true }).click()
      const response = await accepted
      assert.equal(response.status(), 202)
      const requestId = response.request().headers()["idempotency-key"]
      assert.ok(requestId)
      const job = await response.json()
      assert.equal((await read("/jobs/request/" + requestId)).id, job.id)
      await until(
        async () => {
          const current = await read("/jobs/" + job.id)
          assert.ok(
            ["Queued", "Running", "Completed"].includes(current.state),
            action + " failed · " + (current.errorCode ?? current.state)
          )
          return current.state === "Completed" && (await read(serverPath)).state === state
        },
        action + " completion",
        35_000
      )
      await main.getByText(action + " completed", { exact: true }).waitFor()
      assert.equal(await main.getByRole("link", { name: "View job" }).getAttribute("href"), "/activity?job=" + job.id)
    }
    await perform("Start", "Running")
    const field = main.getByRole("textbox", { name: "Console command" })
    await field.fill("say quiet-stream")
    await field.press("Enter")
    await until(
      async () =>
        (await read(serverPath + "/console?latest=true&limit=12")).some((e) =>
          JSON.stringify(e).includes("Received say quiet-stream")
        ),
      "console output"
    )
    await perform("Stop", "Stopped")
    console.log("Start, real console round trip, graceful Stop and durable job lookup passed")
    await page.goto(base + serverPath + "/backups")
    await button("Create backup").click()
    await button("Start backup").click()
    await until(
      async () =>
        (await read(serverPath + "/backups")).some((b) => b.state === "Completed" && b.available && b.verifiedAt),
      "verified archive",
      35_000
    )
    await main
      .getByRole("link", { name: /^Download / })
      .first()
      .waitFor()
    await page.goto(base + "/activity?view=jobs&server=" + id)
    await main.getByText("Backup", { exact: true }).first().waitFor()
    assert.deepEqual(errors, [])
    console.log("Backup review, verified local capture, download link and Activity passed")

    // Exercise the API and filesystem together on the disposable instance only.
    const backup = (await read(serverPath + "/backups")).find(
      (b) => b.state === "Completed" && b.available && b.verifiedAt
    )
    const tokenHeader = { "X-XSRF-TOKEN": (await read("/auth/antiforgery")).token }
    const note = serverPath + "/files/content?path=world-note.txt"
    const removeNote = serverPath + "/files?path=world-note.txt"
    const deletePreview = await read(serverPath + "/files/delete-preview?path=world-note.txt")
    const snapshot = await read(note)
    assert.equal(snapshot.content, "before backup")
    const writeId = randomUUID()
    const edit = await page.request.put(base + "/api/v1" + note, {
      headers: { ...tokenHeader, "X-McPanel-Write-Id": writeId },
      data: { content: "after backup", revision: snapshot.revision },
    })
    assert.equal(edit.status(), 204)
    await until(async () => (await read("/write-receipts/" + writeId)).status === 204, "file write acknowledgement")
    const deletion = await page.request.delete(base + "/api/v1" + removeNote, {
      headers: { ...tokenHeader, "X-File-Revision": deletePreview.revision },
    })
    assert.equal(deletion.status(), 409)
    assert.equal((await read(note)).content, "after backup")
    const restore = await page.request.post(base + "/api/v1" + serverPath + "/backups/" + backup.id + "/restore", {
      headers: { ...tokenHeader, "Idempotency-Key": randomUUID() },
    })
    assert.equal(restore.status(), 202)
    const restoreJob = await restore.json()
    await until(
      async () => {
        const job = await read("/jobs/" + restoreJob.id)
        assert.ok(["Queued", "Running", "Completed"].includes(job.state), "Restore failed")
        return job.state === "Completed"
      },
      "verified restore",
      35000
    )
    assert.equal((await read(note)).content, "before backup")
    assert.equal((await read(serverPath)).state, "Stopped")
    console.log("Write receipt, stale deletion guard and verified backup restore passed")

    // The host uses UTC, the browser uses Tokyo, and the schedule uses Los Angeles.
    // January 5 at 04:00 Pacific always maps to noon UTC in the winter fixture.
    const year = new Date().getUTCFullYear() + 1
    const wallTime = `${year}-01-05T04:00`
    const scheduledFor = Date.UTC(year, 0, 5, 12)
    const scheduleName = "January maintenance"
    await page.goto(base + serverPath + "/schedules")
    await main.getByRole("button", { name: "New schedule" }).first().click()
    const editor = page.getByRole("dialog", { name: "New schedule" })
    await editor.getByLabel("Name", { exact: true }).fill(scheduleName)
    const zone = editor.getByLabel("Time zone", { exact: true })
    assert.equal(await zone.inputValue(), "Asia/Tokyo")
    await zone.fill("America/Los_Angeles")
    await editor.getByRole("combobox", { name: "Frequency" }).click()
    await page.getByRole("option", { name: "Once", exact: true }).click()
    await editor.getByLabel("Run at", { exact: true }).fill(wallTime)
    const preview = editor.locator("time").first()
    await until(
      async () => (await preview.count()) && Date.parse(await preview.getAttribute("datetime")) === scheduledFor,
      "one-time preview in the schedule time zone"
    )
    await editor.getByRole("button", { name: "Save schedule" }).click()
    await editor.waitFor({ state: "hidden" })
    const schedules = await read(serverPath + "/schedules")
    const saved = schedules.find((s) => s.name === scheduleName)
    assert.equal(saved.timeZone, "America/Los_Angeles")
    assert.equal(Date.parse(saved.nextRunAt), scheduledFor)
    await page.reload()
    await button("Manage " + scheduleName).click()
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click()
    const reopened = page.getByRole("dialog", { name: "Edit schedule" })
    assert.equal(await reopened.getByLabel("Run at", { exact: true }).inputValue(), wallTime)
    assert.equal(await reopened.getByLabel("Time zone", { exact: true }).inputValue(), saved.timeZone)
    assert.deepEqual(errors, [])
    console.log("Tokyo browser and UTC host preserved 04:00 Los Angeles as 12:00 UTC across preview, save and edit")
    await page.close()
  })
} finally {
  for (const child of subprocesses.reverse()) {
    if (child.exitCode !== null || child.signalCode || !child.pid) continue
    const exited = once(child, "exit")
    child.kill("SIGTERM")
    const fallback = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        /* Already stopped. */
      }
    }, 8_000)
    await exited
    clearTimeout(fallback)
  }
  await rm(root, { recursive: true, force: true })
}
