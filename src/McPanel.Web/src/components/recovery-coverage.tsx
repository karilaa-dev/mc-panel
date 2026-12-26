import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Badge, Button } from "@cloudflare/kumo"
import { api } from "@/lib/api"
import { formatDate } from "@/lib/format"
import { QueryFeedback, Skeleton } from "./feedback"
import { Section, DetailList } from "./section"

const recipes = [
  [
    "Panel backup",
    "Settings, administrator, shared icons and keys",
    "Use the release binary with --mcpanel-restore-bundle BUNDLE NEW_DATA NEW_CONFIG. Keep the panel stopped. Both directories must be new.",
  ],
  [
    "Instance export",
    "Worlds, saved player data, software, schedules and selected Gate relationships",
    "Verify the export first. With the restored panel stopped, run the release binary against its data and config paths with --mcpanel-import-export ARCHIVE. Import rejects conflicting IDs, names or ports.",
  ],
  [
    "Server export",
    "One instance, including paths excluded from normal backups, plus launch settings",
    "Use the same offline import command. Recreate schedules and reconnect proxies. Inventory backup history and other archives are separate.",
  ],
  [
    "Server backup",
    "Instance files and recorded software settings, except skipped paths",
    "On its original Backups page, stop that server and review Restore. The preview names files that keep their current contents. The panel takes a safety backup.",
  ],
  [
    "Inventory backup",
    "A player’s inventory and Ender Chest",
    "Open Players, then Inventory. Compare a snapshot. Restore only while that player is offline. Player position and health are separate.",
  ],
  [
    "Standalone server",
    "An unpacked Minecraft directory or raw ZIP, tar, tar.gz or tgz",
    "Use import-server for an unmanaged regular server. The archive must have server.properties and its launch target at the expected paths. A panel export has a manifest and uses the offline import command instead.",
  ],
]

function ImportResult({ raw }: { raw: string }) {
  if (!raw.trim()) return null
  let result: unknown
  try {
    result = JSON.parse(raw)
  } catch {
    result = null
  }
  if (!result || typeof result !== "object" || !("ok" in result))
    return (
      <p role="alert" className="text-kumo-danger">
        Paste the JSON output from an import dry run.
      </p>
    )
  if (result.ok === false && "message" in result && typeof result.message === "string")
    return (
      <p role="alert" className="wrap-anywhere text-kumo-danger">
        {result.message}
      </p>
    )
  if (
    result.ok !== true ||
    !("dryRun" in result) ||
    result.dryRun !== true ||
    !("resolved" in result) ||
    !result.resolved ||
    typeof result.resolved !== "object"
  )
    return (
      <p role="alert" className="text-kumo-danger">
        This is not a completed dry run. Check the command and paste its full JSON output.
      </p>
    )
  const value = result.resolved as Record<string, unknown>
  const field = (name: string) => {
    const text = value[name]
    return typeof text === "string" || typeof text === "number" ? String(text) : "Unknown"
  }
  return (
    <div className="flex flex-col gap-2">
      <p role="status">
        Imported validation report · {field("name")} · {field("kind")} {field("version")}
      </p>
      <DetailList
        className="grid-cols-2"
        items={[
          { label: "Port", value: field("port") },
          { label: "Heap", value: `${field("memoryMb")} MiB` },
          { label: "Java / required", value: `${field("javaMajor")} / ${field("requiredJavaMajor")}` },
          { label: "Launch target", value: field("launchTarget"), mono: true },
        ]}
      />
      {"warnings" in result &&
        Array.isArray(result.warnings) &&
        result.warnings.map(
          (warning, i) =>
            typeof warning === "string" && (
              <p key={i} className="wrap-anywhere">
                {warning}
              </p>
            )
        )}
    </div>
  )
}

