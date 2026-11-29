import { api } from "@/lib/api"
import type { ModFileDto } from "@/lib/contracts"

/**
 * The sources a file's icon can come from, best first: its Modrinth project, then the logo in the
 * JAR. The JAR logo's URL carries its revision, so changed art is never served from the cache.
 */
export function extensionIconSources(serverId: string, file: ModFileDto, kind: "mod" | "plugin") {
  const sources: string[] = []
  if (file.modrinth?.iconUrl) sources.push(file.modrinth.iconUrl)
  if (kind === "mod" && file.hasIcon) sources.push(api.modIconUrl(serverId, file.fileName, file.iconRevision ?? String(file.size)))
  return sources
}
