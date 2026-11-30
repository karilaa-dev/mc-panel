import type { ModrinthVersionDto } from "@/lib/contracts"

export type InstallAction = "install" | "reinstall" | "update" | "downgrade" | "replace"

/**
 * What installing the selected version does to the copies of its project already on the server.
 * It is the same rule the API uses to describe the finished job (ModrinthModInstallerService.Change):
 * no copy is an install and only the same version a reinstall. Otherwise the copies of other
 * versions decide by their own release dates: newer than all of them is an update, older than all
 * of them a downgrade. A tie, copies on both sides, a missing or unreadable date, or another build
 * of the same release number has no direction, so the action is a neutral replacement.
 */
export function installAction(selected: ModrinthVersionDto | undefined): InstallAction {
  const installed = selected?.installedVersions ?? []
  if (!selected || installed.length === 0) return "install"
  const others = installed.filter((copy) => copy.versionId !== selected.id)
  if (others.length === 0) return "reinstall"
  // Another build of the same release (the Paper build of an installed Spigot release) is neither newer nor older.
  if (others.some((copy) => copy.versionNumber === selected.versionNumber)) return "replace"
  const chosen = Date.parse(selected.publishedAt)
  const dates = others.map((copy) => (copy.publishedAt ? Date.parse(copy.publishedAt) : Number.NaN))
  if (Number.isNaN(chosen) || dates.some((value) => Number.isNaN(value))) return "replace"
  if (chosen > Math.max(...dates)) return "update"
  if (chosen < Math.min(...dates)) return "downgrade"
  return "replace"
}

export const installActionVerb: Record<InstallAction, string> = {
  install: "Install", reinstall: "Reinstall", update: "Update", downgrade: "Downgrade", replace: "Replace",
}

export const installActionDone: Record<InstallAction, string> = {
  install: "installed", reinstall: "reinstalled", update: "updated", downgrade: "downgraded", replace: "replaced",
}
