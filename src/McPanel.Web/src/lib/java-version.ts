import type { CatalogDto, JavaRuntimeDto, ServerKind } from "@/lib/contracts"

export function recommendedJavaMajor(
  version: string,
  kind?: ServerKind,
  velocityJava?: Record<string, number> | null
) {
  if (kind === "Calcite") return 0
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
  if (kind === "Calcite") return catalog.calcite ?? []
  if (kind === "Velocity") return catalog.velocity ?? []
  if (kind === "NeoForge") return catalog.neoForge
  return catalog[kind.toLowerCase() as "vanilla" | "paper" | "fabric" | "forge"]
}

export type BuildSelection = { build?: string; loaderVersion?: string; installerVersion?: string }
type BuildField = {
  key: keyof BuildSelection
  label: string
  placeholder?: string
  choices: { value: string; label: string }[]
}

// Select only the active distribution's fields. The UI and request use the same resolved values.
export function resolveBuild(
  catalog: CatalogDto | undefined,
  kind: ServerKind,
  version: string,
  selected: BuildSelection,
  { creating = false, experimental = true } = {}
) {
  const fields: BuildField[] = []
  const channel = (value: string, item: { channel: string; experimental: boolean }) => ({
    value,
    label: `${value} · ${item.channel}${creating && item.experimental ? " (experimental)" : ""}`,
  })
  const visible = (item: { experimental: boolean }) => experimental || !item.experimental

  if (kind === "Paper" || kind === "Velocity" || kind === "Calcite") {
    const builds = kind === "Calcite" ? catalog?.calciteBuilds?.[version]
      : kind === "Paper" ? catalog?.paperBuilds[version] : catalog?.velocityBuilds?.[version]
    const choices = (builds ?? []).filter(visible).map((item) => channel(item.id, item))
    fields.push({ key: "build", label: `${kind} build`, choices })
  } else if (kind === "Forge" || kind === "NeoForge") {
    const loaders = kind === "Forge" ? catalog?.forgeBuilds[version] : catalog?.neoForgeBuilds[version]
    fields.push({
      key: "loaderVersion",
      label: `${kind} ${creating ? "version" : "loader"}`,
      placeholder: creating ? `Choose ${kind} version` : undefined,
      choices: (loaders ?? []).filter(visible).map((item) => channel(item.version, item)),
    })
  } else if (kind === "Fabric") {
    const choices = (items: CatalogDto["fabricLoaders"] = []) =>
      items
        .filter((item) => experimental || item.stable)
        .map((item) => ({
          value: item.version,
          label: item.version + (creating && !item.stable ? " (unstable)" : ""),
        }))
    fields.push(
      {
        key: "loaderVersion",
        label: "Fabric loader",
        choices: choices(catalog?.fabricLoaders),
        placeholder: creating ? "Choose loader" : undefined,
      },
      {
        key: "installerVersion",
        label: "Fabric installer",
        choices: choices(catalog?.fabricInstallers),
        placeholder: creating ? "Choose installer" : undefined,
      }
    )
  }

  const values: BuildSelection = {}
  let stale = false
  let ready = true
  for (const { key, choices } of fields) {
    const value = pickOrFirst(choices, selected[key], (item) => item.value)
    if (selected[key] && selected[key] !== value) stale = true
    // Paper and Velocity can resolve a default build when the catalog lists no builds.
    if (!value && key === "build" && kind !== "Calcite") continue
    if (!value) ready = false
    values[key] = value
  }
  return { values, ready, stale, fields }
}

export function compatibleJavaRuntimes(runtimes: JavaRuntimeDto[], kind: ServerKind, requiredJava: number) {
  if (kind === "Calcite") return []
  return runtimes.filter(
    (runtime) =>
      runtime.available !== false &&
      (kind === "Forge" && requiredJava === 8 ? runtime.major === 8 : runtime.major >= requiredJava)
  )
}

export function pickOrFirst<T>(items: readonly T[], selected: string | undefined, getKey: (item: T) => string) {
  if (selected && items.some((item) => getKey(item) === selected)) return selected
  return items.length ? getKey(items[0]) : ""
}
