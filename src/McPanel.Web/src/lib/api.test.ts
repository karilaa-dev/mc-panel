import { afterEach, describe, expect, it, vi } from "vitest"

interface FetchCall {
  url: string
  method: string
  token: string | null
}

function response(body?: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(body === undefined ? undefined : { "Content-Type": "application/json" }),
    json: async () => body,
    text: async () => body === undefined ? "" : JSON.stringify(body),
  } as Response
}

function installFetchMock() {
  const calls: FetchCall[] = []
  let issuedTokens = 0
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method?.toUpperCase() ?? "GET"
    const token = new Headers(init?.headers).get("X-XSRF-TOKEN")
    calls.push({ url, method, token })
    if (url.endsWith("/auth/antiforgery")) {
      issuedTokens += 1
      return response({ token: `request-token-${issuedTokens}` })
    }
    if (url.endsWith("/auth/setup") || url.endsWith("/auth/login")) {
      return response({ username: "admin" })
    }
    return response(undefined, 204)
  })
  vi.stubGlobal("fetch", fetchMock)
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it("downloads image bytes using the authenticated file endpoint", async () => {
  const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "application/octet-stream" })
  const fetchMock = vi.fn().mockResolvedValue({ ...response(), blob: async () => blob })
  vi.stubGlobal("fetch", fetchMock)
  const { api } = await import("@/lib/api")
  const signal = new AbortController().signal
  expect(await api.downloadFile("server-id", "icons/server image.png", signal)).toBe(blob)
  expect(fetchMock).toHaveBeenCalledWith("/api/v1/servers/server-id/files/download?path=icons%2Fserver%20image.png", expect.objectContaining({ credentials: "same-origin", signal: expect.any(AbortSignal) }))
})

it("propagates reader cancellation and distinguishes request timeouts from ambiguous writes", async ()=>{
  vi.useFakeTimers()
  try {
    const fetcher = vi.fn((url:string, init:RequestInit) => {
      if (url.endsWith("/antiforgery")) return Promise.resolve(response({token:"token"}))
      return new Promise<Response>((_,reject)=>init.signal?.addEventListener("abort",()=>reject(new DOMException("Canceled","AbortError"))))
    })
    vi.stubGlobal("fetch", fetcher)
    const {api} = await import("@/lib/api")
    const controller = new AbortController()
    const read = expect(api.servers({signal:controller.signal})).rejects.toMatchObject({name:"AbortError"})
    controller.abort()
    await read
    const slow = expect(api.host()).rejects.toMatchObject({code:"TIMEOUT"})
    await vi.advanceTimersByTimeAsync(30_000)
    await slow
    const write = expect(api.lifecycle("server","start")).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"})
    await vi.advanceTimersByTimeAsync(120_000)
    await write
    expect(fetcher.mock.calls.filter(([url])=>url.endsWith("/actions/start"))).toHaveLength(1)
  } finally { vi.useRealTimers() }
})

it("keeps service error messages and identifies an unavailable API even without a response body",async()=>{
  const {api}=await import("@/lib/api")
  vi.stubGlobal("fetch",vi.fn()
    .mockResolvedValueOnce(response({message:"The runtime is restarting."},503))
    .mockResolvedValueOnce(response(undefined,503))
    .mockResolvedValueOnce(response({message:{bad:true}},500)))
  await expect(api.servers()).rejects.toThrow("The runtime is restarting.")
  await expect(api.servers()).rejects.toThrow(/temporarily unavailable/)
  await expect(api.servers()).rejects.toThrow(/HTTP 500/)
})

it("handles image download failures through the normal session-expiry path", async () => {
  const expired = vi.fn()
  window.addEventListener("mcpanel-session-expired", expired)
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ detail: "Sign in again" }, 401)))
  try {
    const { api } = await import("@/lib/api")
    await expect(api.downloadFile("server-id", "icon.png")).rejects.toThrow("Sign in again")
    expect(expired).toHaveBeenCalledOnce()
  } finally { window.removeEventListener("mcpanel-session-expired", expired) }
})

