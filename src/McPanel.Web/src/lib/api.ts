import { createClientRequestId } from "@/lib/client-request-id"
import { checkWrite, writeStatus } from "@/lib/write-receipts"
import type {
  AdminDto,
  IncidentDto,
  AuditEventDto,
  AuthStatusDto,
  BackupDto,
  ArchivePlanDto,
  ArchivePlanRequest,
  ExportRecord,
  RecoveryStatus,
  BackupSettingsDto,
  BackupDeadline,
  ActivityPageDto,
  ActivityView,
  CatalogDto,
  ConsoleEventDto,
  CreateServerRequest,
  CreateGateServerRequest,
  FileEntryDto,
  FileRevisionDto,
  ArchivePreviewDto,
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
  ExtensionBatchDto,
  ExtensionUpdatesDto,
  ModFileDto,
  PluginInstallResultDto,
  ModpackChangesDto,
  ModpackRepairPreviewDto,
  ModpackInspectionDto,
  ModrinthSearchDto,
  ModrinthVersionDto,
  CreateModpackServerRequest,
  PlayerDto,
  RuntimeConfigurationDto,
  ScheduleDto,
  ScheduleRunDto,
  ScheduleTiming,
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

/** Display text may be localized or truncated. A fresh preview is still required before replacing. */
export function isReplacePrompt(job: Pick<JobDto, "errorCode" | "replacements">) {
  return Boolean(job.replacements?.length || job.errorCode === "EXTENSION_REPLACE_REQUIRED")
}

/** The replacements a conflict offers, or undefined when the error cannot be resolved by replacing files. */
export function replacementsOf(error: unknown): ExtensionReplacementDto[] | undefined {
  return error instanceof ApiError && error.status === 409 && error.replacements?.length ? error.replacements : undefined
}

let antiforgeryToken: string | undefined

async function getAntiforgeryToken(signal: AbortSignal) {
  if (antiforgeryToken) return antiforgeryToken
  const response = await fetch(`${API_BASE}/auth/antiforgery`, {
    signal,
    credentials: "same-origin",
  })
  if (!response.ok) {
    throw new ApiError("Could not establish a secure session.", response.status)
  }
  antiforgeryToken = (await response.json() as { token: string }).token
  return antiforgeryToken
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  responseType: "auto" | "blob" | "preview" = "auto"
): Promise<T> {
  const method = options.method?.toUpperCase() ?? "GET"
  const needsToken = !["GET", "HEAD", "OPTIONS"].includes(method)
  const writing = needsToken && responseType !== "preview"
  const transfer = options.body instanceof FormData || responseType === "blob" || path.includes("/files/delete-preview?")
    || (method === "DELETE" && path.includes("/files?"))
  const timeout = transfer ? 600_000 : writing ? 120_000 : 30_000
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (options.signal?.aborted) cancel()
  options.signal?.addEventListener("abort", cancel, { once: true })
  const timer = setTimeout(cancel, timeout)
  const headers = new Headers(options.headers)
  // Job workflows own their durable lookup keys, including those sent in the body.
  const useJobReceipt =
    /^\/servers(?:\/(?:gate|modpack))?$/.test(path) ||
    path.endsWith("/software/change") ||
    path.includes("/actions/") ||
    headers.has("Idempotency-Key")
  const receipt = writing && !path.startsWith("/auth/") && !useJobReceipt ? createClientRequestId() : undefined
  let sent = false
  try {
    if (options.body && !(options.body instanceof FormData)) {
      headers.set("Content-Type", "application/json")
    }
    if (needsToken) {
      headers.set("X-XSRF-TOKEN", await getAntiforgeryToken(controller.signal))
    }
    if (receipt) headers.set("X-McPanel-Write-Id", receipt)
    controller.signal.throwIfAborted()
    sent = true
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      signal: controller.signal,
      headers,
      credentials: "same-origin",
    })
    if (response.status === 204) return undefined as T
    if (response.ok && responseType === "blob") return (await response.blob()) as T
    const contentType = response.headers.get("content-type") ?? ""
    const body = contentType.includes("json")
      ? await response.json().catch((error) => {
          if (response.ok) throw error
        })
      : await response.text()
    if (!response.ok) {
      if (
        writing &&
        [408, 502, 503, 504].includes(response.status) &&
        !(typeof body === "object" && body && "code" in body)
      )
        throw new ApiError(
          "The gateway did not confirm this operation. Check its status before retrying.",
          response.status,
          "OUTCOME_UNKNOWN"
        )
      if (response.status === 401 && !path.startsWith("/auth/")) {
        antiforgeryToken = undefined
        window.dispatchEvent(new Event("mcpanel-session-expired"))
      }
      const problem =
        typeof body === "object" && body !== null
          ? (body as {
              detail?: string
              title?: string
              message?: string
              code?: string
              errors?: Record<string, string[]>
              replacements?: ExtensionReplacementDto[]
            })
          : undefined
      if (response.status === 400 && problem?.code === "ANTIFORGERY_FAILED") {
        antiforgeryToken = undefined
      }
      throw new ApiError(
        [problem?.detail, problem?.title, problem?.message].find(
          (message): message is string => typeof message === "string" && !!message.trim()
        ) ?? (response.status === 503
          ? "The service is temporarily unavailable. Try again shortly."
          : `Request failed (HTTP ${response.status}).`),
        response.status,
        problem?.code,
        problem?.errors,
        Array.isArray(problem?.replacements) ? problem.replacements : undefined
      )
    }
    return body as T
  } catch (error) {
    if (error instanceof ApiError && error.code !== "OUTCOME_UNKNOWN") throw error
    if (writing && sent) {
      const status = receipt && await checkWrite(receipt, method, path)
      if (status === 204) return undefined as T
      if (status)
        throw new ApiError(
          "The panel accepted your request. Check the refreshed data before repeating it.",
          status,
          "WRITE_ACCEPTED"
        )
      if (error instanceof ApiError) throw error
      throw new ApiError(
        "No confirmation received. The operation may have succeeded. Check Activity or refresh the affected data before retrying.",
        0,
        "OUTCOME_UNKNOWN"
      )
    }
    if (options.signal?.aborted) throw error
    if (controller.signal.aborted)
      throw new ApiError("This request timed out. Check the connection and try again.", 0, "TIMEOUT")
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", cancel)
  }
}

