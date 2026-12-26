import { useState, type SetStateAction } from "react"

/** Clean forms follow new query data. Dirty forms keep their own base until explicitly reconciled. */
export function useRevisionDraft<T extends object>(latest: T, restored?: { base: T; value: T }) {
  const [draft, setDraft] = useState<{ base: T; value: T } | undefined>(restored)
  const value = draft?.value ?? latest
  const base = draft?.base ?? latest
  const changed = (Object.keys(value) as (keyof T)[]).filter(
    (k) => JSON.stringify(value[k]) !== JSON.stringify(base[k])
  )
  const stale = !!changed.length && JSON.stringify(base) !== JSON.stringify(latest)
  const collisions = stale
    ? changed.filter(
        (k) =>
          JSON.stringify(base[k]) !== JSON.stringify(latest[k]) &&
          JSON.stringify(value[k]) !== JSON.stringify(latest[k])
      )
    : []
  const edit = (change: SetStateAction<T>) =>
    setDraft((current) => {
      const next = typeof change === "function" ? (change as (before: T) => T)(current?.value ?? latest) : change
      const previous = current?.base ?? latest
      return JSON.stringify(previous) === JSON.stringify(next) ? undefined : { base: previous, value: next }
    })
  const reapply = () => {
    const merged = { ...latest }
    for (const key of changed) merged[key] = value[key]
    setDraft(JSON.stringify(latest) === JSON.stringify(merged) ? undefined : { base: latest, value: merged })
  }
  return {
    value,
    base,
    edit,
    dirty: changed.length > 0,
    changed,
    stale,
    collisions,
    reapply,
    discard: () => setDraft(undefined),
  }
}
