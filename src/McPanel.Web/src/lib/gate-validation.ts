import { destination, hostname } from "./proxy-routing"
import type { GateConfigurationWriteDto, GateStatusDto, ServerSummaryDto } from "./contracts"

export const categoryNames = {
  general: "General",
  players: "Players",
  status: "Server list",
  compatibility: "Compatibility",
  network: "Network",
  maintenance: "Maintenance",
} as const
type Category = keyof typeof categoryNames
export type GateIssue = { key: string; tab: Category; message: string }
export function category(field: string): Category {
  const key = field.replace(/^classic\./, "")
  if (/^(via|bedrock)/.test(key)) return "compatibility"
  if (/^(query|showMax|motd|favicon|announceForge)/.test(key)) return "status"
  if (/^(shutdown|debug|logPing)/.test(key)) return "maintenance"
  if (
    /^(connections?Quota|loginsQuota|connectionTimeout|readTimeout|packet|bytes|compression|proxyProtocol|failover|acceptTransfers)/.test(
      key
    )
  )
    return "network"
  if (
    /^(classicForwardingMode|session|online|bungee|shouldPrevent|builtin|requireBuiltin|announceProxy|forceKey)/.test(
      key
    )
  )
    return "players"
  return "general"
}

export function gateMinimum(form: GateConfigurationWriteDto) {
  const c = form.classic
  if (form.mode === "Lite") return 256
  return 256 + (c.viaEnabled ? 512 : 0) + (c.bedrockEnabled && c.bedrockManagedEnabled ? 768 : 0)
}

const integer = (value: number | undefined, min: number, max = 2147483647) =>
  value != null && Number.isInteger(value) && value >= min && value <= max