const serverPath = (id: string) => `/servers/${encodeURIComponent(id)}`
const enc = encodeURIComponent
const send = <T>(method: string, path: string, body?: unknown) =>
  request<T>(path, body === undefined ? { method } : { method, body: JSON.stringify(body) })
// Preview and compatibility endpoints accept a body but have no side effects.
const readPost = <T>(path: string, body: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body), signal }, "preview")
const requestJob = (path: string, requestId?: string, body?: unknown, revision?: string) =>
  request<JobDto>(path, {
    method: "POST",
    headers: {
      ...(requestId ? { "Idempotency-Key": requestId } : {}),
      ...(revision ? { "X-McPanel-Update-Revision": revision } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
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
// XMLHttpRequest reports upload progress on LAN origins. Do not automatically resend after abort.
async function transferFile(
  id: string,
  path: string,
  file: File,
  revision: string | undefined,
  signal: AbortSignal,
  progress: (n: number) => void
) {
  const token = await getAntiforgeryToken(signal)
  if (signal.aborted) throw new DOMException("Upload canceled", "AbortError")
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const receipt = createClientRequestId()
    async function unconfirmed() {
      if (await writeStatus(receipt) === 204) return resolve()
      reject(Object.assign(new ApiError("Check the upload before trying again.", 0, "OUTCOME_UNKNOWN"), {receipt}))
    }
    const stop = () => xhr.abort()
    signal.addEventListener("abort", stop, { once: true })
    xhr.onloadend = () => signal.removeEventListener("abort", stop)
    xhr.open("POST", `${API_BASE}${serverPath(id)}/files/upload?path=${enc(path)}&overwrite=${Boolean(revision)}`)
    xhr.timeout = 600_000
    xhr.setRequestHeader("X-XSRF-TOKEN", token)
    xhr.setRequestHeader("X-McPanel-Write-Id", receipt)
    if (revision) xhr.setRequestHeader("X-File-Revision", revision)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) progress(Math.floor((event.loaded / event.total) * 100))
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve()
        return
      }
      let problem: { code?: string; detail?: string; title?: string } = {}
      try {
        problem = JSON.parse(xhr.responseText)
      } catch {
        /* use the fallback message */
      }
      if ([408, 502, 503, 504].includes(xhr.status) && !problem?.code) return void unconfirmed()
      if (xhr.status === 401) window.dispatchEvent(new Event("mcpanel-session-expired"))
      if (xhr.status === 401 || problem?.code === "ANTIFORGERY_FAILED") antiforgeryToken = undefined
      reject(new ApiError(problem?.detail || problem?.title || "Upload failed.", xhr.status, problem?.code))
    }
    xhr.onabort = xhr.onerror = xhr.ontimeout = () => void unconfirmed()
    const data = new FormData()
    data.set("file", file)
    xhr.send(data)
  })
}