export function RecoveryCoverage() {
  const [raw, setRaw] = useState("")
  const servers = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const recovery = useQuery({ queryKey: ["recovery"], queryFn: api.recovery })
  const catalog = useQuery({ queryKey: ["exports"], queryFn: api.exports })
  const available = catalog.data?.filter((item) => item.size != null) ?? []
  const coverage = new Set(available.flatMap((file) => file.serverIds))
  const missing = servers.data?.filter((s) => !coverage.has(s.id)) ?? []
  const current = servers.data?.map((s) => s.id) ?? []
  const singleSet = available.find(
    (file) => file.type === "InstancesExport" && current.every((id) => file.serverIds.includes(id))
  )
  const local = recovery.data?.points.find((point) => point.available !== false)
  const checked = recovery.data?.lastVerifiedAt
  return (
    <Section
      title="Recovery checklist"
      description="Coverage uses the panel’s catalog. Verify archives and test a restore on an isolated host before relying on them."
    >
      <QueryFeedback query={servers} />
      <QueryFeedback query={recovery} />
      <QueryFeedback query={catalog} />
      {servers.isLoading || recovery.isLoading || catalog.isLoading ? (
        <Skeleton className="h-28" />
      ) : (
        !servers.isError &&
        !recovery.isError &&
        !catalog.isError && (
          <ul className="grid gap-3 text-sm @2xl/section:grid-cols-2">
            <li>
              <Badge variant={local ? "success" : "outline"}>Panel settings</Badge>{" "}
              {local ? `Captured ${formatDate(local.createdAt)}` : "Create a local panel backup"}
            </li>
            <li className="wrap-anywhere">
              <Badge variant={!missing.length && current.length ? "success" : "outline"}>Instance files</Badge>{" "}
              {!current.length
                ? "No instances"
                : missing.length
                  ? `Missing exports · ${missing.map((s) => s.name).join(", ")}`
                  : "Every instance appears in an export. Check capture dates."}
            </li>
            <li>
              <Badge variant={singleSet ? "success" : "outline"}>Proxy relationships</Badge>{" "}
              {singleSet
                ? `All instances in one export · ${formatDate(singleSet.createdAt)}. Check routing after import.`
                : "Include proxies with their backends in one instance export."}
            </li>
            <li>
              <Badge variant="outline">Player inventories</Badge> Current saved data travels with worlds. Keep inventory
              history separately.
            </li>
            <li>
              <Badge variant={checked ? "success" : "outline"}>Off-host copies</Badge>{" "}
              {checked
                ? `Panel settings verified ${formatDate(checked)}.`
                : "No verified remote panel backup recorded."}{" "}
              Store and verify separate instance exports off-host.
            </li>
            <li>
              <Badge variant="outline">Archive checks</Badge> {available.filter((record) => record.verifiedAt).length}{" "}
              of {available.length} local exports verified. Recheck after moving files.
            </li>
          </ul>
        )
      )}
      <details className="border-t border-kumo-line pt-3 text-sm">
        <summary className="cursor-pointer font-medium">Match an archive to its restore or import workflow</summary>
        <dl className="grid gap-3 pt-3">
          {recipes.map(([title, contents, workflow]) => (
            <div key={title} className="grid gap-1">
              <dt className="font-medium">
                {title} · {contents}
              </dt>
              <dd className="wrap-anywhere text-kumo-subtle">{workflow}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-3">
          After import, verify Java, heap size, ports, launch target, world and player data, Gate defaults, Velocity
          forwarding and secrets. Review schedules, crash recovery and start on boot before enabling them.
        </p>
      </details>
      <details className="border-t border-kumo-line pt-3 text-sm">
        <summary className="cursor-pointer font-medium">Inspect a standalone import dry run</summary>
        <div className="mt-3 grid gap-3">
          <p>
            Run <code>mcpanel import-server SOURCE --dry-run</code> on the host. For JSON, supply the required options
            and add <code>--json</code>, which disables prompts. If the files have a wrapper folder, extract the archive
            and use the folder containing server.properties.
          </p>
          <p>A real import briefly pauses the web panel. This viewer only reads pasted results in this tab.</p>
          <label htmlFor="dry-run-result">Dry-run JSON</label>
          <textarea
            id="dry-run-result"
            className="min-h-28 rounded-lg bg-kumo-base p-2 font-mono ring ring-kumo-line"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            maxLength={65536}
            spellCheck={false}
          />
          {raw && (
            <Button size="sm" className="justify-self-start" onClick={() => setRaw("")}>
              Clear report
            </Button>
          )}
          <ImportResult raw={raw} />
        </div>
      </details>
    </Section>
  )
}
