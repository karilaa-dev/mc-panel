import type { ModFileDto } from "./contracts"

export const inventoryDefaults = { search: "", status: "Any", parser: "All", sort: "Folder order", page: 1 }
export type InventoryFilters = typeof inventoryDefaults
export const inventoryPageSize = 50
const matches = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

export const primaryName = (file: ModFileDto) => {
  const first = file.mods[0],
    name = first?.name || first?.id || file.fileName
  return file.mods.length > 1 ? `${name} (+${file.mods.length - 1})` : name
}
export const primaryVersion = (file: ModFileDto) => file.mods[0]?.version || file.modrinth?.versionNumber || "—"
export const selectionId = (file: ModFileDto) =>
  JSON.stringify([file.fileName, file.modrinth?.versionId, file.modrinth?.update?.versionId])
export const openInFiles = (serverId: string, path: string) => {
  const segments = path.split("/")
  const filter = segments.pop() ?? ""
  return `/servers/${serverId}/files?${new URLSearchParams({ folder: segments.join("/"), filter })}`
}
export function inventoryPage(files: ModFileDto[], filters: InventoryFilters) {
  const text = filters.search.trim().toLowerCase()
  let checked = 0,
    matched = 0,
    unsupported = 0
  const filtered = files.filter((file) => {
    const id = file.modrinth
    const identified = id?.status === "Identified"
    const unlisted = id?.status === "Unlisted"
    const current = identified && !!id.checkedAt
    if (identified) matched++
    if (unlisted) unsupported++
    if (current) checked++
    if (
      (filters.status === "Available" && !id?.update) ||
      (filters.status === "Matched" && !identified) ||
      (filters.status === "Unchecked" && (current || unlisted)) ||
      (filters.status === "Unlisted" && !unlisted) ||
      (filters.status === "Up to date" && (!current || id.update))
    )
      return false
    if (filters.parser !== "All" && file.status !== filters.parser) return false
    return (
      !text ||
      [file.fileName, id?.projectId, ...file.mods.flatMap((mod) => [mod.id, mod.name])].some((value) =>
        value?.toLowerCase().includes(text)
      )
    )
  })
  if (filters.sort === "Name") filtered.sort((a, b) => matches.compare(primaryName(a), primaryName(b)))
  if (filters.sort === "Largest") filtered.sort((a, b) => b.size - a.size)
  if (filters.sort === "Version") filtered.sort((a, b) => matches.compare(primaryVersion(b), primaryVersion(a)))
  if (filters.sort === "Updates first")
    filtered.sort((a, b) => Number(!!b.modrinth?.update) - Number(!!a.modrinth?.update))
  const pages = Math.max(1, Math.ceil(filtered.length / inventoryPageSize))
  const page = Math.min(pages, filters.page)
  return {
    matched,
    checked,
    unsupported,
    unchecked: files.length - checked - unsupported,
    filtered,
    visible: filtered.slice((page - 1) * inventoryPageSize, page * inventoryPageSize),
    pages,
    page,
  }
}
