import { expect, it } from "vitest"
import { makeServer } from "@/test-helpers"
import { creationConflicts, requestIdentity, suggestedServer } from "./creation"

it("normalizes names and suggests free ports and names", () => {
  const servers = [makeServer({ name: "MY SERVER", port: 25565 }), makeServer({ name: "My server 2", port: 25566 })]
  expect(suggestedServer(servers, "My server")).toEqual({ name: "My server 3", port: 25567 })
  expect(creationConflicts(servers, " my server ", 25566)).toEqual({
    name: expect.any(String),
    port: expect.stringContaining("My server 2"),
  })
})
it("only reuses a creation request ID for an identical operation", () => {
  const identify = requestIdentity()
  const first = identify("gate", { port: 25565 })
  expect(identify.matches("gate", { port: 25566 })).toBe(false)
  expect(identify.matches("gate", { port: 25565 })).toBe(true)
  expect(identify("gate", { port: 25565 })).toEqual(first)
  const second = identify("gate", { port: 25566 })
  expect(second.clientRequestId).not.toBe(first.clientRequestId)
  expect(identify("pack", { port: 25566 }).clientRequestId).not.toBe(second.clientRequestId)
})
