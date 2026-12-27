import { useState, type SetStateAction } from "react"
import type { GateConfigurationWriteDto, UpdateVelocityConfigurationRequest } from "@/lib/contracts"

type ProxyConfig = GateConfigurationWriteDto | UpdateVelocityConfigurationRequest
const routes = [
  "backendServerIds",
  "externalBackends",
  "backendHostnames",
  "defaultServerId",
  "defaultExternalBackendId",
  "servers",
  "try",
  "forcedHosts",
]
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Keep the IDs, defaults and paths through a route graph together. Combining one writer’s
// server renames with another writer’s references can otherwise send players to the wrong host.
function fields(value: ProxyConfig) {
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === "classic")
      for (const [field, fieldValue] of Object.entries(item)) result[`classic.${field}`] = fieldValue
    else if (key !== "expectedRevision" && !routes.includes(key)) result[key] = item
  }
  result.routes = Object.fromEntries(routes.filter((key) => key in value).map((key) => [key, Reflect.get(value, key)]))
  return result
}

function apply<T extends ProxyConfig>(base: T, values: Record<string, unknown>): T {
  const root = { ...base }
  if ("classic" in root) root.classic = { ...root.classic }
  for (const [key, value] of Object.entries(values)) {
    if (key === "routes") Object.assign(root, value)
    else if (key.startsWith("classic.") && "classic" in root) Reflect.set(root.classic, key.slice(8), value)
    else Reflect.set(root, key, value)
  }
  return root
}

type State<T> = { base: T; draft: T; seen: string; overlaps: Record<string, unknown> }
const start = <T extends ProxyConfig>(base: T): State<T> => ({
  base,
  draft: base,
  seen: base.expectedRevision,
  overlaps: {},
})

function merge<T extends ProxyConfig>(state: State<T>, next: T, afterSave = false): State<T> {
  const previous = fields(state.base),
    edits = fields(state.draft),
    saved = fields(next)
  const keep: Record<string, unknown> = {},
    overlaps: Record<string, unknown> = {}
  for (const key of Object.keys(edits)) {
    if (same(edits[key], previous[key]) || same(edits[key], saved[key])) continue
    keep[key] = edits[key]
    if (!afterSave && (key in state.overlaps || !same(previous[key], saved[key])))
      overlaps[key] = key in state.overlaps ? state.overlaps[key] : previous[key]
  }
  return { base: next, draft: apply(next, keep), overlaps, seen: afterSave ? state.seen : next.expectedRevision }
}

export type ProxyConflict = { key: string; previous: unknown; mine: unknown; saved: unknown }
export function useProxyDraft<T extends ProxyConfig>(incoming: T) {
  const [state, set] = useState(() => start(incoming))
  if (state.seen !== incoming.expectedRevision) set(merge(state, incoming))
  const edits = fields(state.draft),
    saved = fields(state.base)
  const changes = Object.keys(edits).filter((key) => !same(saved[key], edits[key]))
  const conflicts = changes
    .filter((key) => key in state.overlaps)
    .map((key) => ({
      key,
      previous: state.overlaps[key],
      mine: edits[key],
      saved: saved[key],
    }))
  function setDraft(update: SetStateAction<T>) {
    set((current) => {
      const draft = typeof update === "function" ? update(current.draft) : update
      const overlaps = { ...current.overlaps }
      if (Object.keys(overlaps).length) {
        const baseline = fields(current.base),
          next = fields(draft)
        for (const key of Object.keys(overlaps)) if (same(baseline[key], next[key])) delete overlaps[key]
      }
      return { ...current, draft, overlaps }
    })
  }
  // Only edits made after clicking Save survive our own response. Cancel any pending
  // read before updating the query cache so an older response cannot undo this commit.
  function commit(submitted: T, actual: T) {
    set((current) => merge({ ...current, base: submitted }, actual, true))
  }
  function resolve(key: string, keepMine: boolean) {
    set((current) => {
      const overlaps = { ...current.overlaps }
      delete overlaps[key]
      return {
        ...current,
        overlaps,
        draft: keepMine ? current.draft : apply(current.draft, { [key]: fields(current.base)[key] }),
      }
    })
  }
  function reset() {
    set((current) => ({ ...current, draft: current.base, overlaps: {} }))
  }
  return {
    draft: state.draft,
    base: state.base,
    changes,
    dirty: changes.length > 0,
    conflicts,
    setDraft,
    commit,
    resolve,
    reset,
  }
}
