export type ServerKind = "Vanilla" | "Paper" | "Fabric" | "Forge" | "NeoForge" | "CustomJar" | "Gate" | "Velocity" | "Calcite"

export type ServerState =
  | "Installing"
  | "Stopped"
  | "Starting"
  | "Running"
  | "Stopping"
  | "BackingUp"
  | "Updating"
  | "Crashed"
  | "Error"

export interface AdminDto {
  username: string
}

export interface AuthStatusDto {
  setupRequired: boolean
  authenticated: boolean
  admin?: AdminDto
}

export interface JavaRuntimeDto {
  id: string
  path: string
  version: string
  major: number
  vendor: string
  architecture: string
  isCustom: boolean
  verifiedAt?: string
  available?: boolean
  serverIds?: string[]
}

export interface ServerSummaryDto {
  id: string
  name: string
  kind: ServerKind
  version: string
  state: ServerState
  port: number
  memoryMb: number
  maximumHeapMemoryMb?: number
  playerCount: number
  maxPlayers: number
  cpuPercent: number
  javaMajor?: number | null
  playerCountKnown?: boolean
  maxPlayersKnown?: boolean
  runtimeMetricsKnown?: boolean
  runtimeSampleTime?: string | null
  playerSampleTime?: string | null
  recoveryRequired?: boolean
  recoveryReason?: string | null
  javaRuntimeId?: string
  activeJobId?: string | null
  activeAction?:
    | "start"
    | "stop"
    | "update"
    | "restart"
    | "backup"
    | "restore"
    | "serverexport"
    | "modpackrepair"
    | "gateupdate"
    | null
  requiredJavaMajor?: number
  launchTarget?: string | null
  inheritedAddress?: string | null
  samples?: Array<{
    cpu: number
    memoryMb: number
    players: number
    time?: string
    playerCountKnown?: boolean
    runtimeMetricsKnown?: boolean
  }> | null
  memoryUsedMb: number
  memoryPeakMb?: number
  swapUsedMb?: number
  anonymousMemoryMb?: number
  fileMemoryMb?: number
  kernelMemoryMb?: number
  socketMemoryMb?: number
  memoryEnforced?: boolean
  processMemoryLimitMb?: number | null
  uptimeSeconds: number
  restartRequired: boolean
  startOnBoot: boolean
  iconRevision?: string | null
  modpack?: ModpackSummaryDto | null
  advertisedAddressOverride?: string | null
  resolvedConnectionAddress?: string | null
  connectionAddressSource?: string | null
  connectionRouteKind?: "Direct" | "GateDefault" | "GateHost" | "Unavailable"
  connectionNote?: string | null
  addressRevision?: string
}

export interface IconLibraryItemDto {
  revision: string
  createdAt: string
}

export interface HostStatusDto {
  cpuKnown?: boolean
  cpuPercent: number
  memoryUsedBytes: number
  memoryTotalBytes: number
  diskUsedBytes: number
  diskTotalBytes: number
  sampleTime: string
  samples: Array<{ time: string; cpu: number | null; memory: number | null }>
}

export interface SystemInfoDto {
  version: string
  dataDirectory: string
  instancesDirectory: string
  memoryAllocationLimitBytes: number
}

export interface PanelSettingsDto {
  keepServersRunningOnPanelStop: boolean
  globalServerHost?: string | null
  revision?: string
}

export interface ServerPropertyDto {
  suggestedValue?: string | null
  key: string
  value: string
  type: "boolean" | "integer" | "text"
  sensitive: boolean
  section: PropertySection
  catalogued: boolean
  compatibility: PropertyCompatibility
  supportedRanges: PropertyVersionRangeDto[]
}

type PropertyCompatibility = "Supported" | "IntroducedLater" | "RemovedBefore" | "UnknownVersion"
type PropertySection =
  | "General" | "World" | "Gameplay" | "Players & permissions" | "Network & status"
  | "Security" | "Resource packs" | "Remote administration" | "Performance" | "Other"
