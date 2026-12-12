import type {
  AdminDto,
  IncidentDto,
  AuditEventDto,
  AuthStatusDto,
  BackupDto,
  BackupSettingsDto,
  CatalogDto,
  ConsoleEventDto,
  CreateServerRequest,
  CreateGateServerRequest,
  FileEntryDto,
  HostStatusDto,
  IconLibraryItemDto,
  JavaRuntimeDto,
  JobDto,
  ExtensionUpdateSeenDto,
  ApplyExtensionUpdateDto,
  ConfirmedExtensionReplacementDto,
  ExtensionReplacementDto,
  ExtensionReplacementPreviewDto,
  ExtensionUpdateAdmissionDto,
  ExtensionUpdatesDto,
  ModFileDto,
  PluginInstallResultDto,
  ModpackChangesDto,
  ModpackInspectionDto,
  ModrinthSearchDto,
  ModrinthVersionDto,
  CreateModpackServerRequest,
  PlayerDto,
  RuntimeConfigurationDto,
  ScheduleDto,
  ScheduleWriteDto,
  ServerConfigurationDto,
  ServerPropertiesDto,
  ServerSummaryDto,
  SystemInfoDto,
  PanelSettingsDto,
  GateConfigurationWriteDto,
  GateBackendCheckDto,
  GateStatusDto,
  UpdateVelocityConfigurationRequest,
  VelocityConfigurationDto,
  VelocitySecretDto,
  PlayerInventoryBackupDto,
  PlayerInventoryBackupPreviewDto,
  PlayerInventoryDto,
  CustomJarImportDto,
  ServerSoftwareDto,
  ChangeServerSoftwareRequest,
} from "@/lib/contracts"

const API_BASE = "/api/v1"

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly errors?: Record<string, string[]>
  /** Installed files a confirmed replacement would swap, when the conflict can be resolved that way. */
  readonly replacements?: ExtensionReplacementDto[]

  constructor(
    message: string,
    status: number,
    code?: string,
    errors?: Record<string, string[]>,
    replacements?: ExtensionReplacementDto[],
  ) {
    super(message)
    this.status = status
    this.code = code
    this.errors = errors
    this.replacements = replacements
  }
}

/**
 * How a queued install or update says it stopped for a replacement that was not confirmed: a job
 * keeps only its error text, which ends with this sentence (ExtensionConflicts.ConfirmSingle and
 * ConfirmMany on the server). The browser then asks for a fresh preview to show the prompt.
 */
const replacePrompt = /Confirm the replacements? to continue\.$/

export function isReplacePrompt(message: string | null | undefined): boolean {
  return Boolean(message && replacePrompt.test(message.trim()))
}

/** The replacements a conflict offers, or undefined when the error cannot be resolved by replacing files. */
export function replacementsOf(error: unknown): ExtensionReplacementDto[] | undefined {
  return error instanceof ApiError && error.status === 409 && error.replacements?.length ? error.replacements : undefined
}

let antiforgeryToken: string | undefined

async function getAntiforgeryToken() {
  if (antiforgeryToken) return antiforgeryToken
  const response = await fetch(`${API_BASE}/auth/antiforgery`, {
    credentials: "same-origin",
  })
  if (!response.ok) {
    throw new ApiError("Could not establish a secure session.", response.status)
  }
  antiforgeryToken = (await response.json() as { token: string }).token
  return antiforgeryToken
}

async function request<T>(path: string, options: RequestInit = {}, responseType: "auto" | "blob" = "auto"): Promise<T> {
  const method = options.method?.toUpperCase() ?? "GET"
  const headers = new Headers(options.headers)
  if (options.body && !(options.body instanceof FormData)) {
    headers.set("Content-Type", "application/json")
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    headers.set("X-XSRF-TOKEN", await getAntiforgeryToken())
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
    credentials: "same-origin",
  })
  if (response.status === 204) return undefined as T
  if (response.ok && responseType === "blob") return await response.blob() as T
  const contentType = response.headers.get("content-type") ?? ""
  const body = contentType.includes("json")
    ? await response.json().catch(() => undefined)
    : await response.text().catch(() => undefined)
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("/auth/")) { antiforgeryToken = undefined; window.dispatchEvent(new Event("mcpanel-session-expired")) }
    const problem = typeof body === "object" && body !== null
      ? body as { detail?: string; title?: string; code?: string; errors?: Record<string, string[]>; replacements?: ExtensionReplacementDto[] }
      : undefined
    if (response.status === 400 && problem?.code === "ANTIFORGERY_FAILED") {
      antiforgeryToken = undefined
    }
    throw new ApiError(
      problem?.detail ?? problem?.title ?? "Request failed.",
      response.status,
      problem?.code,
      problem?.errors,
      Array.isArray(problem?.replacements) ? problem.replacements : undefined,
    )
  }
  return body as T
}

