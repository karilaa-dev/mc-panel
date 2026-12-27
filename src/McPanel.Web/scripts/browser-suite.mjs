// Exercise the built SPA against isolated API fixtures. No installed panel or credentials required.
import { spawn } from "node:child_process"
import { access, mkdir, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { preview } from "vite"
import { createEvidenceDir } from "./browser-harness.mjs"

const root = resolve(import.meta.dirname, "..")
const selected = process.argv.slice(2)
const scripts = (await readdir(import.meta.dirname))
  .filter((file) => /^check-.*\.mjs$/.test(file))
  .map((file) => file.slice(6, -4))
  .sort()
for (const name of selected) if (!scripts.includes(name)) throw new Error(`Use one of ${scripts.join(", ")}`)
const suite = selected.length ? selected : scripts
const evidence = resolve(await createEvidenceDir("mcpanel-browser-"))
await mkdir(evidence, { recursive: true })
let server
let url = process.env.MCPANEL_WEB_URL
if (!url) {
  const outDir = resolve(root, process.env.MCPANEL_WEB_DIST || "dist")
  await access(join(outDir, "index.html")).catch(() => {
    throw new Error("Run npm run build before the browser suite.")
  })
  server = await preview({
    configFile: false,
    root,
    build: { outDir },
    preview: { host: "127.0.0.1", port: 0, open: false },
  })
  url = `http://127.0.0.1:${server.httpServer.address().port}`
}
const failures = []
try {
  for (const script of suite) {
    console.log(`\nRunning ${script}`)
    const code = await new Promise((done, reject) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, `check-${script}.mjs`)], {
        cwd: root,
        stdio: "inherit",
        env: { ...process.env, MCPANEL_WEB_URL: url, MCPANEL_EVIDENCE_DIR: evidence },
      })
      child.once("error", reject)
      child.once("exit", done)
    })
    if (code !== 0) failures.push(script)
  }
} finally {
  await server?.close()
}
console.log(`\n${suite.length - failures.length}/${suite.length} browser checks passed. Evidence in ${evidence}`)
if (failures.length) {
  console.error(`Failed checks · ${failures.join(", ")}`)
  process.exitCode = 1
}
