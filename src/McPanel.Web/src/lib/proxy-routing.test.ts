import { describe, expect, it } from "vitest"
import { afterRemoval, destination, duplicates, hostname, matchingRoute } from "./proxy-routing"
import { gateMinimum, gateIssues } from "./gate-validation"
import { gateWriteDraft } from "./contracts"
import { makeGateStatus, makeServer } from "@/test-helpers"

describe("routing drafts", () => {
  it("uses one local-server identity for IPv6, IPv4 and localhost including default ports", () => {
    for (const name of ["[::1]:25565", "::1", "[0:0:0:0:0:0:0:1]", "LOCALHOST", "127.0.0.1:25565"])
      expect(destination(name)?.key).toBe("localhost:25565")
    expect(destination("[2001:db8::1]:25575")?.key).toBe("[2001:db8::1]:25575")
    expect(destination("[::1]:0")).toBeUndefined()
    expect(destination("play.example.com:65536")).toBeUndefined()
    for (const value of ["play.example:2", "https://play.example", "play.example/", "foo#x", "a..b", "a@b", "/play"])
      expect(hostname(value)).toBeUndefined()
    expect(duplicates(["example.com", "EXAMPLE.com"].map(hostname)).size).toBe(1)
  })
  it("handles forced hosts in priority order and never invents a Lite fallback", () => {
    const rules = [{ hostname: "games.example", servers: ["a", "b"] }]
    expect(matchingRoute("GAMES.example", rules, ["b"]).targets).toEqual(["a", "b"])
    expect(matchingRoute("default.example", rules, []).targets).toEqual([])
    expect(matchingRoute("default.example", rules, ["b"]).targets).toEqual(["b"])
    expect(afterRemoval(["a", "b", "c"], "a", "c")).toEqual(["c", "b"])
    expect(afterRemoval(["a", "b", "c"], "b", "c")).toEqual(["a", "c"])
  })
  it("validates stored fields and previews resource limits even with helpers hidden", () => {
    const gate = makeGateStatus({ hostMemoryLimitMb: 2048, controlPort: 31000 })
    const form = gateWriteDraft(gate, { memoryMb: 256 })
    const server = makeServer({ id: gate.serverId, kind: "Gate", memoryMb: 256 })
    expect(gateIssues(form, gate, server, [])).toEqual([])
    Object.assign(form, { listenerPort: 31000, classicForwardingMode: "Legacy" })
    Object.assign(form.classic, {
      viaEnabled: true,
      viaBind: "[::1]:31000",
      bedrockEnabled: true,
      bedrockManagedEnabled: true,
      bedrockConfigOverridesJson: "[]",
      bedrockBackendFloodgateEnabled: true,
      loginsQuotaOps: 0,
      compressionLevel: 10,
      connectionTimeout: "5",
      proxyProtocolTrustedProxies: ["192.0.2.1/33"],
      bedrockManagedJavaPath: "",
    })
    expect(gateMinimum(form)).toBe(1536)
    expect(gateIssues(form, gate, server, []).map((item) => item.key)).toEqual(
      expect.arrayContaining([
        "listenerPort",
        "memoryMb",
        "viaBind",
        "bedrockConfigOverridesJson",
        "bedrockBackendFloodgateEnabled",
        "classicForwardingMode",
        "loginsQuotaOps",
        "compressionLevel",
        "connectionTimeout",
        "proxyProtocolTrustedProxies",
        "bedrockManagedJavaPath",
      ])
    )
    form.mode = "Lite"
    expect(gateMinimum(form)).toBe(256)
    expect(gateIssues(form, gate, server, []).some((item) => item.key === "bedrockConfigOverridesJson")).toBe(true)
  })
})
