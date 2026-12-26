import { useState } from "react"
import { Input, Select } from "@cloudflare/kumo"
import { ConfirmDialog } from "@/components/modal"
import { Section } from "@/components/section"
import { afterRemoval, matchingRoute, type RouteRule } from "@/lib/proxy-routing"

type Target = { id: string; name: string; address: string }
type RoutePlan = { backends: Target[]; order: string[]; rules: RouteRule[] }
export function RoutePreview({ backends, order, rules, lite = false }: RoutePlan & { lite?: boolean }) {
  const [sample, change] = useState("")
  if (!backends.length) return null
  const route = matchingRoute(sample, rules, lite ? [] : order)
  const targets = route.targets.map((id) => backends.find((backend) => backend.id === id))
  return (
    <Section
      title="Try a hostname"
      description="Preview this draft without contacting a server. DNS and network reachability are checked separately."
    >
      <div className="grid min-w-0 items-end gap-3 @lg/section:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Input
          label="Sample hostname"
          placeholder={rules[0]?.hostname || "play.example.com"}
          value={sample}
          onChange={(event) => change(event.target.value)}
          spellCheck={false}
          autoCapitalize="none"
        />
        <div role="status" className="grid min-w-0 gap-1 text-sm [overflow-wrap:anywhere]">
          {!sample.trim() ? (
            <p className="text-kumo-subtle">
              {lite ? "Lite uses explicit hostname matches." : "Type the name a player will use to join."}
            </p>
          ) : !route.valid ? (
            "Use a hostname without a port or path."
          ) : route.ambiguous ? (
            "More than one route uses this hostname."
          ) : !targets.length ? (
            "No matching route in this draft."
          ) : (
            <>
              <p className="text-kumo-subtle">{route.exact ? "Hostname match" : "Default connection order"}</p>
              <ol>
                {targets.map((item, index) => (
                  <li key={index}>
                    {index + 1}. {item ? `${item.name} · ${item.address}` : "Missing backend"}
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      </div>
    </Section>
  )
}

export function RemoveBackend({
  plan,
  itemId,
  players,
  choose,
  close,
  note,
  revisionChanged,
}: {
  plan: RoutePlan
  itemId: string
  players?: number | null
  choose: (replacement?: string) => void
  close: () => void
  note?: string
  revisionChanged: boolean
}) {
  const item = plan.backends.find((target) => target.id === itemId)
  const remaining = plan.backends.filter((target) => target.id !== itemId)
  const required = plan.order[0] === itemId && !!remaining.length
  const [choice, setChoice] = useState("")
  const selected = required && remaining.some((target) => target.id === choice) ? choice : undefined
  const affected = plan.rules.filter((rule) => rule.servers.includes(itemId))
  const named = (ids: string[]) =>
    ids.map((id) => plan.backends.find((target) => target.id === id)?.name ?? id).join(" → ") || "None"
  const next = afterRemoval(plan.order, itemId, selected)
  return (
    <ConfirmDialog
      open={!!itemId}
      title={`Remove ${item?.name || "backend"}?`}
      description="This removes a route from the draft. The backend and its files stay in place. Save to apply the routing change."
      onOpenChange={(open) => {
        if (!open) {
          setChoice("")
          close()
        }
      }}
      tone="danger"
      confirmLabel="Remove from draft"
      disabled={!item || revisionChanged || (required && !selected)}
      onConfirm={() => choose(selected)}
    >
      <div className="grid min-w-0 gap-3 text-sm [overflow-wrap:anywhere]">
        {revisionChanged && <p role="alert">The routes changed. Close this review and check the new list.</p>}
        <p>
          {players == null ? "Current connections are unknown." : `${players} active proxy connection(s).`} Players
          using this route may need to reconnect.
        </p>
        {!remaining.length ? (
          <p role="alert">
            This is the last backend. Players will have no destination. Add a replacement before saving.
          </p>
        ) : (
          required && (
            <Select
              className="w-full"
              label="Replacement default"
              placeholder="Choose the next default"
              items={remaining.map((target) => ({ value: target.id, label: target.name }))}
              value={selected ?? ""}
              onValueChange={(value) => setChoice(value ?? "")}
            />
          )
        )}
        <p>
          Connection order · {named(plan.order)} → {required && !selected ? "Choose a default" : named(next)}
        </p>
        {affected.length ? (
          <div>
            <p className="font-medium">Affected hostnames</p>
            <ul className="list-inside list-disc">
              {affected.map(({ hostname, servers }, index) => {
                const targets = servers.filter((id) => id !== itemId)
                return (
                  <li key={index}>
                    {hostname} · {targets.length ? `will use ${named(targets)}` : "dedicated rule removed"}
                  </li>
                )
              })}
            </ul>
          </div>
        ) : (
          <p>No dedicated hostname uses this backend.</p>
        )}
        {note && <p>{note}</p>}
      </div>
    </ConfirmDialog>
  )
}
