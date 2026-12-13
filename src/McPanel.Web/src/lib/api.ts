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
const enc = encodeURIComponent
const send = <T>(method: string, path: string, body?: unknown) =>
  request<T>(path, body === undefined ? { method } : { method, body: JSON.stringify(body) })
const post = <T>(path: string, body?: unknown) => send<T>("POST", path, body)
const put = <T>(path: string, body: unknown) => send<T>("PUT", path, body)
const patch = <T>(path: string, body: unknown) => send<T>("PATCH", path, body)
const del = <T = void>(path: string) => request<T>(path, { method: "DELETE" })
const upload = <T>(path: string, file: File, method: "POST" | "PUT" = "POST", fields?: Record<string, string | undefined>) => {
  const body = new FormData()
  body.set("file", file)
  if (fields) for (const [key, value] of Object.entries(fields)) if (value !== undefined) body.set(key, value)
  return request<T>(path, { method, body })
}
const extPath = (id: string, kind: "mod" | "plugin") => `${serverPath(id)}/${kind === "plugin" ? "plugins" : "mods"}`
const invPath = (id: string, uuid: string) => `${serverPath(id)}/players/${enc(uuid)}/inventory`
const withQuery = (path: string, params: Record<string, string | number | undefined>) => {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") query.set(key, String(value))
  return query.size ? `${path}?${query}` : path
}
const installModrinth = (folder: "mods" | "plugins") => (
  id: string,
  projectId: string,
  versionId: string,
  selectedDependencyProjectIds: string[] = [],
  reinstall = false,
  replace?: ConfirmedExtensionReplacementDto[],
  projectCopies?: ConfirmedExtensionReplacementDto[],
) => post<JobDto>(`${serverPath(id)}/${folder}/modrinth`, { projectId, versionId, selectedDependencyProjectIds, reinstall, replace, projectCopies })

async function authSession<T>(path: string, body?: unknown) {
  const result = await post<T>(path, body)
  antiforgeryToken = undefined
  return result
}

