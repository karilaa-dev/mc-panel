import { QueryObserver } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTestQueryClient, makeServer } from "@/test-helpers"
import type { JobDto, HostStatusDto, ServerSummaryDto } from "./contracts"
import { applyMetrics, panelEvents, type MetricsFrame } from "./panel-events"

const at = (seconds: number) => new Date(1760000000000 + seconds * 1000).toISOString()
const server = makeServer({ state: "Running", javaMajor: 21, activeJobId: "one", memoryMb: 2048, port: 25432 })
function frame(seconds = 20): MetricsFrame {
  return {
    host: {
      cpuPercent: 20,
      sampleTime: at(seconds),
      memoryTotalBytes: 200,
      memoryUsedBytes: 100,
      diskUsedBytes: 100,
      diskTotalBytes: 300,
      samples: [{ time: at(seconds), cpu: 20, memory: 50 }],
    },
    servers: [
      { id: server.id, state: "Running", playerCount: 3, cpuPercent: 4, memoryUsedMb: 125, uptimeSeconds: 500 },
    ],
  }
}
const key = ["server", server.id]
afterEach(() => vi.useRealTimers())
describe("Summary updates", () => {
  it("does not create partial cache entries", () => {
    const client = createTestQueryClient()
    applyMetrics(client, frame())
    expect(client.getQueryCache().getAll()).toHaveLength(0)
  })
  it("preserves detail-only fields, bounds sample history and refreshes the visible roster when counts change", () => {
    const client = createTestQueryClient()
    client.setQueryData(["servers"], [server])
    client.setQueryData(["players", server.id], [])
    client.setQueryData(key, server)
    const sub = new QueryObserver(client, { queryKey: key, staleTime: Infinity }).subscribe(() => {})
    client.setQueryData(["host"], frame(0).host)
    for (let n = 1; n <= 200; n++) applyMetrics(client, frame(n * 5))
    applyMetrics(client, frame(1000))
    const later = frame(980)
    later.servers[0].playerCount = 1
    applyMetrics(client, later)
    const detail = client.getQueryData<ServerSummaryDto>(key)!
    expect(detail).toMatchObject({ javaMajor: 21, memoryMb: 2048, port: 25432, playerCount: 3, cpuPercent: 4 })
    expect(detail.samples).toHaveLength(36)
    expect(detail.samples?.at(-1)?.time).toBe(at(1000))
    expect(client.getQueryData<HostStatusDto>(["host"])!.samples).toHaveLength(180)
    expect(client.getQueryState(["players", server.id])?.isInvalidated).toBe(true)
    expect(client.getQueryData(["servers"])).toMatchObject([{ playerCount: 3 }])
    sub()
    client.clear()
  })
  it("keeps the roster monotonic without a dashboard and resets the cursor when the session ends", () => {
    const client = createTestQueryClient()
    client.setQueryData(["servers"], [server])
    applyMetrics(client, frame(45))
    const delayed = frame(30)
    delayed.servers[0].playerCount = 1
    applyMetrics(client, delayed)
    expect(client.getQueryData(["servers"])).toMatchObject([{ playerCount: 3 }])
    client.clear()
    client.setQueryData(["servers"], [server])
    applyMetrics(client, delayed)
    expect(client.getQueryData(["servers"])).toMatchObject([{ playerCount: 1 }])
    client.clear()
  })
  it("keeps a gap for an unavailable process and discards old activity when the process restarts", () => {
    const client = createTestQueryClient()
    client.setQueryData(key, server)
    const sub = new QueryObserver(client, { queryKey: key, staleTime: Infinity }).subscribe(() => {})
    applyMetrics(client, frame(10))
    const missing = frame(15)
    Object.assign(missing.servers[0], {
      memoryUsedMb: 0,
      uptimeSeconds: 0,
      runtimeMetricsKnown: false,
      playerCountKnown: false,
    })
    applyMetrics(client, missing)
    expect(client.getQueryData<ServerSummaryDto>(key)?.samples).toMatchObject([
      { time: at(10) },
      { runtimeMetricsKnown: false, playerCountKnown: false },
    ])
    const restart = frame(20)
    restart.servers[0].uptimeSeconds = 2
    applyMetrics(client, restart)
    expect(client.getQueryData<ServerSummaryDto>(key)?.samples).toHaveLength(1)
    sub()
    client.clear()
  })
  it("keeps a failed refresh visible until a complete read succeeds", async () => {
    const client = createTestQueryClient()
    for (const [queryKey, data] of [
      [["host"], frame(0).host],
      [key, server],
      [["servers"], [server]],
    ] as const) {
      client.setQueryData(queryKey, data)
      await client
        .fetchQuery({
          queryKey,
          queryFn: async () => {
            throw Error("offline")
          },
        })
        .catch(() => {})
    }
    const sub = new QueryObserver(client, { queryKey: key, refetchOnMount: false }).subscribe(() => {})
    applyMetrics(client, frame())
    for (const id of [["host"], key, ["servers"]]) expect(client.getQueryState(id)?.status).toBe("error")
    sub()
    client.clear()
  })
  it("coalesces completed batch invalidations, ignores delayed job progress and cancels pending refreshes", () => {
    vi.useFakeTimers()
    const client = createTestQueryClient()
    const invalidate = vi.spyOn(client, "invalidateQueries")
    const job: JobDto = { id: "one", type: "Backup", serverId: server.id, state: "Running", progress: 10 }
    const handlers = panelEvents(client)
    client.setQueryData(["job", "one"], job)
    for (let i = 0; i < 20; i++) handlers.job({ ...job, state: "Completed", progress: 100 })
    handlers.job({ ...job, progress: 40 })
    expect(client.getQueryData(["job", "one"])).toMatchObject({ state: "Completed", progress: 100 })
    vi.advanceTimersByTime(410)
    expect(invalidate.mock.calls.filter((c) => c[0]?.queryKey?.[0] === "activity")).toHaveLength(1)
    invalidate.mockClear()
    handlers.reconcile()
    handlers.dispose()
    vi.advanceTimersByTime(410)
    expect(invalidate).not.toHaveBeenCalled()
    handlers.state(server.id)
    vi.advanceTimersByTime(410)
    expect(invalidate).toHaveBeenCalled()
    client.clear()
  })
})
