import { expect, expectTypeOf, it } from "vitest"
import type { JobDto, ServerState } from "./contracts"
import { isTerminalJob, jobPhase } from "./job-lifecycle"
import cases from "./lifecycle-cases.test.json"
import { canEditServer, serverLifecycle } from "./server-lifecycle"

it("interprets every state emitted by the API", () => {
  expectTypeOf<keyof typeof cases.job>().toEqualTypeOf<JobDto["state"]>()
  expectTypeOf<keyof typeof cases.server>().toEqualTypeOf<ServerState>()

  for (const state of Object.keys(cases.job) as JobDto["state"][]) {
    expect(jobPhase(state)).toBe(cases.job[state])
    expect(isTerminalJob(state)).toBe(cases.job[state] !== "active")
  }
  for (const state of Object.keys(cases.server) as ServerState[]) {
    expect(serverLifecycle[state].phase).toBe(cases.server[state])
    expect(canEditServer(state)).toBe(["online", "offline"].includes(cases.server[state]))
  }
})
