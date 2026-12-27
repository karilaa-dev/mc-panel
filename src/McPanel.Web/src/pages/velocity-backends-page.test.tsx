import type { QueryClient } from "@tanstack/react-query"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { VelocityConfigurationDto } from "@/lib/contracts"
import { VelocityBackendsPage } from "@/pages/velocity-backends-page"
import { createTestQueryClient, makeServer, renderRoute } from "@/test-helpers"

vi.mock("@/lib/api", () => ({ api: { checkVelocityBackends:vi.fn().mockResolvedValue([]),velocity: vi.fn(), servers: vi.fn(), saveVelocity: vi.fn(), revealVelocitySecret: vi.fn(), generateVelocitySecret: vi.fn() } }))
const mockedApi = vi.mocked(api)
const proxy = makeServer({ id: "proxy-1", name: "Edge", kind: "Velocity", version: "3.5.1", memoryMb: 1024 })
const gate = makeServer({ id: "gate-1", name: "Other Gate", kind: "Gate", version: "0.71.1", port: 25570, memoryMb: 1024 })
const lobby = makeServer({ id: "server-1", name: "Survival World", port: 25566, memoryMb: 1024 })
const config: VelocityConfigurationDto = {
  serverId: "proxy-1", revision: "rev-1", port: 25565, servers: [], try: [], forcedHosts: [],
  forwardingMode: "NONE", onlineMode: true, hasForwardingSecret: true, restartRequired: false,
  warnings: ["Add at least one backend so players have a server to join."],
}

const renderPage = (client?: QueryClient) =>
  renderRoute("/servers/proxy-1/velocity", "/servers/:serverId/velocity", <VelocityBackendsPage />, { client })

