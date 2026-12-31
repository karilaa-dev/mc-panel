import type { ServerSummaryDto } from "./contracts"
import { isProxyKind, serverKindLabel } from "./server-kind"

export function uptime(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  if (hours) return `${hours}h ${Math.floor((seconds % 3600) / 60)}m`
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`
}

export const gib = (mb: number) => `${(mb / 1024).toFixed(1)} GiB`
export const kindDescription = (server: Pick<ServerSummaryDto, "kind" | "version">) =>
  isProxyKind(server.kind)
    ? `${serverKindLabel(server.kind)} · ${server.version}`
    : `${serverKindLabel(server.kind)} · Minecraft ${server.version}`

export function processLimitMb(server: ServerSummaryDto) {
  if (server.kind === "Gate") return server.memoryMb
  if (server.kind === "Calcite" && server.memoryEnforced && server.runtimeMetricsKnown !== false)
    return server.processMemoryLimitMb
}

export function serverRam(server: ServerSummaryDto) {
  if (server.runtimeMetricsKnown === false) return server.state === "Running" ? "Unavailable" : "—"
  const usedMiB = server.memoryUsedMb.toFixed(0)
  const limit = processLimitMb(server)
  if (limit != null) return `${usedMiB} / ${limit} MiB`
  return server.memoryUsedMb < 1024 ? `${usedMiB} MiB` : gib(server.memoryUsedMb)
}