const extPath = (id: string, kind: "mod" | "plugin") => `${serverPath(id)}/${kind === "plugin" ? "plugins" : "mods"}`
const invPath = (id: string, uuid: string) => `${serverPath(id)}/players/${enc(uuid)}/inventory`
const withQuery = (path: string, params: Record<string, string | number | undefined>) => {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params))
    if (value !== undefined && value !== "") query.set(key, String(value))
  return query.size ? `${path}?${query}` : path
}
const installModrinth =
  (folder: "mods" | "plugins") =>
  (
    id: string,
    projectId: string,
    versionId: string,
    selectedDependencyProjectIds: string[] = [],
    reinstall = false,
    replace?: ConfirmedExtensionReplacementDto[],
    projectCopies?: ConfirmedExtensionReplacementDto[],
    review?: { planRevision: string; allowMissingRequirements: boolean }
  ) =>
    post<JobDto>(`${serverPath(id)}/${folder}/modrinth`, {
      projectId,
      versionId,
      selectedDependencyProjectIds,
      reinstall,
      replace,
      projectCopies,
      ...review,
    })

async function authSession<T>(path: string, body?: unknown) {
  const result = await post<T>(path, body)
  antiforgeryToken = undefined
  return result
}

export const api = {
  authStatus: (ctx?: { signal?: AbortSignal }) => request<AuthStatusDto>("/auth/status", { signal: ctx?.signal }),
  setup: (body: { token: string; username: string; password: string }) => authSession<AdminDto>("/auth/setup", body),
  login: (body: { username: string; password: string }) => authSession<AdminDto>("/auth/login", body),
  logout: () => authSession<void>("/auth/logout"),
  changePassword: (body: { currentPassword: string; newPassword: string }) => put<void>("/auth/password", body),

  servers: (ctx?: { signal?: AbortSignal }) => request<ServerSummaryDto[]>("/servers", { signal: ctx?.signal }),
  server: (id: string, signal?: AbortSignal) => request<ServerSummaryDto>(serverPath(id), { signal }),
  jobByRequest: (id: string, signal?: AbortSignal) => request<JobDto>(`/jobs/request/${enc(id)}`, { signal }),
  checkImport: (pack: boolean, token: string, signal?: AbortSignal) =>
    readPost<{ expiresAt: string }>(
      pack ? "/modrinth/modpacks/imports/check" : "/server-jars/imports/check",
      { token },
      signal
    ),
  createServer: (body: CreateServerRequest) => post<JobDto>("/servers", body),
  createModpackServer: (body: CreateModpackServerRequest) => post<JobDto>("/servers/modpack", body),
  createGateServer: (body: CreateGateServerRequest) => post<JobDto>("/servers/gate", body),
  uploadCustomJar: (file: File) => upload<CustomJarImportDto>("/server-jars/imports", file),
  software: (id: string, signal?: AbortSignal) => request<ServerSoftwareDto>(`${serverPath(id)}/software`, { signal }),
  changeSoftware: (id: string, body: ChangeServerSoftwareRequest) =>
    post<JobDto>(`${serverPath(id)}/software/change`, body),
  updatePlan: (id: string, signal?: AbortSignal) =>
    request<{ revision: string; release: string; files: string; host: string }>(
      `${serverPath(id)}/software/update-plan`,
      { signal }
    ),
  lifecycle: (id: string, action: "start" | "stop" | "restart" | "update", requestId?: string, revision?: string) =>
    requestJob(`${serverPath(id)}/actions/${action}`, requestId, undefined, revision),
  kill: (id: string) => post<JobDto>(`${serverPath(id)}/actions/kill`, { confirm: true }),
  deleteServer: (id: string) => del(serverPath(id)),
  properties: (id: string, signal?: AbortSignal) =>
    request<ServerPropertiesDto>(`${serverPath(id)}/properties`, { signal }),
  saveProperties: (
    id: string,
    body: { revision: string; values: Record<string, string>; acknowledgedIncompatibleKeys?: string[] }
  ) => put<ServerPropertiesDto>(`${serverPath(id)}/properties`, body),
  runtime: (id: string, signal?: AbortSignal) =>
    request<RuntimeConfigurationDto>(`${serverPath(id)}/runtime`, { signal }),
  saveRuntime: (id: string, body: RuntimeConfigurationDto) =>
    put<RuntimeConfigurationDto>(`${serverPath(id)}/runtime`, body),
  serverIconUrl: (id: string, revision: string) => `${API_BASE}${serverPath(id)}/icon?v=${enc(revision)}`,
  uploadServerIcon: (id: string, file: File) => upload<{ revision: string }>(`${serverPath(id)}/icon`, file, "PUT"),
  iconLibrary: (ctx?: { signal?: AbortSignal }) => request<IconLibraryItemDto[]>("/icons", { signal: ctx?.signal }),
  uploadPanelIcon: (file: File) => upload<{ revision: string }>("/icons", file),
  panelIconUrl: (revision: string) => `${API_BASE}/icons/${enc(revision)}?v=${enc(revision)}`,
  deletePanelIcon: (revision: string) => del(`/icons/${enc(revision)}`),
  selectServerIcon: (id: string, revision: string) =>
    put<{ revision: string }>(`${serverPath(id)}/icon/library`, { revision }),
  deleteServerIcon: (id: string) => del(`${serverPath(id)}/icon`),

  host: (ctx?: { signal?: AbortSignal }) => request<HostStatusDto>("/system/status", { signal: ctx?.signal }),
  systemInfo: (ctx?: { signal?: AbortSignal }) => request<SystemInfoDto>("/system/info", { signal: ctx?.signal }),
  panelSettings: (ctx?: { signal?: AbortSignal }) =>
    request<PanelSettingsDto>("/system/settings", { signal: ctx?.signal }),
  savePanelSettings: (body: PanelSettingsDto) => put<PanelSettingsDto>("/system/settings", body),
  gateVersions: (ctx?: { signal?: AbortSignal }) => request<string[]>("/catalog/gate", { signal: ctx?.signal }),
  gate: (id: string, signal?: AbortSignal) => request<GateStatusDto>(`${serverPath(id)}/gate`, { signal }),
  velocity: (id: string, signal?: AbortSignal) =>
    request<VelocityConfigurationDto>(`${serverPath(id)}/velocity`, { signal }),
  checkVelocityBackends: (id: string, body: UpdateVelocityConfigurationRequest, signal?: AbortSignal) =>
    readPost<GateBackendCheckDto[]>(`${serverPath(id)}/velocity/check-backends`, body, signal),
  saveVelocity: (id: string, body: UpdateVelocityConfigurationRequest) =>
    put<VelocityConfigurationDto>(`${serverPath(id)}/velocity`, body),
  revealVelocitySecret: (id: string) => post<VelocitySecretDto>(`${serverPath(id)}/velocity/secret/reveal`),
  generateVelocitySecret: (id: string, confirmReplace: boolean) =>
    post<VelocitySecretDto>(`${serverPath(id)}/velocity/secret/generate`, { confirmReplace }),
  checkGateBackends: (
    id: string,
    body: Pick<
      GateConfigurationWriteDto,
      "expectedRevision" | "mode" | "classicForwardingMode" | "backendServerIds" | "classic" | "externalBackends"
    >,
    signal?: AbortSignal
  ) => readPost<GateBackendCheckDto[]>(`${serverPath(id)}/gate/check-backends`, body, signal),
  saveGate: (id: string, body: GateConfigurationWriteDto) => put<GateStatusDto>(`${serverPath(id)}/gate/config`, body),
  updateGate: (id: string, confirmDisconnectPlayers = false, version?: string) =>
    post<JobDto>(`${serverPath(id)}/gate/update`, { confirmDisconnectPlayers, version }),
  revealGateSecret: (id: string, kind: "velocity" | "bungeeguard") =>
    post<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/reveal`),
  generateGateSecret: (id: string, kind: "velocity" | "bungeeguard", confirmReplace: boolean) =>
    post<{ secret: string; generatedAt: string }>(`${serverPath(id)}/gate/secrets/${kind}/generate`, {
      confirmReplace,
    }),
  setServerPublicAddress: (id: string, address: string | null, expectedRevision: string) =>
    put<ServerSummaryDto>(`${serverPath(id)}/public-address`, { address, expectedRevision }),
  java: (ctx?: { signal?: AbortSignal }) => request<JavaRuntimeDto[]>("/java", { signal: ctx?.signal }),
  javaScanReport: () => post<{ runtimes: JavaRuntimeDto[]; skipped: number }>("/java/scan-report"),
  verifyJava: (id: string) => post<void>(`/java/${enc(id)}/verify`),
  removeJava: (id: string) => del(`/java/${enc(id)}`),
  rescanJava: () => post<JavaRuntimeDto[]>("/java/rescan"),
  addJava: (path: string) => post<JavaRuntimeDto>("/java/custom", { path }),
  catalog: (experimental = false, signal?: AbortSignal) =>
    request<CatalogDto>(`/catalog?experimental=${experimental}`, { signal }),
  modrinthSearch: (
    projectType: "mod" | "modpack" | "plugin",
    query: string,
    offset = 0,
    options?: { serverId?: string; gameVersion?: string; loader?: string; limit?: number },
    signal?: AbortSignal
  ) => {
    const parameters = new URLSearchParams({ projectType, query, offset: String(offset) })
    if (options?.serverId) parameters.set("serverId", options.serverId)
    if (options?.gameVersion) parameters.set("gameVersion", options.gameVersion)
    if (options?.loader) parameters.set("loader", options.loader)
    if (options?.limit) parameters.set("limit", String(options.limit))
    return request<ModrinthSearchDto>(`/modrinth/search?${parameters}`, { signal })
  },
  modrinthVersions: (
    projectId: string,
    options?: { serverId?: string; projectType?: "mod" | "plugin"; gameVersion?: string; loader?: string },
    signal?: AbortSignal
  ) =>
    request<ModrinthVersionDto[]>(withQuery(`/modrinth/projects/${enc(projectId)}/versions`, options ?? {}), {
      signal,
    }),
  prepareModrinthPack: (versionId: string) =>
    post<ModpackInspectionDto>("/modrinth/modpacks/imports/modrinth", { versionId }),
  uploadModpack: (file: File) => upload<ModpackInspectionDto>("/modrinth/modpacks/imports/upload", file),

  files: (id: string, path = "", signal?: AbortSignal) =>
    request<FileEntryDto[]>(`${serverPath(id)}/files?path=${enc(path)}`, { signal }),
  readFile: (id: string, path: string, signal?: AbortSignal) =>
    request<{ content: string; revision: string; encoding?: string }>(
      `${serverPath(id)}/files/content?path=${enc(path)}`,
      { signal }
    ),
  downloadFile: (id: string, path: string, signal?: AbortSignal) =>
    request<Blob>(`${serverPath(id)}/files/download?path=${enc(path)}`, { signal }, "blob"),
  saveFile: (id: string, path: string, content: string, revision?: string) =>
    put<void>(`${serverPath(id)}/files/content?path=${enc(path)}`, { content, revision }),
  createFile: (id: string, path: string, directory: boolean) =>
    post<void>(`${serverPath(id)}/files`, { path, directory }),
  uploadFile: (id: string, path: string, file: File, overwrite = false) =>
    upload<void>(`${serverPath(id)}/files/upload?path=${enc(path)}&overwrite=${overwrite}`, file),
  moveFile: (id: string, source: string, destination: string) =>
    post<void>(`${serverPath(id)}/files/move`, { source, destination }),
  transferFile,
  fileRevision: (id: string, path: string) =>
    request<FileRevisionDto>(`${serverPath(id)}/files/revision?path=${enc(path)}`),
  previewArchive: (id: string, path: string, destination: string) =>
    readPost<ArchivePreviewDto>(`${serverPath(id)}/files/extract/preview`, { path, destination }),
  extractFile: (id: string, path: string, destination: string, previewRevision: string, confirmReplacements: boolean) =>
    post<void>(`${serverPath(id)}/files/extract`, { path, destination, previewRevision, confirmReplacements }),
  previewDelete: (id: string, path: string, signal?: AbortSignal) =>
    request<FileRevisionDto & {isDirectory: boolean; files: number}>(`${serverPath(id)}/files/delete-preview?path=${enc(path)}`, { signal }),
  deleteFile: (id: string, path: string, revision: string) =>
    request<void>(`${serverPath(id)}/files?path=${enc(path)}`, {method:"DELETE", headers: {"X-File-Revision": revision}}),
  fileDownloadUrl: (id: string, path: string) => `${API_BASE}${serverPath(id)}/files/download?path=${enc(path)}`,

  players: (id: string, signal?: AbortSignal) => request<PlayerDto[]>(`${serverPath(id)}/players`, { signal }),
  playerInventory: (id: string, uuid: string, signal?: AbortSignal) =>
    request<PlayerInventoryDto>(invPath(id, uuid), { signal }),
  playerInventoryBackups: (id: string, uuid: string, signal?: AbortSignal) =>
    request<PlayerInventoryBackupDto[]>(`${invPath(id, uuid)}/backups`, { signal }),
  playerInventoryBackup: (id: string, uuid: string, backupId: string, signal?: AbortSignal) =>
    request<PlayerInventoryBackupPreviewDto>(`${invPath(id, uuid)}/backups/${enc(backupId)}`, { signal }),
  createPlayerInventoryBackup: (id: string, uuid: string, expectedRevision: string) =>
    post<PlayerInventoryBackupDto>(`${invPath(id, uuid)}/backups`, { expectedRevision }),
  restorePlayerInventory: (id: string, uuid: string, backupId: string, expectedRevision: string) =>
    post<PlayerInventoryDto>(`${invPath(id, uuid)}/backups/${enc(backupId)}/restore`, { expectedRevision }),
  mods: (id: string, signal?: AbortSignal) => request<ModFileDto[]>(`${serverPath(id)}/mods`, { signal }),
  plugins: (id: string, signal?: AbortSignal) => request<ModFileDto[]>(`${serverPath(id)}/plugins`, { signal }),
  uploadPlugin: (id: string, file: File, replace?: ConfirmedExtensionReplacementDto[]) =>
    upload<PluginInstallResultDto>(`${serverPath(id)}/plugins/upload`, file, "POST", {
      replace: replace?.length ? JSON.stringify(replace) : undefined,
    }),
  installPluginFromFiles: (id: string, path: string, replace?: ConfirmedExtensionReplacementDto[]) =>
    post<PluginInstallResultDto>(`${serverPath(id)}/plugins/files`, { path, replace }),
  installModrinthMod: installModrinth("mods"),
  installModrinthPlugin: installModrinth("plugins"),
  /** What a catalog install would replace beyond the project's own copies; changes nothing. */
  previewModrinthInstall: (
    id: string,
    kind: "mod" | "plugin",
    body: { projectId: string; versionId: string; selectedDependencyProjectIds: string[]; reinstall: boolean },
    signal?: AbortSignal
  ) => readPost<ExtensionReplacementPreviewDto>(`${extPath(id, kind)}/modrinth/preview`, body, signal),
  /** What applying one offered update would replace besides its own file; changes nothing. */
  previewExtensionUpdate: (id: string, kind: "mod" | "plugin", update: ApplyExtensionUpdateDto) =>
    post<ExtensionReplacementPreviewDto>(`${extPath(id, kind)}/updates/preview`, update),
  /** The logo a mod JAR embeds; only meaningful when the inventory reports `hasIcon`. */
  modIconUrl: (id: string, fileName: string, revision: string) =>
    `${API_BASE}${serverPath(id)}/mods/icon?file=${enc(fileName)}&v=${enc(revision)}`,
  extensionUpdates: (id: string, signal?: AbortSignal) =>
    request<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates`, { signal }),
  /** Records the updates that were shown, by file and offered version; anything found since stays unread. */
  markExtensionUpdatesSeen: (id: string, updates: ExtensionUpdateSeenDto[]) =>
    post<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates/seen`, { updates }),
  checkExtensionUpdates: (id: string) => post<ExtensionUpdatesDto>(`${serverPath(id)}/extension-updates/check`),
  applyExtensionUpdate: (id: string, kind: "mod" | "plugin", update: ApplyExtensionUpdateDto) =>
    post<JobDto>(`${extPath(id, kind)}/updates`, update),
  /** Admits a confirmed snapshot in one request; each file gets its own job or error, in order. */
  applyExtensionUpdates: (
    id: string,
    kind: "mod" | "plugin",
    updates: ApplyExtensionUpdateDto[],
    batchId?: string,
    previousBatchId?: string
  ) =>
    post<{ results: ExtensionUpdateAdmissionDto[]; batchId?: string }>(`${extPath(id, kind)}/updates/batch`, {
      updates,
      batchId,
      previousBatchId,
    }),
  extensionBatch: (id: string, kind: "mod" | "plugin", batchId?: string, signal?: AbortSignal) =>
    request<{ batch: ExtensionBatchDto | null }>(withQuery(`${extPath(id, kind)}/updates/batch`, { batchId }), {
      signal,
    }),
  modpackRepairPreview: (id: string, path: string, signal?: AbortSignal) =>
    request<ModpackRepairPreviewDto>(`${serverPath(id)}/modpack/repair?path=${enc(path)}`, { signal }),
  repairModpackFile: (id: string, path: string, revision: string) =>
    post<JobDto>(`${serverPath(id)}/modpack/repair`, { path, revision, confirmBackup: true }),
  modpackChanges: (id: string, signal?: AbortSignal) =>
    request<ModpackChangesDto>(`${serverPath(id)}/modpack/changes`, { signal }),
  playerAction: (
    id: string,
    name: string,
    action: "whitelist" | "unwhitelist" | "op" | "deop" | "ban" | "pardon" | "kick",
    reason?: string
  ) => post<PlayerDto>(`${serverPath(id)}/players/${enc(name)}/${action}`, reason ? { reason } : {}),

  backups: (id: string, signal?: AbortSignal) => request<BackupDto[]>(`${serverPath(id)}/backups`, { signal }),
  backupTarget: (id: string, signal?: AbortSignal) =>
    request<BackupDeadline>(`${serverPath(id)}/backup-target`, { signal }),
  saveBackupTarget: (id: string, value: Pick<BackupDeadline, "targetMinutes" | "graceMinutes" | "revision">) =>
    put<BackupDeadline>(`${serverPath(id)}/backup-target`, value),
  backupSettings: (id: string, signal?: AbortSignal) =>
    request<BackupSettingsDto>(`${serverPath(id)}/backups/settings`, { signal }),
  saveBackupSettings: (id: string, excludedPaths: string[], revision?: string) =>
    put<BackupSettingsDto>(`${serverPath(id)}/backups/settings`, { excludedPaths, revision }),
  archivePlan: (plan: ArchivePlanRequest, signal?: AbortSignal) =>
    readPost<ArchivePlanDto>("/archives/plan", plan, signal),
  createBackup: (id: string, requestId?: string) => requestJob(`${serverPath(id)}/backups`, requestId),
  restoreBackup: (id: string, backupId: string, requestId?: string) =>
    requestJob(`${serverPath(id)}/backups/${enc(backupId)}/restore`, requestId),
  pinBackup: (id: string, backupId: string, pinned: boolean) =>
    put<void>(`${serverPath(id)}/backups/${enc(backupId)}/pin`, { pinned }),
  deleteBackup: (id: string, backupId: string) => del(`${serverPath(id)}/backups/${enc(backupId)}`),
  backupDownloadUrl: (id: string, backupId: string) => `${API_BASE}${serverPath(id)}/backups/${enc(backupId)}`,

  schedulePreview: (timing: ScheduleTiming, signal?: AbortSignal) =>
    request<{ occurrences: string[]; offsetChoices: number[] }>("/schedules/preview", {
      method: "POST",
      body: JSON.stringify(timing),
      signal,
    }),
  runSchedule: (id: string, scheduleId: string, expectedNextRunAt?: string, revision?: string) =>
    post<void>(`${serverPath(id)}/schedules/${enc(scheduleId)}/run`, { expectedNextRunAt, revision }),
  scheduleRuns: (id: string, scheduleId: string, signal?: AbortSignal) =>
    request<ScheduleRunDto[]>(`${serverPath(id)}/schedules/${enc(scheduleId)}/runs`, { signal }),
  schedules: (id: string, signal?: AbortSignal) => request<ScheduleDto[]>(`${serverPath(id)}/schedules`, { signal }),
  createSchedule: (id: string, body: ScheduleWriteDto) => post<ScheduleDto>(`${serverPath(id)}/schedules`, body),
  updateSchedule: (id: string, scheduleId: string, body: ScheduleWriteDto) =>
    put<ScheduleDto>(`${serverPath(id)}/schedules/${enc(scheduleId)}`, body),
  toggleSchedule: (id: string, scheduleId: string, enabled: boolean, revision?: string) =>
    patch<void>(`${serverPath(id)}/schedules/${enc(scheduleId)}`, { enabled, revision }),
  deleteSchedule: (id: string, scheduleId: string, revision?: string) =>
    del(`${serverPath(id)}/schedules/${enc(scheduleId)}${revision ? "?revision=" + enc(revision) : ""}`),

  recentConsole: (id: string, signal?: AbortSignal) =>
    request<ConsoleEventDto[]>(`${serverPath(id)}/console?latest=true&limit=6`, { signal }),
  // Include the anchor on reconnect to detect pruning. Sequence numbers are global across servers.
  consoleBacklog: (id: string, after = 0) =>
    request<ConsoleEventDto[]>(
      `${serverPath(id)}/console?${after ? "after=" + (after - 1) : "latest=true"}&limit=2000`
    ),
  earlierConsole: (id: string, before: number) =>
    request<ConsoleEventDto[]>(`${serverPath(id)}/console?latest=true&before=${before}&limit=2000`),
  command: (id: string, command: string) => post<void>(`${serverPath(id)}/console`, { command }),
  recovery: (ctx?: { signal?: AbortSignal }) => request<RecoveryStatus>("/recovery", { signal: ctx?.signal }),
  retryReplication: (id: string) => post<JobDto>(`/recovery/${enc(id)}/replicate`),
  exports: (ctx?: { signal?: AbortSignal }) => request<ExportRecord[]>("/exports", { signal: ctx?.signal }),
  verifyExport: (id: string) => post<JobDto>(`/exports/${enc(id)}/verify`),
  deleteExport: (id: string) => del(`/exports/${enc(id)}`),
  createRecovery: () => post<JobDto>("/recovery"),
  recoveryDownloadUrl: (id: string) => `${API_BASE}/recovery/${enc(id)}/download`,
  exportInstances: (selection: { all: boolean; serverIds?: string[] }, requestId?: string) =>
    requestJob("/exports/instances", requestId, selection),
  exportServer: (id: string, requestId?: string) => requestJob(`${serverPath(id)}/export`, requestId),
  exportDownloadUrl: (id: string) => `${API_BASE}/exports/${enc(id)}/download`,
  jobs: (ctx?: { signal?: AbortSignal }) => request<JobDto[]>("/jobs", { signal: ctx?.signal }),
  incidents: (ctx?: { signal?: AbortSignal }) => request<IncidentDto[]>("/incidents", { signal: ctx?.signal }),
  activity: (view: ActivityView, params: string, signal?: AbortSignal) =>
    request<ActivityPageDto>(`/activity/${view}?${params}`, { signal }),
  audit: () => request<AuditEventDto[]>("/audit"),
  cancelJob: (id: string) => post<JobDto>(`/jobs/${enc(id)}/cancel`),
  retryJob: (id: string, confirmedBackupId?: string, requestId?: string) =>
    requestJob(`/jobs/${enc(id)}/retry`, requestId, confirmedBackupId ? { confirmedBackupId } : {}),
  recoverServer: (id: string) => post<{ recovered: boolean }>(`${serverPath(id)}/recover`),
  job: (id: string, signal?: AbortSignal) => request<JobDto>(`/jobs/${enc(id)}`, { signal }),
}