export const api = {
  authStatus: () => request<AuthStatusDto>("/auth/status"),
  setup: (body: { token: string; username: string; password: string }) => authSession<AdminDto>("/auth/setup", body),
  login: (body: { username: string; password: string }) => authSession<AdminDto>("/auth/login", body),
  logout: () => authSession<void>("/auth/logout"),
  changePassword: (body: { currentPassword: string; newPassword: string }) => put<void>("/auth/password", body),

  servers: () => request<ServerSummaryDto[]>("/servers"),
  server: (id: string) => request<ServerSummaryDto>(serverPath(id)),
  createServer: (body: CreateServerRequest) => post<JobDto>("/servers", body),
  createModpackServer: (body: CreateModpackServerRequest) => post<JobDto>("/servers/modpack", body),
  createGateServer: (body: CreateGateServerRequest) => post<JobDto>("/servers/gate", body),
  uploadCustomJar: (file: File) => upload<CustomJarImportDto>("/server-jars/imports", file),
  software: (id: string) => request<ServerSoftwareDto>(`${serverPath(id)}/software`),
  changeSoftware: (id: string, body: ChangeServerSoftwareRequest) => post<JobDto>(`${serverPath(id)}/software/change`, body),
  lifecycle: (id: string, action: "start" | "stop" | "restart" | "update") => post<JobDto>(`${serverPath(id)}/actions/${action}`),
  kill: (id: string) => post<JobDto>(`${serverPath(id)}/actions/kill`, { confirm: true }),
  deleteServer: (id: string) => del(serverPath(id)),
  properties: (id: string) => request<ServerPropertiesDto>(`${serverPath(id)}/properties`),
  saveProperties: (id: string, body: { revision: string; values: Record<string, string>; acknowledgedIncompatibleKeys?: string[] }) =>
    put<ServerPropertiesDto>(`${serverPath(id)}/properties`, body),
  runtime: (id: string) => request<RuntimeConfigurationDto>(`${serverPath(id)}/runtime`),
  saveRuntime: (id: string, body: RuntimeConfigurationDto) => put<RuntimeConfigurationDto>(`${serverPath(id)}/runtime`, body),
  serverIconUrl: (id: string, revision: string) => `${API_BASE}${serverPath(id)}/icon?v=${enc(revision)}`,
  uploadServerIcon: (id: string, file: File) => upload<{ revision: string }>(`${serverPath(id)}/icon`, file, "PUT"),
  iconLibrary: () => request<IconLibraryItemDto[]>("/icons"),
  uploadPanelIcon: (file: File) => upload<{ revision: string }>("/icons", file),
  panelIconUrl: (revision: string) => `${API_BASE}/icons/${enc(revision)}?v=${enc(revision)}`,
  deletePanelIcon: (revision: string) => del(`/icons/${enc(revision)}`),
  selectServerIcon: (id: string, revision: string) => put<{ revision: string }>(`${serverPath(id)}/icon/library`, { revision }),
  deleteServerIcon: (id: string) => del(`${serverPath(id)}/icon`),

  host: () => request<HostStatusDto>("/system/status"),
  systemInfo: () => request<SystemInfoDto>("/system/info"),
  panelSettings: () => request<PanelSettingsDto>("/system/settings"),
  savePanelSettings: (body: PanelSettingsDto) => put<PanelSettingsDto>("/system/settings", body),
  gateVersions: () => request<string[]>("/catalog/gate"),
  gate: (id: string) => request<GateStatusDto>(`${serverPath(id)}/gate`),
  velocity: (id: string) => request<VelocityConfigurationDto>(`${serverPath(id)}/velocity`),
  saveVelocity: (id: string, body: UpdateVelocityConfigurationRequest) => put<VelocityConfigurationDto>(`${serverPath(id)}/velocity`, body),
  revealVelocitySecret: (id: string) => post<VelocitySecretDto>(`${serverPath(id)}/velocity/secret/reveal`),
  generateVelocitySecret: (id: string) => post<VelocitySecretDto>(`${serverPath(id)}/velocity/secret/generate`),
  checkGateBackends: (id: string, body: Pick<GateConfigurationWriteDto, "expectedRevision" | "mode" | "classicForwardingMode" | "backendServerIds" | "classic" | "externalBackends">) =>
    post<GateBackendCheckDto[]>(`${serverPath(id)}/gate/check-backends`, body),
  saveGate: (id: string, body: GateConfigurationWriteDto) => put<GateStatusDto>(`${serverPath(id)}/gate/config`, body),
  updateGate: (id: string, confirmDisconnectPlayers = false, version?: string) =>
    post<JobDto>(`${serverPath(id)}/gate/update`, { confirmDisconnectPlayers, version }),
  revealGateSecret: (id: string, kind: "velocity" | "bungeeguard") =>
    post<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/reveal`),
  generateGateSecret: (id: string, kind: "velocity" | "bungeeguard", confirmReplace: boolean) =>
    post<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/generate`, { confirmReplace }),
  setServerPublicAddress: (id: string, address: string | null, expectedRevision: string) =>
    put<ServerSummaryDto>(`${serverPath(id)}/public-address`, { address, expectedRevision }),
  java: () => request<JavaRuntimeDto[]>("/java"),
  rescanJava: () => post<JavaRuntimeDto[]>("/java/rescan"),
  addJava: (path: string) => post<JavaRuntimeDto>("/java/custom", { path }),
  catalog: (experimental = false) => request<CatalogDto>(`/catalog?experimental=${experimental}`),
  modrinthSearch: (
    projectType: "mod" | "modpack" | "plugin",
    query: string,
    offset = 0,
    options?: { serverId?: string; gameVersion?: string; loader?: string; limit?: number },
  ) => {
    const parameters = new URLSearchParams({ projectType, query, offset: String(offset) })
    if (options?.serverId) parameters.set("serverId", options.serverId)
    if (options?.gameVersion) parameters.set("gameVersion", options.gameVersion)
    if (options?.loader) parameters.set("loader", options.loader)
    if (options?.limit) parameters.set("limit", String(options.limit))
    return request<ModrinthSearchDto>(`/modrinth/search?${parameters}`)
  },
  modrinthVersions: (
    projectId: string,
    options?: { serverId?: string; projectType?: "mod" | "plugin"; gameVersion?: string; loader?: string },
  ) => request<ModrinthVersionDto[]>(withQuery(`/modrinth/projects/${enc(projectId)}/versions`, options ?? {})),
  prepareModrinthPack: (versionId: string) => post<ModpackInspectionDto>("/modrinth/modpacks/imports/modrinth", { versionId }),
  uploadModpack: (file: File) => upload<ModpackInspectionDto>("/modrinth/modpacks/imports/upload", file),

  files: (id: string, path = "") => request<FileEntryDto[]>(`${serverPath(id)}/files?path=${enc(path)}`),
  readFile: (id: string, path: string) => request<{ content: string; revision: string }>(`${serverPath(id)}/files/content?path=${enc(path)}`),
  downloadFile: (id: string, path: string, signal?: AbortSignal) =>
    request<Blob>(`${serverPath(id)}/files/download?path=${enc(path)}`, { signal }, "blob"),
  saveFile: (id: string, path: string, content: string, revision?: string) =>
    put<void>(`${serverPath(id)}/files/content?path=${enc(path)}`, { content, revision }),
  createFile: (id: string, path: string, directory: boolean) => post<void>(`${serverPath(id)}/files`, { path, directory }),
  uploadFile: (id: string, path: string, file: File, overwrite = false) =>
    upload<void>(`${serverPath(id)}/files/upload?path=${enc(path)}&overwrite=${overwrite}`, file),
  moveFile: (id: string, source: string, destination: string) => post<void>(`${serverPath(id)}/files/move`, { source, destination }),
  extractFile: (id: string, path: string, destination: string) => post<void>(`${serverPath(id)}/files/extract`, { path, destination }),
  deleteFile: (id: string, path: string) => del(`${serverPath(id)}/files?path=${enc(path)}`),
  fileDownloadUrl: (id: string, path: string) => `${API_BASE}${serverPath(id)}/files/download?path=${enc(path)}`,

  players: (id: string) => request<PlayerDto[]>(`${serverPath(id)}/players`),
  playerInventory: (id: string, uuid: string) => request<PlayerInventoryDto>(invPath(id, uuid)),
  playerInventoryBackups: (id: string, uuid: string) => request<PlayerInventoryBackupDto[]>(`${invPath(id, uuid)}/backups`),
  playerInventoryBackup: (id: string, uuid: string, backupId: string) =>
    request<PlayerInventoryBackupPreviewDto>(`${invPath(id, uuid)}/backups/${enc(backupId)}`),
  createPlayerInventoryBackup: (id: string, uuid: string, expectedRevision: string) =>
    post<PlayerInventoryBackupDto>(`${invPath(id, uuid)}/backups`, { expectedRevision }),
  restorePlayerInventory: (id: string, uuid: string, backupId: string, expectedRevision: string) =>
    post<PlayerInventoryDto>(`${invPath(id, uuid)}/backups/${enc(backupId)}/restore`, { expectedRevision }),
  mods: (id: string) => request<ModFileDto[]>(`${serverPath(id)}/mods`),
  plugins: (id: string) => request<ModFileDto[]>(`${serverPath(id)}/plugins`),
  uploadPlugin: (id: string, file: File, replace?: ConfirmedExtensionReplacementDto[]) =>
    upload<PluginInstallResultDto>(`${serverPath(id)}/plugins/upload`, file, "POST", { replace: replace?.length ? JSON.stringify(replace) : undefined }),
  installPluginFromFiles: (id: string, path: string, replace?: ConfirmedExtensionReplacementDto[]) =>
    post<PluginInstallResultDto>(`${serverPath(id)}/plugins/files`, { path, replace }),
  installModrinthMod: installModrinth("mods"),
  installModrinthPlugin: installModrinth("plugins"),
  /** What a catalog install would replace beyond the project's own copies; changes nothing. */
  previewModrinthInstall: (
    id: string,
    kind: "mod" | "plugin",
    body: { projectId: string; versionId: string; selectedDependencyProjectIds: string[]; reinstall: boolean },
  ) => post<ExtensionReplacementPreviewDto>(`${extPath(id, kind)}/modrinth/preview`, body),
  /** What applying one offered update would replace besides its own file; changes nothing. */
  previewExtensionUpdate: (id: string, kind: "mod" | "plugin", update: ApplyExtensionUpdateDto) =>
    post<ExtensionReplacementPreviewDto>(`${extPath(id, kind)}/updates/preview`, update),
  /** The logo a mod JAR embeds; only meaningful when the inventory reports `hasIcon`. */
  modIconUrl: (id: string, fileName: string, revision: string) =>
    `${API_BASE}${serverPath(id)}/mods/icon?file=${enc(fileName)}&v=${enc(revision)}`,
  extensionUpdates: (id: string) => request<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates`),
  /** Records the updates that were shown, by file and offered version; anything found since stays unread. */
  markExtensionUpdatesSeen: (id: string, updates: ExtensionUpdateSeenDto[]) =>
    post<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates/seen`, { updates }),
  checkExtensionUpdates: (id: string) => post<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates/check`),
  applyExtensionUpdate: (id: string, kind: "mod" | "plugin", update: ApplyExtensionUpdateDto) =>
    post<JobDto>(`${extPath(id, kind)}/updates`, update),
  /** Admits a confirmed snapshot in one request; each file gets its own job or error, in order. */
  applyExtensionUpdates: (id: string, kind: "mod" | "plugin", updates: ApplyExtensionUpdateDto[]) =>
    post<{ results: ExtensionUpdateAdmissionDto[] }>(`${extPath(id, kind)}/updates/batch`, { updates }),
  modpackChanges: (id: string) => request<ModpackChangesDto>(`${serverPath(id)}/modpack/changes`),
  playerAction: (
    id: string,
    name: string,
    action: "whitelist" | "unwhitelist" | "op" | "deop" | "ban" | "pardon" | "kick",
  ) => post<PlayerDto>(`${serverPath(id)}/players/${enc(name)}/${action}`),

  backups: (id: string) => request<BackupDto[]>(`${serverPath(id)}/backups`),
  backupSettings: (id: string) => request<BackupSettingsDto>(`${serverPath(id)}/backups/settings`),
  saveBackupSettings: (id: string, excludedPaths: string[]) => put<BackupSettingsDto>(`${serverPath(id)}/backups/settings`, { excludedPaths }),
  createBackup: (id: string) => post<JobDto>(`${serverPath(id)}/backups`),
  restoreBackup: (id: string, backupId: string) => post<JobDto>(`${serverPath(id)}/backups/${enc(backupId)}/restore`),
  pinBackup: (id: string, backupId: string, pinned: boolean) => put<void>(`${serverPath(id)}/backups/${enc(backupId)}/pin`, { pinned }),
  deleteBackup: (id: string, backupId: string) => del(`${serverPath(id)}/backups/${enc(backupId)}`),
  backupDownloadUrl: (id: string, backupId: string) => `${API_BASE}${serverPath(id)}/backups/${enc(backupId)}`,

  runSchedule: (id: string, scheduleId: string) => post<void>(`${serverPath(id)}/schedules/${enc(scheduleId)}/run`),
  scheduleRuns: (id: string, scheduleId: string) =>
    request<Array<{ id: string; startedAt: string; finishedAt?: string; result: string }>>(`${serverPath(id)}/schedules/${enc(scheduleId)}/runs`),
  schedules: (id: string) => request<ScheduleDto[]>(`${serverPath(id)}/schedules`),
  createSchedule: (id: string, body: ScheduleWriteDto) => post<ScheduleDto>(`${serverPath(id)}/schedules`, body),
  updateSchedule: (id: string, scheduleId: string, body: ScheduleWriteDto) => put<ScheduleDto>(`${serverPath(id)}/schedules/${enc(scheduleId)}`, body),
  toggleSchedule: (id: string, scheduleId: string, enabled: boolean) => patch<void>(`${serverPath(id)}/schedules/${enc(scheduleId)}`, { enabled }),
  deleteSchedule: (id: string, scheduleId: string) => del(`${serverPath(id)}/schedules/${enc(scheduleId)}`),

  recentConsole: (id: string) => request<ConsoleEventDto[]>(`${serverPath(id)}/console?latest=true&limit=6`),
  consoleBacklog: (id: string, after = 0, limit = 2_000) => request<ConsoleEventDto[]>(`${serverPath(id)}/console?after=${after}&limit=${limit}`),
  command: (id: string, command: string) => post<void>(`${serverPath(id)}/console`, { command }),
  recovery: () => request<{ configured: boolean; intervalMinutes: number; points: Array<{ id: string; createdAt: string; size: number; verifiedAt?: string; replicatedAt?: string; error?: string; includesInstances?: boolean }> }>("/recovery"),
  createRecovery: () => post<JobDto>("/recovery"),
  recoveryDownloadUrl: (id: string) => `${API_BASE}/recovery/${enc(id)}/download`,
  exportInstances: (selection: { all: boolean; serverIds?: string[] }) => post<JobDto>("/exports/instances", selection),
  exportServer: (id: string) => post<JobDto>(`${serverPath(id)}/export`),
  exportDownloadUrl: (id: string) => `${API_BASE}/exports/${enc(id)}/download`,
  jobs: () => request<JobDto[]>("/jobs"),
  incidents: () => request<IncidentDto[]>("/incidents"),
  audit: () => request<AuditEventDto[]>("/audit"),
  cancelJob: (id: string) => post<JobDto>(`/jobs/${enc(id)}/cancel`),
  retryJob: (id: string) => post<JobDto>(`/jobs/${enc(id)}/retry`),
  recoverServer: (id: string) => post<{ recovered: boolean }>(`${serverPath(id)}/recover`),
  job: (id: string) => request<JobDto>(`/jobs/${enc(id)}`),
}