describe("API antiforgery token lifecycle", () => {
  it("refreshes the anonymous request token after login", async () => {
    const calls = installFetchMock()
    const { api } = await import("@/lib/api")

    await api.login({ username: "admin", password: "correct horse battery staple" })
    await api.changePassword({ currentPassword: "old password value", newPassword: "new password value" })

    expect(calls.filter((call) => call.url.endsWith("/auth/antiforgery"))).toHaveLength(2)
    expect(calls.find((call) => call.url.endsWith("/auth/login"))?.token).toBe("request-token-1")
    expect(calls.find((call) => call.url.endsWith("/auth/password"))?.token).toBe("request-token-2")
  })

  it("refreshes the anonymous request token after initial setup", async () => {
    const calls = installFetchMock()
    const { api } = await import("@/lib/api")

    await api.setup({ token: "installer-token", username: "admin", password: "correct horse battery staple" })
    await api.rescanJava()

    expect(calls.filter((call) => call.url.endsWith("/auth/antiforgery"))).toHaveLength(2)
    expect(calls.find((call) => call.url.endsWith("/auth/setup"))?.token).toBe("request-token-1")
    expect(calls.find((call) => call.url.endsWith("/java/rescan"))?.token).toBe("request-token-2")
  })

  it("discards the authenticated request token after logout", async () => {
    const calls = installFetchMock()
    const { api } = await import("@/lib/api")

    await api.changePassword({ currentPassword: "old password value", newPassword: "new password value" })
    await api.logout()
    await api.command("server-id", "list")

    expect(calls.filter((call) => call.url.endsWith("/auth/antiforgery"))).toHaveLength(2)
    expect(calls.find((call) => call.url.endsWith("/auth/logout"))?.token).toBe("request-token-1")
    expect(calls.find((call) => call.url.endsWith("/console"))?.token).toBe("request-token-2")
  })
})

it("reports expired authentication centrally without treating it as empty data", async () => {
  const expired = vi.fn()
  window.addEventListener("mcpanel-session-expired", expired)
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ message: "Session expired" }, 401)))
  try {
    const { api } = await import("@/lib/api")
    await expect(api.servers()).rejects.toThrow()
    expect(expired).toHaveBeenCalledOnce()
  } finally { window.removeEventListener("mcpanel-session-expired", expired) }
})

it("confirms a lost file save from the original receipt without resending the body", async () => {
  let receipt = ""
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/antiforgery")) return response({ token: "token" })
    if (init.method === "PUT") {
      receipt = new Headers(init.headers).get("X-McPanel-Write-Id")!
      throw new TypeError("Connection closed")
    }
    expect(url).toBe(`/api/v1/write-receipts/${receipt}`)
    expect(init.body).toBeUndefined()
    return response({ status: 204 })
  })
  vi.stubGlobal("fetch", fetcher)
  const { api } = await import("@/lib/api")
  await expect(api.saveFile("one", "note.txt", "private", "rev")).resolves.toBeUndefined()
  expect(receipt).toMatch(/^[\da-f-]{36}$/)
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1)
})

it("keeps an unavailable receipt ambiguous and never fabricates a response body", async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(response({token:"token"}))
    .mockResolvedValueOnce(response(undefined, 502))
    .mockResolvedValueOnce(response({status:null}))
    .mockRejectedValueOnce(new TypeError("lost reply"))
    .mockResolvedValueOnce(response({status:200}))
  vi.stubGlobal("fetch", fetcher)
  const { api } = await import("@/lib/api")
  await expect(api.deleteFile("one","note","rev")).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"})
  await expect(api.setServerPublicAddress("one","example.com","rev")).rejects.toMatchObject({code:"WRITE_ACCEPTED"})
  expect(fetcher).toHaveBeenCalledTimes(5)
})
