import { useState } from "react"
import { Button, Input } from "@cloudflare/kumo"

export type TextSnapshot = { content: string; revision?: string; encoding?: string }
export function FileConflict({
  path,
  latest,
  draft,
  reload,
  reapply,
  copy,
  pending,
}: {
  path: string
  latest: TextSnapshot
  draft: string
  reload: () => void
  reapply: () => void
  copy: (name: string) => void
  pending: boolean
}) {
  const [name, setName] = useState((path.split("/").at(-1) ?? "draft") + ".copy")
  const disk = latest.content.split("\n"),
    local = draft.split("\n")
  const differences = []
  for (let i = 0; i < Math.max(disk.length, local.length) && differences.length < 50; i++) {
    if (disk[i] !== local[i]) differences.push({ line: i + 1, server: disk[i], local: local[i] })
  }
  return (
    <div className="flex max-h-[34vh] shrink-0 flex-col gap-2 overflow-auto rounded-md bg-kumo-elevated p-3">
      <p role="alert" className="font-medium">
        The file changed on the server. Your draft is still here.
      </p>
      <details>
        <summary className="cursor-pointer text-sm">Compare by line · first 50 differences</summary>
        {differences.length === 0 && <p className="text-sm">No text differences.</p>}
        {differences.map((item) => (
          <div key={item.line} className="grid gap-2 border-b border-kumo-line py-2 text-sm sm:grid-cols-2">
            <div>
              Server · {item.line}
              <pre className="wrap-anywhere whitespace-pre-wrap">{item.server ?? "—"}</pre>
            </div>
            <div>
              Draft · {item.line}
              <pre className="wrap-anywhere whitespace-pre-wrap">{item.local ?? "—"}</pre>
            </div>
          </div>
        ))}
      </details>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={pending} onClick={reload}>
          Reload server version
        </Button>
        <Button size="sm" disabled={pending} onClick={reapply}>
          Keep draft on new revision
        </Button>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Input label="Copy name" value={name} onChange={(event) => setName(event.target.value)} />
        <Button
          size="sm"
          disabled={pending || !name.trim() || /[/\\]/.test(name) || [".", ".."].includes(name.trim())}
          onClick={() => copy(name.trim())}
        >
          Save a copy
        </Button>
      </div>
    </div>
  )
}