interface PropertyVersionRangeDto { from: string; to?: string | null }
export interface ServerPropertyDefinitionDto {
  key: string
  suggestedValue: string
  type: "boolean" | "integer" | "text"
  sensitive: boolean
  section: PropertySection
  compatibility: PropertyCompatibility
  supportedRanges: PropertyVersionRangeDto[]
}
export interface ServerPropertiesDto {
  revision: string
  minecraftVersion: string
  entries: ServerPropertyDto[]
  available: ServerPropertyDefinitionDto[]
}

export interface RuntimeConfigurationDto {
  revision?: string
  presetArguments?: string[]
  launchArguments?: string[]
  initialMemoryMb: number
  maximumMemoryMb: number
  totalMemoryMb: number
  javaRuntimeId: string
  jvmArguments: string
  useAikarFlags: boolean
  startOnBoot: boolean
  crashRecovery: boolean
}

export interface FileRevisionDto {
  path: string
  size: number
  modifiedAt: string
  revision: string
}
export interface ArchivePreviewDto {
  destination: string
  files: number
  bytes: number
  revision: string
  replacements: FileRevisionDto[]
}

export interface FileEntryDto {
  canEditText?: boolean
  managedBy?: "properties" | null
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifiedAt: string
}

export interface PlayerDto {
  name: string
  uuid?: string
  online: boolean
  whitelisted: boolean
  operator: boolean
  banned: boolean
  commandSent?: boolean
  inventoryAvailable?: boolean
  inventorySavedAt?: string | null
}