function validAddress(raw: string) {
  const [address, prefix, ...extra] = raw.trim().split("/")
  const host = hostname(address)
  if (!host || extra.length) return false
  const ipv6 = host.startsWith("[")
  if (!ipv6 && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false
  return prefix === undefined || (/^\d+$/.test(prefix) && integer(Number(prefix), 0, ipv6 ? 128 : 32))
}

function webUrl(value?: string | null) {
  if (!value?.trim()) return true
  try {
    return value.length <= 2048 && ["https:", "http:"].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

export function gateIssues(
  form: GateConfigurationWriteDto,
  gate: GateStatusDto,
  server: ServerSummaryDto,
  others: ServerSummaryDto[]
) {
  const issues: GateIssue[] = []
  const add = (key: string, message: string) => issues.push({ key, tab: category(key), message })
  const c = form.classic,
    minimum = gateMinimum(form),
    memory = form.memoryMb
  const classic = form.mode === "Classic"
  const saved = gate.configuration
  const priorMinimum = saved.minimumMemoryMb ?? gateMinimum({ ...saved, expectedRevision: saved.revision })
  const changedListener = form.listenerPort !== saved.listenerPort
  const stopped = server.state === "Stopped" && gate.runtime.state === "Stopped"
  const conflict = (port: number | undefined) => others.find((item) => item.id !== server.id && item.port === port)
  const assigned = conflict(form.listenerPort)
  if (!integer(form.listenerPort, 1024, 65535)) add("listenerPort", "Choose a listener port from 1024 through 65535.")
  else if (changedListener && !stopped) add("listenerPort", "Stop Gate before changing the listener port.")
  else if (assigned)
    add("listenerPort", `${assigned.name} already uses port ${form.listenerPort}. Choose a free listener.`)
  else if (form.listenerPort === gate.controlPort)
    add("listenerPort", "The Gate control service already uses this port.")
  if (!integer(memory, minimum, 1048576) || memory! % 64 !== 0)
    add("memoryMb", `Enter at least ${minimum} MiB in steps of 64 MiB, up to 1,048,576 MiB.`)
  else if (!stopped && (memory !== (saved.memoryMb ?? server.memoryMb) || minimum !== priorMinimum))
    add("memoryMb", "Stop Gate before changing its RAM limit or enabling helpers with a different memory requirement.")
  else if (gate.hostMemoryLimitMb && memory! > gate.hostMemoryLimitMb && memory !== (saved.memoryMb ?? server.memoryMb))
    add("memoryMb", `The host allocation limit is ${gate.hostMemoryLimitMb} MiB.`)

  // Stored Classic fields are validated on all writes, including a switch to Lite.
  if (!c.motd.trim() || c.motd.length > 4096) add("motd", "Enter a MOTD of 1 to 4,096 characters.")
  if ((c.favicon?.length ?? 0) > 1500000) add("favicon", "The favicon is too large.")
  if (!c.shutdownReason.trim() || c.shutdownReason.length > 4096)
    add("shutdownReason", "Enter a shutdown reason of 1 to 4,096 characters.")
  if (!integer(c.showMaxPlayers, 0)) add("showMaxPlayers", "Displayed players must be a nonnegative whole number.")
  if (!integer(c.queryPort, 1, 65535)) add("queryPort", "The query port must be from 1 through 65535.")
  if (!webUrl(c.sessionServerUrl))
    add("sessionServerUrl", "Enter a full HTTP or HTTPS session URL of at most 2,048 characters.")
  for (const [key, label] of [
    ["connectionTimeout", "Connection timeout"],
    ["readTimeout", "Read timeout"],
    ["packetLimiterInterval", "Packet window"],
  ] as const) {
    const value = c[key].trim()
    if (value.length > 64 || !/^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/.test(value) || !/[1-9]/.test(value))
      add(key, `${label} needs a positive duration, such as 500ms or 1m30s.`)
  }
  for (const type of ["connections", "logins"] as const)
    if (c[`${type}QuotaEnabled`]) {
      const name = type === "connections" ? "Connection" : "Login"
      const ops = c[`${type}QuotaOps`]
      if (!Number.isFinite(ops) || ops <= 0) add(`${type}QuotaOps`, `${name} rate must be positive.`)
      if (!integer(c[`${type}QuotaBurst`], 1)) add(`${type}QuotaBurst`, `${name} burst must be at least one.`)
      if (!integer(c[`${type}QuotaMaxEntries`], 1))
        add(`${type}QuotaMaxEntries`, `${name} cache needs at least one entry.`)
    }
  if (!integer(c.compressionThreshold, -1)) add("compressionThreshold", "Compression threshold must be -1 or greater.")
  if (!integer(c.compressionLevel, -1, 9)) add("compressionLevel", "Compression level must be from -1 through 9.")
  for (const key of ["packetsPerSecond", "bytesPerSecond"] as const)
    if (!integer(c[key], -2147483648)) add(key, "Use a whole number within the supported range.")
  const trusted = c.proxyProtocolTrustedProxies.map((value) => value.trim()).filter(Boolean)
  if (new Set(trusted).size > 64 || trusted.some((value) => !validAddress(value)))
    add("proxyProtocolTrustedProxies", "Enter up to 64 trusted IP addresses or CIDR networks, one per line.")

  const via = destination(c.viaBind ?? "", { requirePort: true, allowZero: true })
  if (c.viaBind?.trim() && !via) add("viaBind", "Use a Via host and port, such as 127.0.0.1:0.")
  if (
    classic &&
    c.viaEnabled &&
    via?.port &&
    (via.port === form.listenerPort || via.port === gate.controlPort || conflict(via.port))
  )
    add("viaBind", "The Via port conflicts with a panel listener. Use a free port or 0 for automatic selection.")
  const bedrock = destination(c.bedrockGeyserListenAddress, { requirePort: true })
  if (!bedrock) add("bedrockGeyserListenAddress", "Enter a valid Geyser host and port.")
  else if (
    classic &&
    c.bedrockEnabled &&
    c.bedrockManagedEnabled &&
    (bedrock.port === form.listenerPort ||
      bedrock.port === gate.controlPort ||
      conflict(bedrock.port) ||
      (c.viaEnabled && bedrock.port === via?.port))
  )
    add("bedrockGeyserListenAddress", "Choose a separate local port for the managed Geyser listener.")
  if (!c.bedrockUsernameFormat.includes("%s") || c.bedrockUsernameFormat.length > 64)
    add("bedrockUsernameFormat", "Use %s in the username format and keep it within 64 characters.")
  if (!c.bedrockFloodgateKeyPath.trim() || c.bedrockFloodgateKeyPath.length > 2048)
    add("bedrockFloodgateKeyPath", "Enter a Floodgate key path of up to 2,048 characters.")
  if (!webUrl(c.bedrockManagedJarUrl))
    add("bedrockManagedJarUrl", "Enter a full HTTP or HTTPS Geyser JAR URL of up to 2,048 characters.")
  if (!c.bedrockManagedDataDirectory.trim()) add("bedrockManagedDataDirectory", "Set a data directory for Geyser.")
  if (!c.bedrockManagedJavaPath.trim()) add("bedrockManagedJavaPath", "Set the Java executable for Geyser.")
  for (const key of [
    "viaVersion",
    "viaLibraryPath",
    "viaBinaryPath",
    "viaMirror",
    "bedrockManagedJavaPath",
    "bedrockManagedLibraryPath",
    "bedrockManagedBinaryPath",
    "bedrockManagedMirror",
    "bedrockManagedVersion",
    "bedrockManagedDataDirectory",
  ] as const) {
    if ((c[key]?.length ?? 0) > 2048) add(key, "Keep paths and artifact overrides within 2,048 characters.")
  }
  const args = c.bedrockManagedExtraArguments.filter((arg) => arg.trim())
  if (args.length > 64 || args.some((arg) => arg.length > 1024 || arg.includes("\0")))
    add("bedrockManagedExtraArguments", "Use at most 64 arguments of up to 1,024 characters each.")
  try {
    const json: unknown = JSON.parse(c.bedrockConfigOverridesJson.trim() || "{}")
    if (!json || typeof json !== "object" || Array.isArray(json))
      add("bedrockConfigOverridesJson", "Geyser overrides must be a JSON object.")
    else if (
      classic &&
      c.bedrockEnabled &&
      c.queryEnabled &&
      "bedrock" in json &&
      json.bedrock &&
      typeof json.bedrock === "object" &&
      "port" in json.bedrock &&
      json.bedrock.port === c.queryPort
    )
      add("queryPort", "The query and Bedrock override use the same UDP port.")
  } catch {
    add(
      "bedrockConfigOverridesJson",
      "Fix the JSON syntax in Geyser overrides. Use double quotes and remove trailing commas."
    )
  }
  if (c.bedrockBackendFloodgateEnabled) {
    if (!c.bedrockEnabled) add("bedrockEnabled", "Backend Floodgate forwarding requires Bedrock cross-play.")
    else if (!c.bedrockBackendFloodgateServerIds.length)
      add("bedrockBackendFloodgateEnabled", "Choose at least one Floodgate-aware backend.")
    if (classic && ["Legacy", "BungeeGuard"].includes(form.classicForwardingMode))
      add("classicForwardingMode", "Floodgate forwarding requires Velocity or None.")
  }
  const targets = new Set([...form.backendServerIds, ...form.externalBackends.map((item) => item.id)])
  if (classic && c.bedrockBackendFloodgateServerIds.some((id) => !targets.has(id)))
    add("bedrockBackendFloodgateEnabled", "A Floodgate destination is no longer a backend. Review its assignment.")
  return issues
}
