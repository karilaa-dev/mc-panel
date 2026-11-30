import { api } from "@/lib/api"
import type { JobDto } from "@/lib/contracts"
import { isTerminalJob } from "@/lib/job-lifecycle"

/** One file and the version offered for it, as a list displayed them. */
export type UpdateTarget = {
  fileName: string
  name: string
  installed: string
  installedVersionId: string
  versionId: string
  versionNumber: string
}

/** How one confirmed update ended, as far as the browser could observe. */
export type UpdateOutcome =
  | { target: UpdateTarget; status: "completed" }
  | { target: UpdateTarget; status: "failed" | "unknown"; message: string }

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
    : { target, status: "failed", message: job.error ?? (job.state === "Failed" ? "The update failed." : `The update was ${job.state.toLowerCase()}.`) })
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
