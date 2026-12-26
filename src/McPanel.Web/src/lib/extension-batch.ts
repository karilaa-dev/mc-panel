import type { ExtensionBatchDto, ModFileDto } from "./contracts"
import type { UpdateTarget } from "./extension-update-jobs"

export function batchSummary(batch: ExtensionBatchDto | undefined | null, inventory: ModFileDto[]) {
  if (!batch) return
  const jobs = new Map(batch.jobs.map((job) => [job.id, job]))
  const present = new Set(inventory.map((file) => file.modrinth?.versionId).filter(Boolean))
  const rows = batch.entries.map((entry) => {
    const job = entry.jobId ? jobs.get(entry.jobId) : undefined
    const current = present.has(entry.versionId)
    const status =
      job?.state === "Completed"
        ? "Updated"
        : job?.state === "Running" || job?.state === "Queued"
          ? "Updating"
          : current
            ? "Installed"
            : entry.error || job?.state === "Failed" || job?.state === "Canceled"
              ? "Failed"
              : "Unconfirmed"
    return { entry, status, detail: entry.error?.message ?? job?.error ?? job?.message, progress: job?.progress }
  })
  const updated = rows.filter((row) => row.status === "Updated" || row.status === "Installed").length
  const failed = rows.filter((row) => row.status === "Failed")
  const unknown = rows.filter((row) => row.status === "Unconfirmed").map((row) => row.entry.fileName)
  const pending = rows.length - updated - failed.length - unknown.length
  // Retrying requires a current inventory match on all three identifiers, not just a file name.
  const retryable = (available: UpdateTarget[]) =>
    available.filter((target) =>
      failed.some(
        ({ entry }) =>
          entry.fileName === target.fileName &&
          entry.versionId === target.versionId &&
          entry.installedVersionId === target.installedVersionId
      )
    )
  return { batch, rows, updated, failed, unknown, pending, retryable }
}

export const batchKey = (serverId: string, kind: string) => ["extension-batch", serverId, kind] as const
const storageKey = (serverId: string, kind: string) => `mcpanel:pending-batch:${serverId}:${kind}`
export function pendingBatch(serverId: string, kind: string) {
  try {
    return sessionStorage.getItem(storageKey(serverId, kind)) ?? undefined
  } catch {
    return undefined
  }
}
export function rememberBatch(serverId: string, kind: string, batchId?: string) {
  const key = storageKey(serverId, kind)
  try {
    if (batchId) sessionStorage.setItem(key, batchId)
    else sessionStorage.removeItem(key)
  } catch {
    /* The API also retains the latest batch. */
  }
}