const serverPath = (id: string) => `/servers/${encodeURIComponent(id)}`

export const api = {
  authStatus: () => request<AuthStatusDto>("/auth/status"),
  setup: async (body: { token: string; username: string; password: string }) => {
    const admin = await request<AdminDto>("/auth/setup", {
      method: "POST",
      body: JSON.stringify(body),
    })
    antiforgeryToken = undefined
    return admin
  },
  login: async (body: { username: string; password: string }) => {
    const admin = await request<AdminDto>("/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    })
    antiforgeryToken = undefined
    return admin
  },
  logout: async () => {
    await request<void>("/auth/logout", { method: "POST" })
    antiforgeryToken = undefined
  },
  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    request<void>("/auth/password", { method: "PUT", body: JSON.stringify(body) }),

  servers: () => request<ServerSummaryDto[]>("/servers"),
  server: (id: string) => request<ServerSummaryDto>(serverPath(id)),
  createServer: (body: CreateServerRequest) =>
    request<JobDto>("/servers", { method: "POST", body: JSON.stringify(body) }),
  createModpackServer: (body: CreateModpackServerRequest) =>
    request<JobDto>("/servers/modpack", { method: "POST", body: JSON.stringify(body) }),
  createGateServer: (body: CreateGateServerRequest) =>
    request<JobDto>("/servers/gate", { method: "POST", body: JSON.stringify(body) }),
  uploadCustomJar: (file: File) => {
    const body = new FormData()
    body.set("file", file)
    return request<CustomJarImportDto>("/server-jars/imports", { method: "POST", body })
  },
  software: (id: string) => request<ServerSoftwareDto>(`${serverPath(id)}/software`),
  changeSoftware: (id: string, body: ChangeServerSoftwareRequest) =>
    request<JobDto>(`${serverPath(id)}/software/change`, { method: "POST", body: JSON.stringify(body) }),
  lifecycle: (id: string, action: "start" | "stop" | "restart" | "update") =>
    request<JobDto>(`${serverPath(id)}/actions/${action}`, { method: "POST" }),
  kill: (id: string) => request<JobDto>(`${serverPath(id)}/actions/kill`, {
    method: "POST",
    body: JSON.stringify({ confirm: true }),
  }),
  deleteServer: (id: string) => request<void>(serverPath(id), { method: "DELETE" }),
  configuration: (id: string) =>
    request<ServerConfigurationDto>(`${serverPath(id)}/configuration`),
  saveConfiguration: (id: string, body: ServerConfigurationDto) =>
    request<ServerConfigurationDto>(`${serverPath(id)}/configuration`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  properties: (id: string) =>
    request<ServerPropertiesDto>(`${serverPath(id)}/properties`),
  saveProperties: (id: string, body: { revision: string; values: Record<string, string>; acknowledgedIncompatibleKeys?: string[] }) =>
    request<ServerPropertiesDto>(`${serverPath(id)}/properties`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  runtime: (id: string) =>
    request<RuntimeConfigurationDto>(`${serverPath(id)}/runtime`),
  saveRuntime: (id: string, body: RuntimeConfigurationDto) =>
    request<RuntimeConfigurationDto>(`${serverPath(id)}/runtime`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  serverIconUrl: (id: string, revision: string) =>
    `${API_BASE}${serverPath(id)}/icon?v=${encodeURIComponent(revision)}`,
  uploadServerIcon: (id: string, file: File) => {
    const body = new FormData()
    body.set("file", file)
    return request<{ revision: string }>(`${serverPath(id)}/icon`, { method: "PUT", body })
  },
  iconLibrary: () => request<IconLibraryItemDto[]>("/icons"),
  uploadPanelIcon: (file: File) => {
    const body = new FormData()
    body.set("file", file)
    return request<{ revision: string }>("/icons", { method: "POST", body })
  },
  panelIconUrl: (revision: string) =>
    `${API_BASE}/icons/${encodeURIComponent(revision)}?v=${encodeURIComponent(revision)}`,
  deletePanelIcon: (revision: string) =>
    request<void>(`/icons/${encodeURIComponent(revision)}`, { method: "DELETE" }),
  selectServerIcon: (id: string, revision: string) =>
    request<{ revision: string }>(`${serverPath(id)}/icon/library`, {
      method: "PUT",
      body: JSON.stringify({ revision }),
    }),
  deleteServerIcon: (id: string) => request<void>(`${serverPath(id)}/icon`, { method: "DELETE" }),

  host: () => request<HostStatusDto>("/system/status"),
  systemInfo: () => request<SystemInfoDto>("/system/info"),
  panelSettings: () => request<PanelSettingsDto>("/system/settings"),
  savePanelSettings: (body: PanelSettingsDto) => request<PanelSettingsDto>("/system/settings", {
    method: "PUT",
    body: JSON.stringify(body),
  }),
  gateVersions: () => request<string[]>("/catalog/gate"),
  gate: (id: string) => request<GateStatusDto>(`${serverPath(id)}/gate`),
  velocity: (id: string) => request<VelocityConfigurationDto>(`${serverPath(id)}/velocity`),
  saveVelocity: (id: string, body: UpdateVelocityConfigurationRequest) => request<VelocityConfigurationDto>(`${serverPath(id)}/velocity`, {
    method: "PUT", body: JSON.stringify(body),
  }),
  revealVelocitySecret: (id: string) => request<VelocitySecretDto>(`${serverPath(id)}/velocity/secret/reveal`, { method: "POST" }),
  generateVelocitySecret: (id: string) => request<VelocitySecretDto>(`${serverPath(id)}/velocity/secret/generate`, { method: "POST" }),
  checkGateBackends: (id: string, body: Pick<GateConfigurationWriteDto, "expectedRevision" | "mode" | "classicForwardingMode" | "backendServerIds" | "classic" | "externalBackends">) => request<GateBackendCheckDto[]>(`${serverPath(id)}/gate/check-backends`, {
    method: "POST", body: JSON.stringify(body),
  }),
  saveGate: (id: string, body: GateConfigurationWriteDto) => request<GateStatusDto>(`${serverPath(id)}/gate/config`, {
    method: "PUT", body: JSON.stringify(body),
  }),
  updateGate: (id: string, confirmDisconnectPlayers = false, version?: string) => request<JobDto>(`${serverPath(id)}/gate/update`, {
    method: "POST", body: JSON.stringify({ confirmDisconnectPlayers, version }),
  }),
  revealGateSecret: (id: string, kind: "velocity" | "bungeeguard") => request<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/reveal`, { method: "POST" }),
  rotateGateSecret: (id: string, kind: "velocity" | "bungeeguard") => request<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/rotate`, { method: "POST" }),
  generateGateSecret: (id: string, kind: "velocity" | "bungeeguard", confirmReplace: boolean) => request<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/generate`, { method: "POST", body: JSON.stringify({ confirmReplace }) }),
  setServerPublicAddress: (id: string, address: string | null, expectedRevision: string) =>
    request<ServerSummaryDto>(`${serverPath(id)}/public-address`, {
      method: "PUT", body: JSON.stringify({ address, expectedRevision }),
    }),
  java: () => request<JavaRuntimeDto[]>("/java"),
  rescanJava: () => request<JavaRuntimeDto[]>("/java/rescan", { method: "POST" }),
  addJava: (path: string) => request<JavaRuntimeDto>("/java/custom", {
    method: "POST",
    body: JSON.stringify({ path }),
  }),
  catalog: (experimental = false) =>
    request<CatalogDto>(`/catalog?experimental=${experimental}`),
  modrinthSearch: (
    projectType: "mod" | "modpack" | "plugin",
    query: string,
    offset = 0,
    options?: { serverId?: string; gameVersion?: string; loader?: string; limit?: number },
  ) => {
    const parameters = new URLSearchParams({
      projectType,
      query,
      offset: String(offset),
    })
    if (options?.serverId) parameters.set("serverId", options.serverId)
    if (options?.gameVersion) parameters.set("gameVersion", options.gameVersion)
    if (options?.loader) parameters.set("loader", options.loader)
    if (options?.limit) parameters.set("limit", String(options.limit))
    return request<ModrinthSearchDto>(`/modrinth/search?${parameters}`)
  },
  modrinthVersions: (
    projectId: string,
    options?: { serverId?: string; projectType?: "mod" | "plugin"; gameVersion?: string; loader?: string },
  ) => {
    const parameters = new URLSearchParams()
    if (options?.serverId) parameters.set("serverId", options.serverId)
    if (options?.projectType) parameters.set("projectType", options.projectType)
    if (options?.gameVersion) parameters.set("gameVersion", options.gameVersion)
    if (options?.loader) parameters.set("loader", options.loader)
    const query = parameters.size ? `?${parameters}` : ""
    return request<ModrinthVersionDto[]>(
      `/modrinth/projects/${encodeURIComponent(projectId)}/versions${query}`,
    )
  },
  prepareModrinthPack: (versionId: string) =>
    request<ModpackInspectionDto>("/modrinth/modpacks/imports/modrinth", {
      method: "POST",
      body: JSON.stringify({ versionId }),
    }),
  uploadModpack: (file: File) => {
    const body = new FormData()
    body.set("file", file)
    return request<ModpackInspectionDto>("/modrinth/modpacks/imports/upload", {
      method: "POST",
      body,
    })
  },

  files: (id: string, path = "") =>
    request<FileEntryDto[]>(`${serverPath(id)}/files?path=${encodeURIComponent(path)}`),
  readFile: (id: string, path: string) =>
    request<{ content: string; revision: string }>(`${serverPath(id)}/files/content?path=${encodeURIComponent(path)}`),
  downloadFile: (id: string, path: string, signal?: AbortSignal) =>
    request<Blob>(`${serverPath(id)}/files/download?path=${encodeURIComponent(path)}`, { signal }, "blob"),
  saveFile: (id: string, path: string, content: string, revision?: string) =>
    request<void>(`${serverPath(id)}/files/content?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      body: JSON.stringify({ content, revision }),
    }),
  createFile: (id: string, path: string, directory: boolean) =>
    request<void>(`${serverPath(id)}/files`, {
      method: "POST",
      body: JSON.stringify({ path, directory }),
    }),
  uploadFile: async (id: string, path: string, file: File, overwrite = false) => {
    const body = new FormData()
    body.set("file", file)
    return request<void>(`${serverPath(id)}/files/upload?path=${encodeURIComponent(path)}&overwrite=${overwrite}`, {
      method: "POST",
      body,
    })
  },
  moveFile: (id: string, source: string, destination: string) =>
    request<void>(`${serverPath(id)}/files/move`, {
      method: "POST",
      body: JSON.stringify({ source, destination }),
    }),
  extractFile: (id: string, path: string, destination: string) =>
    request<void>(`${serverPath(id)}/files/extract`, {
      method: "POST",
      body: JSON.stringify({ path, destination }),
    }),
  deleteFile: (id: string, path: string) =>
    request<void>(`${serverPath(id)}/files?path=${encodeURIComponent(path)}`, { method: "DELETE" }),
  fileDownloadUrl: (id: string, path: string) =>
    `${API_BASE}${serverPath(id)}/files/download?path=${encodeURIComponent(path)}`,

  players: (id: string) => request<PlayerDto[]>(`${serverPath(id)}/players`),
  playerInventory: (id: string, uuid: string) => request<PlayerInventoryDto>(`${serverPath(id)}/players/${encodeURIComponent(uuid)}/inventory`),
  playerInventoryBackups: (id: string, uuid: string) => request<PlayerInventoryBackupDto[]>(`${serverPath(id)}/players/${encodeURIComponent(uuid)}/inventory/backups`),
  playerInventoryBackup: (id: string, uuid: string, backupId: string) =>
    request<PlayerInventoryBackupPreviewDto>(`${serverPath(id)}/players/${encodeURIComponent(uuid)}/inventory/backups/${encodeURIComponent(backupId)}`),
  createPlayerInventoryBackup: (id: string, uuid: string, expectedRevision: string) =>
    request<PlayerInventoryBackupDto>(`${serverPath(id)}/players/${encodeURIComponent(uuid)}/inventory/backups`, {
      method: "POST", body: JSON.stringify({ expectedRevision }),
    }),
  restorePlayerInventory: (id: string, uuid: string, backupId: string, expectedRevision: string) =>
    request<PlayerInventoryDto>(`${serverPath(id)}/players/${encodeURIComponent(uuid)}/inventory/backups/${encodeURIComponent(backupId)}/restore`, {
      method: "POST", body: JSON.stringify({ expectedRevision }),
    }),
  mods: (id: string) => request<ModFileDto[]>(`${serverPath(id)}/mods`),
  plugins: (id: string) => request<ModFileDto[]>(`${serverPath(id)}/plugins`),
  uploadPlugin: (id: string, file: File, replace?: ConfirmedExtensionReplacementDto[]) => {
    const body = new FormData()
    body.set("file", file)
    if (replace?.length) body.set("replace", JSON.stringify(replace))
    return request<PluginInstallResultDto>(`${serverPath(id)}/plugins/upload`, { method: "POST", body })
  },
  installPluginFromFiles: (id: string, path: string, replace?: ConfirmedExtensionReplacementDto[]) =>
    request<PluginInstallResultDto>(`${serverPath(id)}/plugins/files`, {
      method: "POST",
      body: JSON.stringify({ path, replace }),
    }),
  installModrinthMod: (
    id: string,
    projectId: string,
    versionId: string,
    selectedDependencyProjectIds: string[] = [],
    reinstall = false,
    replace?: ConfirmedExtensionReplacementDto[],
    projectCopies?: ConfirmedExtensionReplacementDto[],
  ) =>
    request<JobDto>(`${serverPath(id)}/mods/modrinth`, {
      method: "POST",
      body: JSON.stringify({ projectId, versionId, selectedDependencyProjectIds, reinstall, replace, projectCopies }),
    }),
  installModrinthPlugin: (
    id: string,
    projectId: string,
    versionId: string,
    selectedDependencyProjectIds: string[] = [],
    reinstall = false,
    replace?: ConfirmedExtensionReplacementDto[],
    projectCopies?: ConfirmedExtensionReplacementDto[],
  ) =>
    request<JobDto>(`${serverPath(id)}/plugins/modrinth`, {
      method: "POST",
      body: JSON.stringify({ projectId, versionId, selectedDependencyProjectIds, reinstall, replace, projectCopies }),
    }),
  /** What a catalog install would replace beyond the project's own copies; changes nothing. */
  previewModrinthInstall: (
    id: string,
    kind: "mod" | "plugin",
    body: { projectId: string; versionId: string; selectedDependencyProjectIds: string[]; reinstall: boolean },
  ) =>
    request<ExtensionReplacementPreviewDto>(`${serverPath(id)}/${kind === "plugin" ? "plugins" : "mods"}/modrinth/preview`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** What applying one offered update would replace besides its own file; changes nothing. */
  previewExtensionUpdate: (id: string, kind: "mod" | "plugin", update: ApplyExtensionUpdateDto) =>
    request<ExtensionReplacementPreviewDto>(`${serverPath(id)}/${kind === "plugin" ? "plugins" : "mods"}/updates/preview`, {
      method: "POST",
      body: JSON.stringify(update),
    }),
  /** The logo a mod JAR embeds; only meaningful when the inventory reports `hasIcon`. */
  modIconUrl: (id: string, fileName: string, revision: string) =>
    `${API_BASE}${serverPath(id)}/mods/icon?file=${encodeURIComponent(fileName)}&v=${encodeURIComponent(revision)}`,
  extensionUpdates: (id: string) =>
    request<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates`),
  /** Records the updates that were shown, by file and offered version; anything found since stays unread. */
  markExtensionUpdatesSeen: (id: string, updates: ExtensionUpdateSeenDto[]) =>
    request<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates/seen`, {
      method: "POST",
      body: JSON.stringify({ updates }),
    }),
  checkExtensionUpdates: (id: string) =>
    request<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates/check`, { method: "POST" }),
  applyExtensionUpdate: (id: string, kind: "mod" | "plugin", update: ApplyExtensionUpdateDto) =>
    request<JobDto>(`${serverPath(id)}/${kind === "plugin" ? "plugins" : "mods"}/updates`, {
      method: "POST",
      body: JSON.stringify(update),
    }),
  /** Admits a confirmed snapshot in one request; each file gets its own job or error, in order. */
  applyExtensionUpdates: (id: string, kind: "mod" | "plugin", updates: ApplyExtensionUpdateDto[]) =>
    request<{ results: ExtensionUpdateAdmissionDto[] }>(`${serverPath(id)}/${kind === "plugin" ? "plugins" : "mods"}/updates/batch`, {
      method: "POST",
      body: JSON.stringify({ updates }),
    }),
  modpackChanges: (id: string) =>
    request<ModpackChangesDto>(`${serverPath(id)}/modpack/changes`),
  playerAction: (
    id: string,
    name: string,
    action: "whitelist" | "unwhitelist" | "op" | "deop" | "ban" | "pardon" | "kick",
  ) => request<PlayerDto>(
    `${serverPath(id)}/players/${encodeURIComponent(name)}/${action}`,
    { method: "POST" },
  ),

  backups: (id: string) => request<BackupDto[]>(`${serverPath(id)}/backups`),
  backupSettings: (id: string) => request<BackupSettingsDto>(`${serverPath(id)}/backups/settings`),
  saveBackupSettings: (id: string, excludedPaths: string[]) =>
    request<BackupSettingsDto>(`${serverPath(id)}/backups/settings`, { method: "PUT", body: JSON.stringify({ excludedPaths }) }),
  createBackup: (id: string) =>
    request<JobDto>(`${serverPath(id)}/backups`, { method: "POST" }),
  restoreBackup: (id: string, backupId: string) =>
    request<JobDto>(`${serverPath(id)}/backups/${encodeURIComponent(backupId)}/restore`, {
      method: "POST",
    }),
  pinBackup: (id: string, backupId: string, pinned: boolean) => request<void>(`${serverPath(id)}/backups/${encodeURIComponent(backupId)}/pin`, { method: "PUT", body: JSON.stringify({ pinned }) }),
  deleteBackup: (id: string, backupId: string) =>
    request<void>(`${serverPath(id)}/backups/${encodeURIComponent(backupId)}`, {
      method: "DELETE",
    }),
  backupDownloadUrl: (id: string, backupId: string) =>
    `${API_BASE}${serverPath(id)}/backups/${encodeURIComponent(backupId)}`,

  runSchedule: (id: string, scheduleId: string) => request<void>(`${serverPath(id)}/schedules/${encodeURIComponent(scheduleId)}/run`, { method: "POST" }),
  scheduleRuns: (id: string, scheduleId: string) => request<Array<{ id: string; startedAt: string; finishedAt?: string; result: string }>>(`${serverPath(id)}/schedules/${encodeURIComponent(scheduleId)}/runs`),
  schedules: (id: string) => request<ScheduleDto[]>(`${serverPath(id)}/schedules`),
  createSchedule: (id: string, body: ScheduleWriteDto) =>
    request<ScheduleDto>(`${serverPath(id)}/schedules`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSchedule: (id: string, scheduleId: string, body: ScheduleWriteDto) =>
    request<ScheduleDto>(`${serverPath(id)}/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  toggleSchedule: (id: string, scheduleId: string, enabled: boolean) =>
    request<void>(`${serverPath(id)}/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  deleteSchedule: (id: string, scheduleId: string) =>
    request<void>(`${serverPath(id)}/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "DELETE",
    }),

  recentConsole: (id: string) =>
    request<ConsoleEventDto[]>(`${serverPath(id)}/console?latest=true&limit=6`),
  consoleBacklog: (id: string, after = 0, limit = 2_000) =>
    request<ConsoleEventDto[]>(
      `${serverPath(id)}/console?after=${after}&limit=${limit}`,
    ),
  command: (id: string, command: string) =>
    request<void>(`${serverPath(id)}/console`, {
      method: "POST",
      body: JSON.stringify({ command }),
    }),
  recovery: () => request<{ configured: boolean; intervalMinutes: number; points: Array<{ id: string; createdAt: string; size: number; verifiedAt?: string; replicatedAt?: string; error?: string; includesInstances?: boolean }> }>("/recovery"),
  createRecovery: () => request<JobDto>("/recovery", { method: "POST" }),
  recoveryDownloadUrl: (id: string) => `${API_BASE}/recovery/${encodeURIComponent(id)}/download`,
  exportInstances: (selection: { all: boolean; serverIds?: string[] }) => request<JobDto>("/exports/instances", { method: "POST", body: JSON.stringify(selection) }),
  exportServer: (id: string) => request<JobDto>(`${serverPath(id)}/export`, { method: "POST" }),
  exportDownloadUrl: (id: string) => `${API_BASE}/exports/${encodeURIComponent(id)}/download`,
  jobs: () => request<JobDto[]>("/jobs"),
  incidents: () => request<IncidentDto[]>("/incidents"),
  audit: () => request<AuditEventDto[]>("/audit"),
  cancelJob: (id: string) => request<JobDto>(`/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  retryJob: (id: string) => request<JobDto>(`/jobs/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  recoverServer: (id: string) => request<{ recovered: boolean }>(`${serverPath(id)}/recover`, { method: "POST" }),
  job: (id: string) => request<JobDto>(`/jobs/${encodeURIComponent(id)}`),
}
