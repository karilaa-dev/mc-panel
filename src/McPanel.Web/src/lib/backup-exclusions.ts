export const MAX_BACKUP_EXCLUSIONS = 64

/** Highlight paths that can leave a restored world out of step with a server. */
export function criticalExclusions(paths:string[]){
  return paths.filter(path=>/^(?:world[^/]*|playerdata|region|config|plugins|mods|libraries|server\.properties|velocity\.toml|ops\.json|whitelist\.json|[^/]+\.jar)(?:\/|$)/i.test(path))
}

export type PathExclusionState =
  | { kind: "direct" }
  | { kind: "inherited"; ancestor: string }
  | { kind: "partial"; nested: string[] }
  | { kind: "none" }

/** Code-point comparison matching the API's `StringComparer.Ordinal` ordering. */
export function compareOrdinal(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** True when `path` is strictly inside `ancestor` on a slash boundary. */
export function isWithinExcludedPath(path: string, ancestor: string): boolean {
  return path.length > ancestor.length && path[ancestor.length] === "/" && path.startsWith(ancestor)
}

/** Deduplicates, collapses paths already covered by an excluded parent folder, and sorts ordinally. */
export function normalizeExcludedPaths(paths: readonly string[]): string[] {
  const unique = Array.from(new Set(paths))
  unique.sort(compareOrdinal)
  return unique.filter((path) => !unique.some((other) => isWithinExcludedPath(path, other)))
}

/** The settings API trims whitespace. A browsed path must refer to the exact entry. */
export function backupExclusionPathError(path: string): string | undefined {
  if (/^\p{White_Space}|\p{White_Space}$/u.test(path)) {
    return "This path starts or ends with whitespace. Rename it before excluding it."
  }
}

/** Returns the excluded ancestor folder covering `target`, if any. */
export function findCoveringAncestor(excluded: readonly string[], target: string): string | undefined {
  return excluded.find((path) => isWithinExcludedPath(target, path))
}

/** Returns all excluded paths strictly inside `folder`, sorted ordinally. */
export function nestedExcludedPaths(excluded: readonly string[], folder: string): string[] {
  return excluded.filter((path) => isWithinExcludedPath(path, folder)).sort(compareOrdinal)
}

/** Resolves how `target` relates to the current list of excluded paths. */
export function exclusionState(
  excluded: readonly string[],
  target: string,
  isDirectory: boolean,
): PathExclusionState {
  if (excluded.includes(target)) return { kind: "direct" }
  const ancestor = findCoveringAncestor(excluded, target)
  if (ancestor) return { kind: "inherited", ancestor }
  if (isDirectory) {
    const nested = nestedExcludedPaths(excluded, target)
    if (nested.length > 0) return { kind: "partial", nested }
  }
  return { kind: "none" }
}

/** Toggles a direct exclusion. Inherited entries stay unchanged until their ancestor is removed. */
export function toggleExcludedPath(excluded: readonly string[], target: string): string[] {
  const normalized = normalizeExcludedPaths(excluded)
  if (normalized.includes(target)) return normalized.filter((path) => path !== target)
  if (findCoveringAncestor(normalized, target)) return normalized
  return normalizeExcludedPaths([...normalized, target])
}

/** Removes an exact excluded path. */
export function removeExcludedPath(excluded: readonly string[], target: string): string[] {
  return normalizeExcludedPaths(excluded).filter((path) => path !== target)
}

/** True when two exclusion lists represent the same normalized set. */
export function sameExcludedPaths(left: readonly string[], right: readonly string[]): boolean {
  const a = normalizeExcludedPaths(left)
  const b = normalizeExcludedPaths(right)
  return a.length === b.length && a.every((value, index) => value === b[index])
}
