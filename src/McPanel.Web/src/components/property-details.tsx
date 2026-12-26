import { useState } from "react"
import { Button } from "@cloudflare/kumo"
import { parseMotd } from "@/lib/motd"
import type { ServerPropertyDto } from "@/lib/contracts"

type Fields = Record<string, string>
export function MotdPreview({ value }: { value: string }) {
  const parsed = parseMotd(value.replaceAll("\\n", "\n"))
  return (
    <div className="mt-2 flex flex-col gap-1">
      <p className="text-sm text-kumo-subtle">Player list preview</p>
      <div className="rounded-md bg-slate-950 p-3 font-mono text-sm wrap-anywhere whitespace-pre-wrap">
        {parsed.lines.map((line, index) => (
          <div key={index} className="min-h-5">
            {line.map((s, i) => (
              <span
                key={i}
                style={{
                  color: s.color,
                  fontWeight: s.bold ? 700 : 400,
                  fontStyle: s.italic ? "italic" : "normal",
                  textDecoration: [s.underlined && "underline", s.strikethrough && "line-through"]
                    .filter(Boolean)
                    .join(" "),
                }}
              >
                {s.obfuscated ? "•".repeat(s.text.length) : s.text}
              </span>
            ))}
          </div>
        ))}
      </div>
      {parsed.jsonError && <p className="text-sm text-kumo-warning">Invalid JSON. Showing plain text.</p>}
    </div>
  )
}

export function PropertyConflict({
  latest,
  baseline,
  draft,
  entries,
  onMerge,
  onReload,
}: {
  latest: Fields
  baseline: Fields
  draft: Fields
  entries: ServerPropertyDto[]
  onMerge: (merged: Fields) => void
  onReload: () => void
}) {
  const [choices, setChoices] = useState<Record<string, "server" | "draft">>({})
  const changed = entries.filter((e) => draft[e.key] !== baseline[e.key])
  const conflicts = changed.filter((e) => baseline[e.key] !== latest[e.key] && draft[e.key] !== latest[e.key])
  function merge() {
    const next = { ...latest }
    for (const { key } of changed) if (choices[key] !== "server") next[key] = draft[key]
    onMerge(next)
  }
  return (
    <div role="alert" className="flex flex-col gap-3 rounded-lg bg-kumo-base p-4 ring ring-kumo-warning">
      <h3 className="font-medium">Properties changed on the server</h3>
      <p className="text-sm">
        Unedited keys will use the latest values. Choose how to handle keys that changed in both places.
      </p>
      {conflicts.map(({ key, sensitive }) => (
        <fieldset key={key} className="flex flex-wrap items-start gap-3 text-sm wrap-anywhere">
          <legend>
            {key} · Original {sensitive ? "••••" : (baseline[key] ?? "(missing)")}
          </legend>
          {(["server", "draft"] as const).map((source) => (
            <label key={source} className="flex min-w-0 cursor-pointer items-center gap-2">
              <input
                type="radio"
                name={key}
                checked={choices[key] === source}
                onChange={() => setChoices((current) => ({ ...current, [key]: source }))}
              />
              <span>
                {source === "server" ? "Server" : "My draft"} ·{" "}
                {sensitive ? "••••" : ((source === "server" ? latest[key] : draft[key]) ?? "(missing)")}
              </span>
            </label>
          ))}
        </fieldset>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button onClick={merge} disabled={conflicts.some((e) => !choices[e.key])}>
          Reapply draft
        </Button>
        <Button onClick={onReload}>Discard and reload</Button>
      </div>
    </div>
  )
}
