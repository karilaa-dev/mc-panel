import type { CatalogDto, JavaRuntimeDto, ServerKind } from "@/lib/contracts"

export function recommendedJavaMajor(version: string, kind?: ServerKind, velocityJava?: Record<string, number> | null) {
  // Velocity versions are not Minecraft versions; Fill publishes each one's minimum Java.
  if (kind === "Velocity") return velocityJava?.[version] ?? 17
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version)
  if (!match) return 21
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3] ?? 0)
  if (major >= 26) return 25
  if (kind === "Paper") {
    if (minor >= 20) return 21
    if (minor >= 17) return 17
    if (minor === 16 && patch >= 5) return 16
    if (minor >= 12) return 11
    return 8
  }
  if (minor > 20 || (minor === 20 && patch >= 5)) return 21
  if (minor >= 18) return 17
  if (minor >= 17) return 16
  return 8
}

export function catalogVersions(catalog: CatalogDto | undefined, kind: ServerKind) {
  if (!catalog || kind === "Gate" || kind === "CustomJar") return []
  if (kind === "Velocity") return catalog.velocity ?? []
  if (kind === "NeoForge") return catalog.neoForge
  return catalog[kind.toLowerCase() as "vanilla" | "paper" | "fabric" | "forge"]
}

export function catalogBuilds(catalog: CatalogDto | undefined, kind: ServerKind, version: string, experimental = true) {
  const builds = kind === "Paper" ? (catalog?.paperBuilds[version] ?? [])
    : kind === "Velocity" ? (catalog?.velocityBuilds?.[version] ?? []) : []
  return experimental ? builds : builds.filter((build) => !build.experimental)
}

export function catalogLoaderBuilds(catalog: CatalogDto | undefined, kind: ServerKind, version: string, experimental = true) {
  const builds = kind === "Forge" ? (catalog?.forgeBuilds[version] ?? [])
    : kind === "NeoForge" ? (catalog?.neoForgeBuilds[version] ?? []) : []
  return experimental ? builds : builds.filter((build) => !build.experimental)
}

export function compatibleJavaRuntimes(runtimes: JavaRuntimeDto[], kind: ServerKind, requiredJava: number) {
  return runtimes.filter((runtime) => runtime.available !== false && (kind === "Forge" && requiredJava === 8
    ? runtime.major === 8 : runtime.major >= requiredJava))
}

export function pickOrFirst<T>(items: readonly T[], selected: string, getKey: (item: T) => string) {
  return items.some((item) => getKey(item) === selected) ? selected : (items[0] ? getKey(items[0]) : "")
}