export type GateMode = "Lite" | "Classic"
export type GateForwardingMode = "Velocity" | "BungeeGuard" | "Legacy" | "None"
export interface GateClassicConfigurationDto {
  onlineMode: boolean
  sessionServerUrl?: string | null
  onlineModeKickExistingPlayers: boolean
  showMaxPlayers: number
  motd: string
  favicon?: string | null
  logPingRequests: boolean
  queryEnabled: boolean
  queryPort: number
  queryShowPlugins: boolean
  announceForge: boolean
  failoverOnUnexpectedServerDisconnect: boolean
  connectionTimeout: string
  readTimeout: string
  connectionsQuotaEnabled: boolean
  connectionsQuotaOps: number
  connectionsQuotaBurst: number
  connectionsQuotaMaxEntries: number
  loginsQuotaEnabled: boolean
  loginsQuotaOps: number
  loginsQuotaBurst: number
  loginsQuotaMaxEntries: number
  packetLimiterInterval: string
  packetsPerSecond: number
  bytesPerSecond: number
  compressionThreshold: number
  compressionLevel: number
  proxyProtocol: boolean
  proxyProtocolBackend: boolean
  proxyProtocolTrustedProxies: string[]
  shouldPreventClientProxyConnections: boolean
  acceptTransfers: boolean
  bungeePluginChannelEnabled: boolean
  builtinCommands: boolean
  requireBuiltinCommandPermissions: boolean
  announceProxyCommands: boolean
  forceKeyAuthentication: boolean
  debug: boolean
  shutdownReason: string
  viaEnabled: boolean
  viaMode: "subprocess" | "embedded"
  viaBind?: string | null
  viaLibraryPath?: string | null
  viaBinaryPath?: string | null
  viaVersion?: string | null
  viaMirror?: string | null
  viaOffline: boolean
  bedrockEnabled: boolean
  bedrockGeyserListenAddress: string
  bedrockUsernameFormat: string
  bedrockFloodgateKeyPath: string
  bedrockManagedEnabled: boolean
  bedrockManagedEngine: "geyserlite" | "java"
  bedrockManagedMode: "subprocess" | "embedded"
  bedrockManagedJarUrl?: string | null
  bedrockManagedDataDirectory: string
  bedrockManagedJavaPath: string
  bedrockManagedLibraryPath?: string | null
  bedrockManagedBinaryPath?: string | null
  bedrockManagedMirror?: string | null
  bedrockManagedVersion?: string | null
  bedrockManagedOffline: boolean
  bedrockManagedAutoUpdate: boolean
  bedrockManagedExtraArguments: string[]
  bedrockConfigOverridesJson: string
  bedrockBackendFloodgateEnabled: boolean
  bedrockBackendFloodgateServerIds: string[]
}
export const defaultGateClassicConfiguration: GateClassicConfigurationDto = {
  onlineMode: true,
  sessionServerUrl: null,
  onlineModeKickExistingPlayers: false,
  showMaxPlayers: 1000,
  motd: "§bA Gate Proxy\n§bVisit ➞ §fgithub.com/minekube/gate",
  favicon: null,
  logPingRequests: false,
  queryEnabled: false,
  queryPort: 25577,
  queryShowPlugins: false,
  announceForge: false,
  failoverOnUnexpectedServerDisconnect: true,
  connectionTimeout: "5s",
  readTimeout: "30s",
  connectionsQuotaEnabled: true,
  connectionsQuotaOps: 5,
  connectionsQuotaBurst: 10,
  connectionsQuotaMaxEntries: 1000,
  loginsQuotaEnabled: true,
  loginsQuotaOps: 0.4,
  loginsQuotaBurst: 3,
  loginsQuotaMaxEntries: 1000,
  packetLimiterInterval: "7s",
  packetsPerSecond: 500,
  bytesPerSecond: -1,
  compressionThreshold: 256,
  compressionLevel: -1,
  proxyProtocol: false,
  proxyProtocolBackend: false,
  proxyProtocolTrustedProxies: ["127.0.0.0/8", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"],
  shouldPreventClientProxyConnections: false,
  acceptTransfers: false,
  bungeePluginChannelEnabled: true,
  builtinCommands: true,
  requireBuiltinCommandPermissions: false,
  announceProxyCommands: true,
  forceKeyAuthentication: true,
  debug: false,
  shutdownReason: "§cGate proxy is shutting down...\nPlease reconnect in a moment!",
  viaEnabled: false,
  viaMode: "subprocess",
  viaBind: null,
  viaLibraryPath: null,
  viaBinaryPath: null,
  viaVersion: null,
  viaMirror: null,
  viaOffline: false,
  bedrockEnabled: false,
  bedrockGeyserListenAddress: "localhost:25567",
  bedrockUsernameFormat: "_%s",
  bedrockFloodgateKeyPath: "floodgate.pem",
  bedrockManagedEnabled: false,
  bedrockManagedEngine: "geyserlite",
  bedrockManagedMode: "subprocess",
  bedrockManagedJarUrl: "https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest/downloads/standalone",
  bedrockManagedDataDirectory: ".geyser",
  bedrockManagedJavaPath: "java",
  bedrockManagedLibraryPath: null,
  bedrockManagedBinaryPath: null,
  bedrockManagedMirror: null,
  bedrockManagedVersion: null,
  bedrockManagedOffline: false,
  bedrockManagedAutoUpdate: true,
  bedrockManagedExtraArguments: [],
  bedrockConfigOverridesJson: "{}",
  bedrockBackendFloodgateEnabled: false,
  bedrockBackendFloodgateServerIds: [],
}
interface GateConfigurationFields {
  backendHostnames?: Record<string, string | null>
  memoryMb?: number
  mode: GateMode
  defaultServerId?: string | null
  backendServerIds: string[]
  classicForwardingMode: GateForwardingMode
  defaultExternalBackendId?: string | null
  externalBackends: GateExternalBackendDto[]
  classic: GateClassicConfigurationDto
}
interface GateConfigurationDto extends GateConfigurationFields {
  minimumMemoryMb?: number
  hasVelocitySecret: boolean
  hasBungeeGuardSecret: boolean
  revision: string
  configurationDirty: boolean
  lastApplyError?: string | null
  listenerPort: number
  startOnBoot: boolean
  crashRecovery: boolean
}
export interface GateExternalBackendDto { id: string; name: string; address: string }
export interface GateBackendCheckDto {
  serverId: string
  serverName: string
  backendKind: "Managed" | "External"
  problems: string[]
  warnings: string[]
  settings?: GateBackendSettingCheckDto[]
  runtimeNote?: string | null
}
interface GateBackendSettingCheckDto {
  file: string
  setting: string
  currentValue: string
  expectedValue: string
  status: "Passed" | "Problem" | "Warning" | "Unknown" | "Info"
  message: string
}
interface GateRouteDto {
  serverId: string
  serverName: string
  backendAddress: string
  publicHost?: string | null
  connectionAddress?: string | null
  routeKind: "Direct" | "GateDefault" | "GateHost" | "GateNetwork" | "Unavailable"
  note?: string | null
  backendKind?: "Managed" | "External"
}
export interface GateStatusDto {
  defaultHostname?: string | null
  controlPort?: number | null
  hostMemoryLimitMb?: number | null
  connectionProblems?: string[]
  serverId: string
  installation: { installed: boolean; version?: string | null; latestVersion?: string | null; updateAvailable: boolean }
  runtime: {
    state: "Starting" | "Running" | "Stopping" | "Stopped" | "Crashed"
    desiredRunning: boolean
    processId?: number | null
    startedAt?: string | null
    activeConnections: number
    onlinePlayers: number
    effectiveVersion?: string | null
    listenerReady?: boolean | null
    controlReady?: boolean | null
    lastError?: string | null
  }
  configuration: GateConfigurationDto
  routes: GateRouteDto[]
  warnings: string[]
}
export interface GateConfigurationWriteDto extends GateConfigurationFields {
  expectedRevision: string
  listenerPort?: number
  startOnBoot?: boolean
  crashRecovery?: boolean
}

export function gateWriteDraft(
  gate: GateStatusDto,
  options?: { memoryMb?: number; fallbackHostnamesFromRoutes?: boolean },
): GateConfigurationWriteDto {
  const { configuration } = gate
  return {
    expectedRevision: configuration.revision,
    ...(options?.memoryMb !== undefined ? { memoryMb: configuration.memoryMb ?? options.memoryMb } : {}),
    mode: configuration.mode,
    defaultServerId: configuration.defaultServerId ?? null,
    defaultExternalBackendId: configuration.defaultExternalBackendId ?? null,
    backendServerIds: configuration.backendServerIds,
    backendHostnames: configuration.backendHostnames ??
      (options?.fallbackHostnamesFromRoutes ? Object.fromEntries(gate.routes.map((route) => [route.serverId, route.publicHost ?? null])) : undefined),
    externalBackends: configuration.externalBackends ?? [],
    classicForwardingMode: configuration.classicForwardingMode,
    listenerPort: configuration.listenerPort,
    startOnBoot: configuration.startOnBoot,
    crashRecovery: configuration.crashRecovery,
    classic: configuration.classic,
  }
}

export interface InventoryItemDto { id: string; count: number; displayName: string; metadata: string[] }
export interface InventorySlotDto { section: string; index: number; nbtSlot: number; item?: InventoryItemDto | null }
export interface PlayerInventoryDto {
  playerName: string
  uuid: string
  revision: string
  savedAt: string
  online: boolean
  snapshotMayBeStale: boolean
  dataVersion?: number | null
  slots: InventorySlotDto[]
}
export interface PlayerInventoryBackupDto { id: string; createdAt: string; sourceRevision: string; size: number }
export interface PlayerInventoryBackupPreviewDto {
  playerName: string
  uuid: string
  backup: PlayerInventoryBackupDto
  slots: InventorySlotDto[]
}

export interface BackupDto {
  available?: boolean
  retentionProtected?: boolean
  cleanupCandidate?: boolean
  pinned?: boolean
  verifiedAt?: string
  id: string
  fileName: string
  size: number
  createdAt: string
  reason: string
  state: string
  /** Paths this capture left out. Restoring it keeps the live content at these paths. */
  excludedPaths?: string[]
}

export interface BackupSettingsDto {
  excludedPaths: string[]
  revision?: string
  retentionCount?: number
  retentionDays?: number
  retentionBytes?: number
}
type ArchiveOperation = "Backup" | "Restore" | "ServerExport" | "InstancesExport"
export interface ArchivePlanRequest {
  operation: ArchiveOperation
  serverIds: string[]
  backupId?: string
}
export interface ArchivePlanDto {
  sourceBytes: number
  peakBytes: number
  freeBytes: number
  reserveBytes: number
  inFlightBytes: number
  ready: boolean
  instances: {
    id: string
    name: string
    bytes: number
    retainedBackup: boolean
    cleanup: string[]
    excludedPaths: string[]
    blocker?: string
    velocity?: boolean
  }[]
  omitted: { id: string; name: string; proxy: string; defaultRoute: boolean; missingProxy: boolean }[]
}
export interface ExportRecord {
  id: string
  type: string
  serverIds: string[]
  names: string[]
  createdAt: string
  size?: number | null
  verifiedAt?: string | null
  checkJobId?: string | null
  checkState?: JobDto["state"] | null
}
export interface BackupDeadline {
  targetMinutes: number | null
  graceMinutes: number
  revision: string
  lastCopyAt?: string | null
  dueAt?: string | null
  deadline?: string | null
  source: string
  overdue: boolean
}
export interface RecoveryStatus {
  remoteDeadline?: string
  graceMinutes?: number
  configured: boolean
  intervalMinutes: number
  lastLocalAt?: string
  lastVerifiedAt?: string
  nextAt?: string
  retryId?: string
  freeBytes?: number
  reservedBytes?: number
  inFlightBytes?: number
  usedBytes?: number
  points: Array<{
    id: string
    createdAt: string
    size: number
    sha256?: string
    available?: boolean
    verifiedAt?: string
    replicatedAt?: string
    error?: string
    includesInstances?: boolean
  }>
}

export type ScheduleFrequency = "Once" | "Interval" | "Daily" | "Weekly" | "Cron"
export type ScheduleActionType = "Start" | "Stop" | "Restart" | "Backup" | "InventoryBackup" | "Update" | "Command"

export interface ScheduleTiming {
  frequency: ScheduleFrequency
  timeZone: string
  runAt?: string
  intervalMinutes?: number
  timeOfDay?: string
  daysOfWeek?: number[]
  cron?: string
  utcOffsetMinutes?: number
}
export interface ScheduleRunDto {
  id: string
  startedAt: string
  finishedAt?: string
  result: string
  trigger?: string
  scheduledFor?: string
  steps?: Array<{
    action: ScheduleActionType
    state: string
    delaySeconds: number
    startedAt?: string
    finishedAt?: string
    error?: string
  }>
}
export interface ScheduleActionDto {
  delaySeconds?: number
  action: ScheduleActionType
  command?: string
}

export interface ScheduleDto extends ScheduleTiming {
  id: string
  name: string
  revision?: string
  pending?: boolean
  isRunning?: boolean
  expired?: boolean
  actions: ScheduleActionDto[]
  enabled: boolean
  nextRunAt?: string
  lastRunAt?: string
  lastResult?: string
}

export type ScheduleWriteDto = Omit<
  ScheduleDto,
  "id" | "nextRunAt" | "lastRunAt" | "lastResult" | "isRunning" | "pending" | "expired"
>

export interface JobDto {
  id: string
  type: string
  state: "Queued" | "Running" | "Completed" | "Failed" | "Interrupted" | "Canceled"
  progress: number
  message?: string
  error?: string
  serverId?: string | null
  createdAt?: string
  updatedAt?: string
  canCancel?: boolean
  canRetry?: boolean
  restoreBackupId?: string | null
  resultBackupId?: string | null
  errorCode?: string | null
  replacements?: ExtensionReplacementDto[] | null
  retryUnavailableReason?: string | null
  retryOf?: string | null
}

export interface ConsoleEventDto {
  serverId: string
  sequence: number
  timestamp: string
  stream: "stdout" | "stderr" | "system"
  level: string
  text: string
}

interface PaperBuildDto {
  id: string
  channel: string
  experimental: boolean
  downloadName?: string
}

interface FabricVersionDto {
  version: string
  stable: boolean
}

interface LoaderBuildDto {
  version: string
  channel: string
  experimental: boolean
}

export interface CatalogDto {
  vanilla: string[]
  paper: string[]
  fabric: string[]
  forge: string[]
  neoForge: string[]
  paperBuilds: Record<string, PaperBuildDto[]>
  fabricLoaders: FabricVersionDto[]
  fabricInstallers: FabricVersionDto[]
  forgeBuilds: Record<string, LoaderBuildDto[]>
  neoForgeBuilds: Record<string, LoaderBuildDto[]>
  fetchedAt: string
  /** Velocity versions (3.0 and newer); empty when PaperMC's Fill API is unavailable. */
  velocity?: string[] | null
  velocityBuilds?: Record<string, PaperBuildDto[]> | null
  /** Minimum Java major per Velocity version, from Fill metadata. */
  velocityJava?: Record<string, number> | null
  calcite?: string[] | null
  calciteBuilds?: Record<string, PaperBuildDto[]> | null
}

export type VelocityForwardingMode = "NONE" | "LEGACY" | "BUNGEEGUARD" | "MODERN"

interface VelocityBackendDto {
  name: string
  address: string
  serverId?: string | null
  serverName?: string | null
}

interface VelocityForcedHostDto {
  hostname: string
  servers: string[]
}

interface VelocityRoutingFields {
  port: number
  try: string[]
  forcedHosts: VelocityForcedHostDto[]
  forwardingMode: VelocityForwardingMode
  onlineMode: boolean
}

export interface VelocityConfigurationDto extends VelocityRoutingFields {
  serverId: string
  revision: string
  servers: VelocityBackendDto[]
  hasForwardingSecret: boolean
  restartRequired: boolean
  warnings: string[]
}

export interface UpdateVelocityConfigurationRequest extends VelocityRoutingFields {
  expectedRevision: string
  servers: Array<Pick<VelocityBackendDto, "name" | "address">>
}

export interface VelocitySecretDto {
  secret: string
}

export type ModParseStatus = "Parsed" | "Partial" | "Invalid" | "Unrecognized"

interface ModDeclarationDto {
  id?: string | null
  name?: string | null
  version?: string | null
  description?: string | null
  authors: string[]
}

export interface ModFileDto {
  fileName: string
  size: number
  metadataFormat?: string | null
  status: ModParseStatus
  message?: string | null
  license?: string | null
  mods: ModDeclarationDto[]
  /** The cached Modrinth identity of this file, when the panel has indexed it. */
  modrinth?: ExtensionIdentityDto | null
  /** True when the JAR's metadata names a PNG or JPEG logo, served by `api.modIconUrl`. */
  hasIcon?: boolean
  /** Changes with the embedded logo's bytes; part of the icon URL so the browser cache never shows old art. */
  iconRevision?: string | null
}

type ExtensionIdentityStatus = "Pending" | "Identified" | "Unlisted"

interface ExtensionUpdateDto {
  versionId: string
  versionNumber: string
  versionName?: string | null
  publishedAt?: string | null
  /** False until the administrator has opened the list since this update was found. */
  seen: boolean
}

interface ExtensionIdentityDto {
  status: ExtensionIdentityStatus
  versionType?: string | null
  projectId?: string | null
  versionId?: string | null
  versionNumber?: string | null
  checkedAt?: string | null
  update?: ExtensionUpdateDto | null
  /** The Modrinth project's icon, once looked up. */
  iconUrl?: string | null
}

/** One update to apply: the file, the version offered for it and the installed version that was shown. */
export interface ApplyExtensionUpdateDto {
  fileName: string
  versionId: string
  installedVersionId: string
  /** Installed files the administrator confirmed may be replaced, by name and the content shown. */
  replace?: ConfirmedExtensionReplacementDto[]
}

/** One side of a replacement: an installed file, or the file that would take its place. */
export interface ExtensionReplacementFileDto {
  fileName: string
  name?: string | null
  version?: string | null
}

/** An installed file an install would replace, with the incoming file that takes its place. */
export interface ExtensionReplacementDto {
  installed: ExtensionReplacementFileDto
  installedSha512: string
  incoming: ExtensionReplacementFileDto
  reason: "same-file-name" | "same-plugin-id" | "dependency-version"
  /** The content that would take the installed file's place. */
  incomingSha512: string
}

/** A confirmed replacement: the installed file, the content shown for it, and the content shown replacing it. */
export interface ConfirmedExtensionReplacementDto {
  fileName: string
  sha512: string
  incomingSha512: string
}

export interface ExtensionReplacementPreviewDto {
  replacements: ExtensionReplacementDto[]
  plan?: ExtensionPlanDto
}

export interface ExtensionPlanDto {
  platform: string
  gameVersion: string
  revision: string
  restartRequired: boolean
  needsOverride: boolean
  files: Array<{
    name: string
    projectId?: string | null
    versionId?: string | null
    version?: string | null
    fileName?: string | null
    action: "Add" | "Keep" | "Replace" | "Skip"
    size: number
    warning?: string | null
  }>
}
export interface ExtensionBatchDto {
  batchId: string
  createdAt: string
  entries: Array<{
    fileName: string
    versionId: string
    installedVersionId: string
    jobId?: string | null
    error?: { code: string; message: string } | null
  }>
  jobs: JobDto[]
}

/** One requested update's admission: its queued job, or why it was not queued. */
export interface ExtensionUpdateAdmissionDto {
  fileName: string
  versionId: string
  job: JobDto | null
  error: { code: string; message: string } | null
}

/** One update shown to the administrator: the file and the version offered for it. */
export interface ExtensionUpdateSeenDto {
  fileName: string
  versionId: string
}

/** Update counts for the server's mods or plugins folder. `unseen` drives the unread indicator. */
export interface ExtensionUpdatesDto {
  folder?: "mods" | "plugins" | null
  available: number
  unseen: number
  pending: number
  checkedAt?: string | null
}

export interface PluginInstallResultDto {
  fileName: string
  alreadyInstalled: boolean
  restartRequired: boolean
  plugin: ModFileDto
  /** Installed files a confirmed replacement removed. */
  replacedFiles?: string[]
}

interface ModpackSummaryDto {
  name: string
  version: string
  projectId?: string | null
  versionId?: string | null
  source: string
}

export interface ModrinthProjectDto {
  id: string
  slug: string
  title: string
  description: string
  projectType: "mod" | "modpack" | "plugin"
  author: string
  iconUrl?: string | null
  downloads: number
  versions: string[]
  categories: string[]
  featuredGalleryUrl?: string | null
  followers: number
  modifiedAt?: string | null
}

export interface ModrinthSearchDto {
  projects: ModrinthProjectDto[]
  offset: number
  limit: number
  total: number
}

export interface ModrinthDependencyDto {
  type: string
  projectId?: string | null
  versionId?: string | null
  fileName?: string | null
  projectTitle?: string | null
  projectUrl?: string | null
  installedVersions: Array<{
    versionId: string
    versionNumber: string
    fileName: string
    /** When the installed version was published, when known. */
    publishedAt?: string | null
    /** The installed file's SHA-512, which an install replacing it names. */
    sha512?: string | null
  }>
}

export interface ModrinthVersionDto {
  id: string
  projectId: string
  name: string
  versionNumber: string
  versionType: "release" | "beta" | "alpha"
  publishedAt: string
  gameVersions: string[]
  loaders: string[]
  fileName: string
  fileSize: number
  /** The SHA-512 of the file an install on this server downloads. */
  fileSha512?: string | null
  installedVersions?: ModrinthDependencyDto["installedVersions"]
  dependencies: ModrinthDependencyDto[]
}

export interface ModpackInspectionDto {
  token: string
  expiresAt: string
  name: string
  version: string
  kind: ServerKind
  minecraftVersion: string
  loaderVersion?: string | null
  source: string
  projectId?: string | null
  modrinthVersionId?: string | null
  optionalFiles: Array<{ path: string; size: number }>
}

interface CreateServerBase {
  name: string
  port: number
  startOnBoot?: boolean
  clientRequestId?: string
}

interface SoftwareSelectionRequest {
  kind: ServerKind
  version: string
  javaRuntimeId: string
  includeExperimental?: boolean
  build?: string
  loaderVersion?: string
  installerVersion?: string
  customJarImportToken?: string
}

export interface CreateModpackServerRequest extends CreateServerBase {
  importToken: string
  javaRuntimeId: string
  memoryMb: number
  eulaAccepted: true
  selectedOptionalFiles?: string[]
}

type ModpackChangeStatus = "Added" | "Modified" | "Removed"

export interface ModpackRepairPreviewDto {
  path: string
  revision: string
  pack: string
  version: string
  source: string
  originalBytes: number
  currentBytes?: number | null
  backupSourceBytes: number
  peakBytes: number
  availableBytes: number
  ready: boolean
}

export interface ModpackChangesDto {
  modpack?: ModpackSummaryDto | null
  scannedAt: string
  added: number
  modified: number
  removed: number
  changes: Array<{
    path: string
    status: ModpackChangeStatus
    expectedSize?: number | null
    currentSize?: number | null
  }>
  message?: string | null
}

export interface CreateServerRequest extends CreateServerBase, SoftwareSelectionRequest {
  memoryMb: number
  /** Always true for Minecraft servers; Velocity proxies send false because they have no EULA. */
  eulaAccepted: boolean
}

export interface CustomJarImportDto {
  token: string
  expiresAt: string
  fileName: string
  size: number
}

interface CustomJarCandidateDto {
  path: string
  size: number
}

export interface ServerSoftwareDto {
  revision?: string
  kind: ServerKind
  version: string
  build?: string | null
  loaderVersion?: string | null
  installerVersion?: string | null
  launchMode: "Jar" | "ArgumentFile" | "Native"
  launchTarget: string
  javaRuntimeId: string
  requiredJavaMajor: number
  isExperimental: boolean
  jarCandidates: CustomJarCandidateDto[]
}

export interface ChangeServerSoftwareRequest extends SoftwareSelectionRequest {
  revision?: string
  createBackup: boolean
  existingJarPath?: string
  clientRequestId?: string
}

export interface CreateGateServerRequest extends CreateServerBase {
  version?: string
}

export type ActivityView = "incidents" | "jobs" | "audit"
type ActivityEntry = JobDto | AuditEventDto | IncidentDto
export interface ActivityPageDto {
  items: ActivityEntry[]
  total: number
  page: number
  pageSize: number
  openCount: number
  kinds: string[]
  retentionDays: number
}
export interface IncidentDto {
  noticeError?: string | null
  nextNoticeAt?: string | null
  id: string
  serverId?: string | null
  code: string
  message: string
  openedAt: string
  resolvedAt?: string | null
}
export interface AuditEventDto {
  correlationId?: string | null
  id: number
  timestamp: string
  actor: string
  action: string
  target: string
  outcome: string
}
