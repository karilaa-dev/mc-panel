import type { ActivityView, IncidentDto, JobDto } from "./contracts"

export const activityLabels = { incidents: "Incidents", jobs: "Operations", audit: "Audit" }
export const states = {
  incidents: ["open", "resolved", "all"],
  jobs: ["all", "Queued", "Running", "Completed", "Failed", "Interrupted", "Canceled"],
  audit: ["all", "succeeded", "failed"],
}
export const ranges = {
  "0": "Any time",
  "1": "Last hour",
  "24": "Last day",
  "168": "Last week",
  "720": "Last 30 days",
  "2160": "Last 90 days",
}

export function activityFilters(params: URLSearchParams) {
  const tab = params.get("view")
  const job = params.get("job")
  const view: ActivityView = job ? "jobs" : tab === "jobs" || tab === "audit" ? tab : "incidents"
  const state = states[view].find((v) => v === params.get("state")) ?? states[view][0]
  const server = params.get("server") ?? ""
  const kind = params.get("kind") ?? ""
  const hours = Object.keys(ranges).find((v) => v === params.get("hours")) ?? "0"
  const q = (params.get("q") ?? "").slice(0, 160)
  const page = Math.max(1, Math.min(1000000, Math.floor(Number(params.get("page"))) || 1))
  const query = new URLSearchParams({ state, hours, page: String(page) })
  if (server) query.set("serverId", server)
  if (q) query.set("q", q)
  if (kind) query.set("kind", kind)
  return {
    view,
    job,
    page,
    q,
    server,
    state,
    kind,
    hours,
    query: query.toString(),
    filtered: !!(server || q || kind || hours !== "0" || state !== states[view][0]),
  }
}

// Triage labels describe what to do first. Incident state still comes from monitoring.
export function needsImmediateAction(code: string) {
  return ["SAVE_RESUME_FAILED", "RECOVERY_REQUIRED", "RUNTIME_STORAGE", "LOW_DISK_SPACE"].includes(code)
}
export function incidentTitle(code: string) {
  const titles: Record<string, string> = {
    RECOVERY_BUNDLE_FAILED: "Panel backup failed",
    OFF_HOST_RECOVERY_OVERDUE: "Remote panel backup is overdue",
    RECOVERY_REQUIRED: "Server repair needed",
    BACKUP_FAILED: "Server backup failed",
    BACKUP_OVERDUE: "Server backup is overdue",
    LOW_DISK_SPACE: "Storage is running low",
    RUNTIME_STORAGE: "Server storage is unavailable",
    RUNTIME_LOGS_DROPPED: "Some console output was lost",
    SAVE_RESUME_FAILED: "World saves have not resumed",
  }
  if (code.startsWith("SCHEDULE_") || code === "SCHEDULE") return "Scheduled task failed"
  const text = code.replaceAll("_", " ").toLowerCase()
  return titles[code] ?? text.charAt(0).toUpperCase() + text.slice(1)
}
export function operationTitle(type: string) {
  if (type === "InstancesExport") return "Instance export"
  if (type === "PanelRecovery") return "Panel backup"
  return type.replace(/([a-z])([A-Z])/g, "$1 $2")
}
const panelBackups = { to: "/panel-settings?tab=backups", label: "Panel backups" }
export function incidentDestination({ code, serverId }: IncidentDto) {
  if (code === "OFF_HOST_RECOVERY_OVERDUE" || code === "RECOVERY_BUNDLE_FAILED" || code === "LOW_DISK_SPACE")
    return panelBackups
  if (!serverId) return
  const base = "/servers/" + serverId
  const schedule = /^SCHEDULE_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(code)
  if (schedule) return { to: base + "/schedules?schedule=" + schedule.slice(1).join("-"), label: "View run history" }
  if (code.startsWith("SCHEDULE_")) return { to: base + "/schedules", label: "View schedules" }
  if (code.startsWith("BACKUP_")) return { to: base + "/backups", label: "View backups" }
  if (code === "RECOVERY_REQUIRED") return { to: base, label: "Server overview" }
  if (code === "RUNTIME_STORAGE") return { to: base + "/files", label: "View files" }
  if (code.includes("JAVA") || code.includes("CRASH")) return { to: base + "/runtime", label: "View runtime" }
  return { to: base + "/console", label: "Open console" }
}

export function jobDestination(job: JobDto) {
  if (
    job.type === "PanelRecovery" ||
    job.type === "PanelReplication" ||
    job.type === "InstancesExport" ||
    job.type === "VerifyExport"
  )
    return panelBackups
  if (!job.serverId) return
  const base = "/servers/" + job.serverId
  const copy = job.restoreBackupId ?? job.resultBackupId
  if (copy) return { to: base + "/backups?backup=" + encodeURIComponent(copy), label: "View archive" }
  if (job.type === "Backup" || job.type === "Restore") return { to: base + "/backups", label: "View backups" }
  if (job.type === "Install") return { to: base + "/creating/" + job.id, label: "Installation" }
  if (job.type.includes("Plugin")) return { to: base + "/plugins", label: "View plugins" }
  if (job.type.includes("Mod")) return { to: base + "/mods", label: "View mods" }
  return { to: base + "/console", label: "Console" }
}

export function auditOutcome(raw: string) {
  const status = Number(raw)
  const labels: Record<number, string> = {
    201: "Created",
    202: "Accepted",
    400: "Invalid request",
    401: "Sign-in required",
    403: "Denied",
    404: "Missing",
    409: "Conflict",
    413: "Too large",
    429: "Rate limited",
    503: "Unavailable",
  }
  const success = (status >= 200 && status < 300) || raw === "succeeded"
  const failed = status >= 400 || ["failed", "denied", "error"].includes(raw.toLowerCase())
  return {
    label: labels[status] ?? (success ? "Succeeded" : failed ? "Failed" : raw),
    variant: success ? ("success" as const) : failed ? ("error" as const) : ("neutral" as const),
  }
}
