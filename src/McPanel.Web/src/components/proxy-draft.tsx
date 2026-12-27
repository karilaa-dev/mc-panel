import { Button } from "@cloudflare/kumo"
import { DraftGuard } from "./draft-guard"
import { Section } from "./section"
import type { ProxyConflict } from "@/hooks/use-proxy-draft"

function describe(key: string, value: unknown) {
  if (value == null || value === "") return "Unset"
  if (key === "classic.bedrockConfigOverridesJson" || key === "classic.bedrockManagedExtraArguments")
    return "Private value · review in Compatibility"
  if (key === "classic.favicon") return "Image or path · review in Server list"
  if (key === "routes" && typeof value === "object") return JSON.stringify(value, null, 2)
  return Array.isArray(value) ? value.join(", ") || "None" : String(value)
}
function field(key: string) {
  if (key === "routes") return "Backends, hostnames and connection order"
  const label = key.replace("classic.", "").replace(/[A-Z]/g, (c) => " " + c.toLowerCase())
  return label[0].toUpperCase() + label.slice(1)
}

export function ProxyDraft({
  draft,
  adding = false,
  allowSamePage = false,
}: {
  draft: {
    dirty: boolean
    conflicts: ProxyConflict[]
    resolve: (key: string, mine: boolean) => void
    reset: () => void
  }
  adding?: boolean
  allowSamePage?: boolean
}) {
  return (
    <>
      {(draft.dirty || adding) && <DraftGuard allowSamePage={allowSamePage} />}
      {draft.conflicts.length > 0 ? (
        <Section
          title="Saved configuration changed"
          description="Another edit overlaps this draft. Compare each change before saving. Other settings have been refreshed."
          actions={
            <Button size="sm" onClick={draft.reset}>
              Reload saved configuration
            </Button>
          }
        >
          <p role="alert" className="text-sm text-kumo-danger">
            Resolve {draft.conflicts.length} conflicting {draft.conflicts.length === 1 ? "change" : "changes"}.
            Reloading discards the entire draft.
          </p>
          {draft.conflicts.map(({ key, previous, mine, saved }) => (
            <fieldset key={key} className="grid min-w-0 gap-3 text-sm">
              <legend className="mb-2 font-medium">{field(key)}</legend>
              <dl className="grid min-w-0 gap-2 @2xl/section:grid-cols-3">
                {Object.entries({ Previous: previous, Saved: saved, Draft: mine }).map(([name, value]) => (
                  <div key={name} className="min-w-0 rounded-md bg-kumo-elevated p-3">
                    <dt className="text-kumo-subtle">{name}</dt>
                    <dd className="mt-1 max-h-44 overflow-auto font-mono text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
                      {describe(key, value)}
                    </dd>
                  </div>
                ))}
              </dl>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => draft.resolve(key, false)}>
                  Use saved value
                </Button>
                <Button size="sm" onClick={() => draft.resolve(key, true)}>
                  Keep my edit
                </Button>
              </div>
            </fieldset>
          ))}
        </Section>
      ) : (
        draft.dirty && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span role="status" className="text-kumo-subtle">
              Unsaved changes
            </span>
            <Button variant="ghost" size="sm" onClick={draft.reset}>
              Discard draft
            </Button>
          </div>
        )
      )}
    </>
  )
}
