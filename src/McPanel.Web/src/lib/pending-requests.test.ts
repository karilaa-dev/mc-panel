import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { clearPendingRequests, forgetRequest, pendingRequest, rememberRequest } from "./pending-requests"
import { createClientRequestId } from "./client-request-id"

function admin(username: string) {
  const client = new QueryClient()
  client.setQueryData(["auth-status"], { authenticated: true, admin: { username } })
  return client
}

describe("pending operation receipts", () => {
  afterEach(() => {
    clearPendingRequests()
    vi.useRealTimers()
  })
  it("isolates accounts, scopes and request generations and clears receipts on logout", () => {
    const first = admin("first")
    const key = createClientRequestId()
    const newer = createClientRequestId()
    rememberRequest(first, "s1", "Restore", key)
    expect(pendingRequest(admin("second"), "s1")).toBeUndefined()
    expect(pendingRequest(first, "s2")).toBeUndefined()
    expect(pendingRequest(admin("first"), "s1")?.requestId).toBe(key)
    rememberRequest(first, "s1", "Restore", newer)
    forgetRequest(first, "s1", key)
    expect(pendingRequest(first, "s1")?.requestId).toBe(newer)
    clearPendingRequests()
    expect(pendingRequest(first, "s1")).toBeUndefined()
  })
  it("expires old requests and ignores malformed storage", () => {
    const user = admin("first")
    vi.useFakeTimers()
    rememberRequest(user, "s1", "start", createClientRequestId())
    vi.advanceTimersByTime(31 * 60_000)
    expect(pendingRequest(user, "s1")).toBeUndefined()
    sessionStorage.setItem("mc-panel:operation-requests", "invalid")
    expect(pendingRequest(user, "s1")).toBeUndefined()
    rememberRequest(user, "s1", "start", "not a request id")
    expect(pendingRequest(user, "s1")).toBeUndefined()
  })
})
