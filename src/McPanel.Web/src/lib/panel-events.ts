import type { QueryClient } from "@tanstack/react-query"
import type { HostStatusDto, JobDto, ServerSummaryDto } from "./contracts"
import { isTerminalJob } from "./job-lifecycle"

type MeterUpdate = Pick<
  ServerSummaryDto,
  | "id"
  | "state"
  | "cpuPercent"
  | "memoryUsedMb"
  | "processMemoryLimitMb"
  | "memoryEnforced"
  | "playerCount"
  | "uptimeSeconds"
  | "playerCountKnown"
  | "activeJobId"
  | "activeAction"
  | "runtimeMetricsKnown"
  | "runtimeSampleTime"
  | "playerSampleTime"
>
export type MetricsFrame = { host: HostStatusDto; servers: MeterUpdate[] }

// Scope the cursor to the query object. Session expiry removes the cache, so a
// newly signed-in admin cannot inherit another session’s stream position.
const lastSample = new WeakMap<object, number>()

// Merge into complete HTTP records only. A sample omits the Java runtime, icon,
// address, deployment flags and history and must never become the initial record.
export function applyMetrics(client: QueryClient, frame: MetricsFrame) {
  const time = Date.parse(frame.host.sampleTime)
  if (!Number.isFinite(time)) return
  const prior = client.getQueryData<HostStatusDto>(["host"])
  if (prior && Date.parse(prior.sampleTime) > time) return
  const updates = new Map(frame.servers.map((item) => [item.id, item]))
  const roster = client.getQueryData<ServerSummaryDto[]>(["servers"])
  const rosterQuery = client.getQueryCache().find({ queryKey: ["servers"], exact: true })
  if (roster && rosterQuery && rosterQuery.state.status !== "error" && (lastSample.get(rosterQuery) ?? 0) < time) {
    lastSample.set(rosterQuery, time)
    if (roster.length !== updates.size || roster.some((item) => !updates.has(item.id))) {
      void client.invalidateQueries({ queryKey: ["servers"] }, { cancelRefetch: false })
    } else {
      client.setQueryData(
        ["servers"],
        roster.map((item) => ({ ...item, ...updates.get(item.id) }))
      )
    }
  }
  for (const query of client.getQueryCache().findAll({ queryKey: ["server"], type: "active" })) {
    const id = query.queryKey[1]
    if (typeof id !== "string") continue
    const sample = updates.get(id)
    const previous = client.getQueryData<ServerSummaryDto>(query.queryKey)
    if (!previous || !sample || query.state.status === "error") continue
    const existing = previous.samples ?? []
    const latest = existing.at(-1)?.time
    if ((lastSample.get(query) ?? 0) >= time || (latest && Date.parse(latest) > time)) continue
    lastSample.set(query, time)
    const next = { ...previous, ...sample }
    if (sample.state === "Running") {
      const cutOff = time - (sample.runtimeMetricsKnown === false ? 180 : Math.min(180, sample.uptimeSeconds)) * 1000
      const samples = existing.filter(
        (row) => row.time && Date.parse(row.time) >= cutOff && Date.parse(row.time) < time
      )
      next.samples = [
        ...samples,
        {
          time: frame.host.sampleTime,
          cpu: sample.cpuPercent,
          memoryMb: sample.memoryUsedMb,
          players: sample.playerCount,
          playerCountKnown: sample.playerCountKnown,
          runtimeMetricsKnown: sample.runtimeMetricsKnown,
        },
      ].slice(-36)
    }
    client.setQueryData(query.queryKey, next)
    if (previous.playerCount !== sample.playerCount && sample.state === "Running")
      void client.invalidateQueries({ queryKey: ["players", sample.id] }, { cancelRefetch: false })
  }
  if (prior && client.getQueryState(["host"])?.status !== "error" && prior.sampleTime !== frame.host.sampleTime) {
    const history = prior.samples.filter(
      (sample) => Date.parse(sample.time) < time && Date.parse(sample.time) >= time - 900000
    )
    client.setQueryData(["host"], { ...frame.host, samples: [...history, ...frame.host.samples].slice(-180) })
  }
}

// Coalesce jobs that finish together. Per-job detail updates remain immediate.
export function panelEvents(client: QueryClient) {
  const pending = new Map<string, unknown[]>()
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule(...keys: unknown[][]) {
    for (const key of keys) pending.set(JSON.stringify(key), key)
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      for (const queryKey of pending.values()) void client.invalidateQueries({ queryKey }, { cancelRefetch: false })
      pending.clear()
    }, 400)
  }
  function state(id: string) {
    schedule(["servers"], ["server", id], ["gate", id], ["players", id], ["console-preview", id])
  }
  return {
    state,
    job(job: JobDto) {
      const key = ["job", job.id]
      const previous = client.getQueryData<JobDto>(key)
      if (previous && isTerminalJob(previous.state) && !isTerminalJob(job.state)) return
      if (previous?.updatedAt && job.updatedAt && Date.parse(previous.updatedAt) > Date.parse(job.updatedAt)) return
      if (client.getQueryState(key)) client.setQueryData(key, job)
      if (job.state === "Queued" || isTerminalJob(job.state)) schedule(["activity"], ["jobs"], ["incidents"])
      if (isTerminalJob(job.state)) schedule(key, ["exports"], ["recovery"])
      if (!job.serverId || !isTerminalJob(job.state)) return
      const id = job.serverId
      state(id)
      schedule(["backups", id], ["schedules", id], ["schedule-runs", id], ["mods", id], ["plugins", id])
    },
    reconcile() {
      schedule(
        ["auth-status"],
        ["host"],
        ["servers"],
        ["server"],
        ["activity"],
        ["gate"],
        ["velocity"],
        ["jobs"],
        ["job"]
      )
    },
    dispose() {
      clearTimeout(timer)
      timer = undefined
      pending.clear()
    },
  }
}
