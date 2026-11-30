import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { JobDto } from "@/lib/contracts"
import { trackUpdateJobs, unobservedMessage, type UpdateTarget } from "@/lib/extension-update-jobs"

vi.mock("@/lib/api", () => ({ api: { job: vi.fn() } }))
const mockedJob = vi.mocked(api.job)

const target = (fileName: string): UpdateTarget =>
  ({ fileName, name: fileName, installed: "1", installedVersionId: "v1", versionId: "v2", versionNumber: "2" })
const job = (id: string, state: JobDto["state"] = "Queued", error?: string): JobDto =>
  ({ id, type: "InstallMod", state, progress: 0, serverId: "server-1", error })
const sleep = () => Promise.resolve()

describe("trackUpdateJobs", () => {
  beforeEach(() => { mockedJob.mockReset() })

  it("retries a failed read and reports the job's own outcome", async () => {
    mockedJob
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(job("a", "Failed", "A required dependency is installed at another version."))
    const outcomes = await trackUpdateJobs([{ target: target("a.jar"), job: job("a") }], { sleep })
    expect(outcomes.get("a.jar")).toEqual({ target: target("a.jar"), status: "failed", message: "A required dependency is installed at another version." })
    expect(mockedJob).toHaveBeenCalledTimes(3)
  })

  it("reports an outcome it cannot observe as unknown, not failed", async () => {
    mockedJob.mockRejectedValue(new TypeError("Failed to fetch"))
    const outcomes = await trackUpdateJobs([{ target: target("a.jar"), job: job("a") }, { target: target("b.jar"), job: job("b") }], { sleep, maxFailures: 3 })
    expect([...outcomes.values()].map((outcome) => outcome.status)).toEqual(["unknown", "unknown"])
    expect(outcomes.get("b.jar")).toMatchObject({ message: unobservedMessage })
    // Three unanswered polls of the two-job window, then it stops asking.
    expect(mockedJob).toHaveBeenCalledTimes(6)
  })

  it("reads a bounded window of jobs per poll however large the batch is", async () => {
    const finished = new Set<string>()
    let poll = 0
    let reads = 0
    let widest = 0
    // Jobs finish in the order the server runs them, one per poll.
    mockedJob.mockImplementation(async (id) => {
      reads++
      return job(id, finished.has(id) ? "Completed" : "Running")
    })
    const queued = Array.from({ length: 40 }, (_, index) => ({ target: target(`${index}.jar`), job: job(`${index}`) }))
    const progress = vi.fn()
    const outcomes = await trackUpdateJobs(queued, {
      window: 3,
      onProgress: progress,
      sleep: async () => {
        widest = Math.max(widest, reads)
        reads = 0
        finished.add(`${poll++}`)
      },
    })
    expect(widest).toBeLessThanOrEqual(3)
    expect([...outcomes.values()].every((outcome) => outcome.status === "completed")).toBe(true)
    expect(outcomes.size).toBe(40)
    expect(progress).toHaveBeenCalledTimes(40)
  })

  it("settles jobs that were already finished when admitted without reading them", async () => {
    const outcomes = await trackUpdateJobs([
      { target: target("a.jar"), job: job("a", "Completed") },
      { target: target("b.jar"), job: job("b", "Canceled") },
    ], { sleep })
    expect(outcomes.get("a.jar")?.status).toBe("completed")
    expect(outcomes.get("b.jar")).toMatchObject({ status: "failed", message: "The update was canceled." })
    expect(mockedJob).not.toHaveBeenCalled()
  })
})