describe("VelocityBackendsPage", () => {
  beforeEach(() => {
    mockedApi.velocity.mockResolvedValue(config)
    mockedApi.servers.mockResolvedValue([proxy, gate, lobby])
    mockedApi.saveVelocity.mockResolvedValue({ ...config, revision: "rev-2" })
    mockedApi.revealVelocitySecret.mockResolvedValue({ secret: "abc123" })
  })

  it("refreshes the server and dashboard restart state after generating a secret", async () => {
    const client = createTestQueryClient()
    client.setQueryData(["server", proxy.id], proxy)
    mockedApi.velocity.mockResolvedValue({ ...config, hasForwardingSecret: false })
    mockedApi.generateVelocitySecret.mockResolvedValue({ secret: "test-fixture" })
    renderPage(client)
    const button = await screen.findByRole("button", { name: "Generate secret" })
    const calls = mockedApi.servers.mock.calls.length
    await userEvent.click(button)
    await waitFor(() => {
      expect(client.getQueryState(["server", proxy.id])?.isInvalidated).toBe(true)
      expect(mockedApi.servers.mock.calls.length).toBeGreaterThan(calls)
    })
  })

  it("adds a panel server as the default backend and saves routing with forwarding", async () => {
    const user = userEvent.setup()
    renderPage()
    expect(await screen.findByText("Add at least one backend so players have a server to join.")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    await user.click(screen.getByRole("combobox", { name: "Server" }))
    // Proxies are never offered as backends.
    expect(screen.queryByRole("option", { name: /Other Gate/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("option", { name: /Edge/ })).not.toBeInTheDocument()
    await user.click(await screen.findByRole("option", { name: "Survival World · Paper · port 25566" }))
    await user.click(screen.getByRole("button", { name: "Add backend" }))

    expect(screen.getByRole("textbox", { name: "Name for backend 1" })).toHaveValue("survival-world")
    expect(screen.getByText("Default")).toBeVisible()
    await user.type(screen.getByLabelText("Hostname"), "play.example.com")
    await user.click(screen.getByRole("button", { name: "Add forced host" }))
    await user.click(screen.getByRole("combobox", { name: "Player forwarding" }))
    await user.click(await screen.findByRole("option", { name: "Modern" }))
    await user.click(screen.getByRole("button", { name: "Save configuration" }))

    await waitFor(() => expect(mockedApi.saveVelocity).toHaveBeenCalledWith("proxy-1", {
      expectedRevision: "rev-1", port: 25565, onlineMode: true, forwardingMode: "MODERN",
      servers: [{ name: "survival-world", address: "127.0.0.1:25566" }], try: ["survival-world"],
      forcedHosts: [{ hostname: "play.example.com", servers: ["survival-world"] }],
    }))
  })

  it("keeps unsaved edits through a failed refresh and retry", async () => {
    const client = createTestQueryClient()
    const user = userEvent.setup()
    renderPage(client)
    const port = await screen.findByRole("spinbutton", { name: "Listener port" })
    await user.clear(port)
    await user.type(port, "25570")

    mockedApi.velocity.mockRejectedValueOnce(new Error("Connection lost"))
    await client.invalidateQueries({ queryKey: ["velocity", config.serverId] })
    await screen.findByRole("alert")
    expect(screen.getByRole("spinbutton", { name: "Listener port" })).toHaveValue(25570)
    await user.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(port).toHaveValue(25570)
    expect(port).toBeInTheDocument()
  })

  it("keeps a saved revision when an earlier refresh finishes late", async () => {
    const client = createTestQueryClient()
    const key = ["velocity", config.serverId]
    const user = userEvent.setup()
    renderPage(client)
    const port = await screen.findByRole("spinbutton", { name: "Listener port" })
    let finishRefresh!: (value: VelocityConfigurationDto) => void
    mockedApi.velocity.mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve }))
    const refresh = client.invalidateQueries({ queryKey: key })
    const saved = { ...config, revision: "rev-2", port: 25580 }
    mockedApi.saveVelocity.mockResolvedValueOnce(saved)
    await user.clear(port)
    await user.type(port, String(saved.port))
    await user.click(screen.getByRole("button", { name: "Save configuration" }))
    await waitFor(() => expect(client.getQueryData(key)).toEqual(saved))

    finishRefresh(config)
    await refresh
    expect(client.getQueryData(key)).toEqual(saved)
    expect(port).toHaveValue(saved.port)
  })

  it("retains a draft until the operator reloads another writer’s changes", async () => {
    const client = createTestQueryClient()
    const user = userEvent.setup()
    renderPage(client)
    const port = await screen.findByRole("spinbutton", { name: "Listener port" })
    await user.clear(port)
    await user.type(port, "25570")
    mockedApi.velocity.mockResolvedValue({ ...config, revision: "rev-2", port: 25580 })
    await client.invalidateQueries({ queryKey: ["velocity", config.serverId] })

    const reload = await screen.findByRole("button", { name: "Reload saved configuration" })
    expect(port).toHaveValue(25570)
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled()
    await user.click(reload)
    expect(port).toHaveValue(25580)
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled()
  })

  it("renames and removes backends everywhere they are referenced", async () => {
    mockedApi.velocity.mockResolvedValue({
      ...config, servers: [{ name: "lobby", address: "127.0.0.1:25566", serverId: "server-1", serverName: "Survival World" }, { name: "events", address: "events.internal:25565" }],
      try: ["lobby", "events"], forcedHosts: [{ hostname: "events.example.com", servers: ["events"] }],
    })
    const user = userEvent.setup()
    renderPage()
    const name = await screen.findByRole("textbox", { name: "Name for backend 1" })
    expect(screen.getByText("Panel server Survival World · Paper")).toBeVisible()
    await user.clear(name)
    await user.type(name, "hub")
    await user.click(screen.getByRole("button", { name: "Move events up" }))
    await user.click(screen.getByRole("button", { name: "Remove events" }))
    expect(screen.getByText(/events.example.com · dedicated rule removed/)).toBeVisible()
    await user.click(screen.getByRole("combobox",{name:"Replacement default"}))
    await user.click(await screen.findByRole("option",{name:"hub"}))
    await user.click(screen.getByRole("button",{name:"Remove from draft"}))
    await user.click(screen.getByRole("button", { name: "Save configuration" }))

    await waitFor(() => expect(mockedApi.saveVelocity).toHaveBeenCalledWith("proxy-1", expect.objectContaining({
      servers: [{ name: "hub", address: "127.0.0.1:25566" }], try: ["hub"], forcedHosts: [],
    })))
  })

  it("keeps routes attached to their backend while a rename passes through another name", async () => {
    mockedApi.velocity.mockResolvedValue({
      ...config, servers: [{ name: "hub", address: "hub.internal:25565" }, { name: "h", address: "h.internal:25565" }],
      try: ["hub"], forcedHosts: [{ hostname: "h.example.com", servers: ["h", "hub"] }],
    })
    const user = userEvent.setup()
    renderPage()
    const name = await screen.findByRole("textbox", { name: "Name for backend 1" })
    await user.clear(name)
    await user.type(name, "h")
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled()
    await user.type(name, "ome")
    await user.click(screen.getByRole("button", { name: "Save configuration" }))
    await waitFor(() => expect(mockedApi.saveVelocity).toHaveBeenCalledWith("proxy-1", expect.objectContaining({
      try: ["home"], forcedHosts: [{ hostname: "h.example.com", servers: ["h", "home"] }],
    })))
  })

  it("recognizes local IPv6, previews a draft host and opens backend checks without leaking copied secrets",async()=>{
    mockedApi.velocity.mockResolvedValue({...config,servers:[{name:"local",address:"[::1]:25566"}],try:["local"]})
    mockedApi.checkVelocityBackends.mockResolvedValue([{serverId:lobby.id,serverName:"Survival World",backendKind:"Managed",
      problems:["Wrong mode"],warnings:[],settings:[{file:"server.properties",setting:"online-mode",expectedValue:"false",currentValue:"true",status:"Problem",message:"Review player authentication"}]}])
    const user=userEvent.setup()
    renderPage()
    expect(await screen.findByText(/Panel server Survival World/)).toBeVisible()
    expect(await screen.findByRole("link",{name:"server.properties"})).toHaveAttribute("href","/servers/server-1/properties")
    await user.click(screen.getByRole("button",{name:"Add backend"}))
    await user.click(screen.getByRole("tab",{name:"Panel server"}))
    expect(screen.getByText(/Every panel server is already a backend/)).toBeVisible()
    await user.type(screen.getByRole("textbox",{name:"Sample hostname"}),"play.example")
    expect(screen.getByText("1. local · [::1]:25566")).toBeVisible()
    await user.click(screen.getByRole("button",{name:"Reveal"}))
    expect(await screen.findByDisplayValue("abc123")).toBeVisible()
    await user.click(screen.getByRole("button",{name:"Copy"}))
    await waitFor(()=>expect(screen.queryByDisplayValue("abc123")).not.toBeInTheDocument())
    expect(screen.getByLabelText("Forwarding secret value")).toHaveAttribute("type","password")
  })

  it("blocks saving invalid names and reveals the forwarding secret on request", async () => {
    mockedApi.velocity.mockResolvedValue({ ...config, servers: [{ name: "lobby", address: "127.0.0.1:25566" }], try: ["lobby"] })
    const user = userEvent.setup()
    renderPage()
    const name = await screen.findByRole("textbox", { name: "Name for backend 1" })
    await user.clear(name)
    await user.type(name, "TRY")
    expect(screen.getByText(/reserves ‘try’/)).toBeVisible()
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled()
    await user.clear(name)
    await user.type(name, "has space")
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "Reveal" }))
    await waitFor(() => expect(screen.getByLabelText("Forwarding secret value")).toHaveValue("abc123"))
  })
})
