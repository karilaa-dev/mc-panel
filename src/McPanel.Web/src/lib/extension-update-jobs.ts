import { api } from "@/lib/api"
import type { ConfirmedExtensionReplacementDto, ExtensionReplacementDto, JobDto } from "@/lib/contracts"
import { isTerminalJob } from "@/lib/job-lifecycle"

/** One file and the version offered for it, as a list displayed them. */
export type UpdateTarget = {
  fileName: string
  name: string
  installed: string
  installedVersionId: string
  versionId: string
  versionNumber: string
  /** Installed files, besides this one, the administrator confirmed this update may replace. */
  replace?: ConfirmedExtensionReplacementDto[]
}

/** How one confirmed update ended, as far as the browser could observe. */
export type UpdateOutcome =
  | { target: UpdateTarget; status: "completed" }
  | { target: UpdateTarget; status: "failed" | "unknown"; message: string;errorCode?:string|null;decisions?:ExtensionReplacementDto[]|null }

/**
 * Single and bulk updates of one server's mods or plugins share this mutation key, so a remounted
 * page sees updates still in flight and no second submission starts beside them.
 */
export const applyUpdatesKey = (serverId: string, kind: "mod" | "plugin") => ["apply-extension-updates", serverId, kind] as const

export const unobservedMessage = "The panel could not be reached to confirm this update. Check Activity for its result."

export type TrackOptions = {
  /** Called whenever at least one job ended in a poll. */
  onProgress?: () => void
  intervalMs?: number
  /** At most this many job reads per poll. */
  window?: number
  /** Consecutive unanswered polls before the remaining outcomes are reported as unknown. */
  maxFailures?: number
  sleep?: (ms: number) => Promise<void>
}

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

/**
 * Follows queued jobs to their end. The server runs a batch in order, so each poll reads only the
 * first few unfinished jobs: the read load stays bounded however large the batch is. A failed read
 * is retried with backoff; a job, or the whole batch, that cannot be observed after repeated tries
 * is reported as unknown rather than failed, because it may still have run.
 */
export async function trackUpdateJobs(
  queued: { target: UpdateTarget; job: JobDto }[],
  { onProgress, intervalMs = 1_000, window: size = 3, maxFailures = 5, sleep = wait }: TrackOptions = {},
): Promise<Map<string, UpdateOutcome>> {
  const outcomes = new Map<string, UpdateOutcome>()
  const settle = (target: UpdateTarget, job: JobDto) => outcomes.set(target.fileName, job.state === "Completed"
    ? { target, status: "completed" }
    : { target, status: job.state==="Interrupted"?"unknown":"failed",errorCode:job.errorCode,decisions:job.replacements, message: job.error ?? (job.state === "Failed" ? "The update failed." : `The update was ${job.state.toLowerCase()}.`) })
  let pending = queued.filter(({ target, job }) => {
    if (!isTerminalJob(job.state)) return true
    settle(target, job)
    return false
  }).map((entry) => ({ ...entry, failures: 0 }))
  let unanswered = 0
  while (pending.length) {
    await sleep(unanswered ? Math.min(intervalMs * 2 ** unanswered, intervalMs * 8) : intervalMs)
    const polled = pending.slice(0, size)
    const reads = await Promise.allSettled(polled.map(({ job }) => api.job(job.id)))
    let answered = false
    let ended = false
    const done = new Set<string>()
    reads.forEach((read, index) => {
      const entry = polled[index]
      if (read.status === "fulfilled") {
        answered = true
        entry.failures = 0
        if (!isTerminalJob(read.value.state)) return
        settle(entry.target, read.value)
        done.add(entry.job.id)
        ended = true
      } else if (++entry.failures >= maxFailures) {
        outcomes.set(entry.target.fileName, { target: entry.target, status: "unknown", message: unobservedMessage })
        done.add(entry.job.id)
      }
    })
    pending = pending.filter(({ job }) => !done.has(job.id))
    unanswered = answered ? 0 : unanswered + 1
    if (unanswered >= maxFailures) {
      for (const { target } of pending) outcomes.set(target.fileName, { target, status: "unknown", message: unobservedMessage })
      pending = []
    }
    if (ended) onProgress?.()
  }
  return outcomes
}

/** An update that would also replace other installed files, with the files it would replace. */
export type UpdateReplacement = { target: UpdateTarget; replacements: ExtensionReplacementDto[] }

/**
 * Asks what each update would replace besides its own file, a few at a time, and returns only the
 * updates that would replace something, in the order given. A preview changes nothing. One that
 * cannot be read leaves its update unconfirmed: admission or the job then reports the reason, and
 * an unconfirmed replacement stops the job before anything moves.
 */
export async function previewUpdateReplacements(
  serverId: string,
  kind: "mod" | "plugin",
  targets: UpdateTarget[],
  { concurrency = 4 }: { concurrency?: number } = {},
): Promise<UpdateReplacement[]> {
  const found: (UpdateReplacement | undefined)[] = new Array(targets.length)
  let next = 0
  const worker = async () => {
    while (next < targets.length) {
      const index = next++
      const { fileName, versionId, installedVersionId } = targets[index]
      try {
        const preview = await api.previewExtensionUpdate(serverId, kind, { fileName, versionId, installedVersionId })
        if (preview.replacements?.length) found[index] = { target: targets[index], replacements: preview.replacements }
      } catch {
        // Left to admission and the job, which report it per file.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker))
  return found.filter((entry): entry is UpdateReplacement => Boolean(entry))
}
