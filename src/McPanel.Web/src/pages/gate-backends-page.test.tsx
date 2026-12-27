import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { defaultGateClassicConfiguration } from "@/lib/contracts"
import { GateBackendsPage } from "@/pages/gate-backends-page"
import {makeGateStatus,makeServer,renderRoute,createTestQueryClient} from "@/test-helpers"

vi.mock("@/lib/api", () => ({ api: { gate: vi.fn(), servers: vi.fn(), saveGate: vi.fn(), checkGateBackends: vi.fn() } }))
const mockedApi = vi.mocked(api)
const gateServer = makeServer({ id: "gate-1", name: "Edge Gate", kind: "Gate", version: "0.71.1", memoryMb: 256, maxPlayers: 0 })
const lobby = makeServer({ id: "server-1", name: "Lobby", port: 25566 })
const status = makeGateStatus({
  configuration: { mode: "Lite" },
  routes: [{ serverId: "server-1", serverName: "Lobby", backendAddress: "127.0.0.1:25566", routeKind: "Direct", backendKind: "Managed" }],
})
const renderPage = () => renderRoute("/servers/gate-1/backends", "/servers/:serverId/backends", <GateBackendsPage />)

describe("GateBackendsPage", () => {
  beforeEach(() => {
    mockedApi.gate.mockResolvedValue(status)
    mockedApi.servers.mockResolvedValue([gateServer, lobby])
    mockedApi.saveGate.mockResolvedValue(status)
    mockedApi.checkGateBackends.mockResolvedValue([{ serverId: lobby.id, serverName: lobby.name, backendKind: "Managed", problems: [], warnings: [] }])
  })

  it("retains hostname edits through a failed refresh and a new proxy revision",async()=>{
    const user=userEvent.setup()
    const client=createTestQueryClient()
    renderRoute("/servers/gate-1/backends","/servers/:serverId/backends",<GateBackendsPage/>,{client})
    const host=await screen.findByRole("textbox",{name:"Hostname for Lobby"})
    await user.type(host,"draft.example")
    mockedApi.servers.mockRejectedValueOnce(new Error("Offline"))
    await client.invalidateQueries({queryKey:["servers"]})
    expect(await screen.findByText("Could not refresh servers")).toBeVisible()
    expect(host).toHaveValue("draft.example")
    expect(screen.getByRole("button",{name:"Save backends"})).toBeDisabled()
    mockedApi.gate.mockResolvedValue({...status,configuration:{...status.configuration,listenerPort:25599,revision:"remote"}})
    await Promise.all([client.invalidateQueries({queryKey:["gate","gate-1"]}),client.invalidateQueries({queryKey:["servers"]})])
    await waitFor(()=>expect(screen.getByRole("button",{name:"Save backends"})).toBeEnabled())
    expect(host).toHaveValue("draft.example")
    await user.click(screen.getByRole("button",{name:"Save backends"}))
    await waitFor(()=>expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1",expect.objectContaining({expectedRevision:"remote",listenerPort:25599,backendHostnames:{"server-1":"draft.example"}})))
  })

  it("checks unsaved backend selections and shows actionable problems", async () => {
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, backendServerIds: [], defaultServerId: null } })
    mockedApi.checkGateBackends.mockResolvedValue([{ serverId: lobby.id, serverName: lobby.name, backendKind: "Managed", problems: ["Disable proxies.velocity.enabled for Lite."], warnings: [] }])
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Add backend" }))
    await user.click(screen.getByRole("combobox", { name: "Server" }))
    await user.click(await screen.findByRole("option", { name: "Lobby · Paper" }))
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    expect(screen.getByRole("radio", { name: "Default backend for Lobby" })).toBeChecked()
    expect(await screen.findByText("Disable proxies.velocity.enabled for Lite.")).toBeVisible()
    expect(screen.getByText("Needs changes")).toBeVisible()
    expect(mockedApi.checkGateBackends).toHaveBeenCalledWith("gate-1", expect.objectContaining({ mode: "Lite", backendServerIds: ["server-1"] }), expect.any(AbortSignal))
    expect(mockedApi.saveGate).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Remove Lobby" }))
    await user.click(screen.getByRole("button",{name:"Remove from draft"}))
    expect(screen.queryByText("Disable proxies.velocity.enabled for Lite.")).not.toBeInTheDocument()
  })

  it("shows failed checks and allows a fresh check", async () => {
    mockedApi.checkGateBackends.mockRejectedValueOnce(new Error("Backend settings unavailable"))
    const user = userEvent.setup()
    renderPage()
    expect(await screen.findByText("Backend settings unavailable")).toBeVisible()
    expect(screen.queryByText("No mismatches found in saved backend settings.")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Check again" }))
    expect(await screen.findByText("No mismatches found in saved backend settings.")).toBeVisible()
  })

  it("shows only actionable rows in one compact table for multiple backends", async () => {
    const matching = { file: "server.properties", setting: "online-mode", currentValue: "false", expectedValue: "false", status: "Passed" as const, message: "Matches Gate." }
    mockedApi.checkGateBackends.mockResolvedValue([
      { serverId: lobby.id, serverName: lobby.name, backendKind: "Managed", problems: ["Use forwarding None for Vanilla."], warnings: [],
        runtimeNote: "Backend is running. Restart it if you change saved files.", settings: [matching,
          { ...matching, setting: "enforce-secure-profile", expectedValue: "Either value", status: "Info" },
          { file: "Server software", setting: "Player forwarding", currentValue: "None (Vanilla)", expectedValue: "Velocity", status: "Problem", message: "Use forwarding None for Vanilla." }] },
      { serverId: "second", serverName: "Survival", backendKind: "Managed", problems: [], warnings: ["Restrict direct access."], settings: [matching,
          { file: "server.properties", setting: "server-ip", currentValue: "0.0.0.0", expectedValue: "Loopback", status: "Warning", message: "Restrict direct access." }] },
      { serverId: "third", serverName: "Healthy backend", backendKind: "Managed", problems: [], warnings: [], settings: [matching] },
    ])
    renderPage()
    const table = await screen.findByRole("table", { name: "Backend mismatches" })
    expect(within(table).getAllByRole("row")).toHaveLength(3)
    expect(within(table).getByText("Lobby")).toBeVisible()
    expect(within(table).getByText("Survival")).toBeVisible()
    expect(within(table).getByText("None (Vanilla)")).toBeVisible()
    expect(within(table).getByText("Velocity")).toBeVisible()
    expect(within(table).getByText("Use forwarding None for Vanilla.")).toBeVisible()
    expect(within(table).queryByText("online-mode")).not.toBeInTheDocument()
    expect(within(table).queryByText("enforce-secure-profile")).not.toBeInTheDocument()
    expect(screen.queryByText("Healthy backend")).not.toBeInTheDocument()
    expect(screen.getByText("Backend is running. Restart it if you change saved files.")).not.toBeVisible()
    await userEvent.click(screen.getByText(/All affected backends/))
    expect(screen.getByText("Backend is running. Restart it if you change saved files.")).toBeVisible()
    expect(screen.getByRole("link",{name:"Open Healthy backend"})).toHaveAttribute("href","/servers/third")
    expect(screen.getByText("1 other backend has no mismatches.")).toBeVisible()
  })

  it("selects managed servers and adds an arbitrary backend address", async () => {
    const user = userEvent.setup()
    const { container } = renderPage()

    expect(await screen.findByRole("radio", { name: "Default backend for Lobby" })).toBeChecked()
    expect(container.querySelector(".max-w-6xl")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    await user.click(screen.getByRole("tab", { name: "External address" }))
    await user.type(screen.getByLabelText("Display name"), "Remote survival")
    await user.type(screen.getByLabelText("Backend address"), "mc.remote.example:25570")
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    expect(screen.getByDisplayValue("mc.remote.example:25570")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Save backends" }))

    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({
      backendServerIds: ["server-1"],
      externalBackends: [expect.objectContaining({ name: "Remote survival", address: "mc.remote.example:25570" })],
    })))
  })

  it("saves hostnames for managed and external destinations", async () => {
    const user = userEvent.setup()
    renderPage()
    const managedRow = await screen.findByRole("group", { name: "Backend Lobby" })
    await user.type(within(managedRow).getByRole("textbox", { name: "Hostname for Lobby" }), "lobby.example.com")
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    await user.click(screen.getByRole("tab", { name: "External address" }))
    await user.type(screen.getByLabelText("Display name"), "Remote")
    await user.type(screen.getByLabelText("Backend address"), "remote.internal:25566")
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    const externalRow = screen.getByRole("group", { name: "Backend Remote" })
    await user.type(within(externalRow).getByRole("textbox", { name: "Hostname for Remote" }), "remote.example.com")
    await user.click(screen.getByRole("button", { name: "Save backends" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalled())
    const request = mockedApi.saveGate.mock.calls[0][1]
    expect(request.backendHostnames).toEqual({ "server-1": "lobby.example.com", [request.externalBackends[0].id]: "remote.example.com" })
  })

  it("loads saved hostnames and clears a destination route explicitly", async () => {
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, backendHostnames: { "server-1": "lobby.example.com" } } })
    const user = userEvent.setup()
    renderPage()
    const hostname = await screen.findByRole("textbox", { name: "Hostname for Lobby" })
    expect(hostname).toHaveValue("lobby.example.com")
    await user.clear(hostname)
    await user.click(screen.getByRole("button", { name: "Save backends" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ backendHostnames: { "server-1": null } })))
  })

  it("omits removed destinations from the saved hostname assignments", async () => {
    const second = { ...lobby, id: "server-2", name: "Survival", port:25567 }
    mockedApi.servers.mockResolvedValue([gateServer, lobby, second])
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, backendServerIds: [lobby.id, second.id], backendHostnames: { [lobby.id]: "lobby.example.com", [second.id]: "survival.example.com" } } })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Remove Survival" }))
    expect(screen.getByText(/survival.example.com · dedicated rule removed/)).toBeVisible()
    await user.click(screen.getByRole("button",{name:"Remove from draft"}))
    expect(screen.queryByRole("textbox", { name: "Hostname for Survival" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Save backends" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ backendHostnames: { "server-1": "lobby.example.com" } })))
  })
  it("changes the default between managed and external rows and preserves other settings", async () => {
    const external = { id: "remote", name: "Remote", address: "remote.internal:25565" }
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, externalBackends: [external] } })
    const user = userEvent.setup()
    renderPage()
    expect(await screen.findByRole("button",{name:"Save backends"})).toBeDisabled()
    mockedApi.saveGate.mockImplementationOnce(async(_,request)=>({...status,configuration:{...status.configuration,...request,revision:"v2"}}))
    await user.click(await screen.findByRole("radio", { name: "Default backend for Remote" }))
    expect(screen.getByRole("radio", { name: "Default backend for Lobby" })).not.toBeChecked()
    await user.click(screen.getByRole("button", { name: "Save backends" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({
      defaultServerId: null, defaultExternalBackendId: "remote", mode: "Lite", classic: defaultGateClassicConfiguration,
    })))
    await user.click(screen.getByRole("radio", { name: "Default backend for Lobby" }))
    await user.click(screen.getByRole("button", { name: "Save backends" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenLastCalledWith("gate-1", expect.objectContaining({ defaultServerId: "server-1", defaultExternalBackendId: null })))
  })

  it("requires a new default after removing it and allows removed panel servers to be added again", async () => {
    const second = { ...lobby, id: "server-2", name: "Survival", port:25567 }
    mockedApi.servers.mockResolvedValue([gateServer, lobby, second])
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, backendServerIds: [lobby.id, second.id] } })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Remove Lobby" }))
    expect(screen.getByRole("button",{name:"Remove from draft"})).toBeDisabled()
    await user.click(screen.getByRole("combobox",{name:"Replacement default"}))
    await user.click(await screen.findByRole("option",{name:"Survival"}))
    await user.click(screen.getByRole("button",{name:"Remove from draft"}))
    expect(screen.queryByRole("group", { name: "Backend Lobby" })).not.toBeInTheDocument()
    expect(screen.getByRole("radio", { name: "Default backend for Survival" })).toBeChecked()
    expect(screen.getByRole("button", { name: "Save backends" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    await user.click(screen.getByRole("combobox", { name: "Server" }))
    const lobbyOption = await screen.findByRole("option", { name: "Lobby · Paper" })
    expect(lobbyOption).toBeVisible()
    expect(screen.queryByRole("option", { name: "Survival · Paper" })).not.toBeInTheDocument()
    await user.click(lobbyOption)
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    expect(screen.getAllByRole("radio")).toHaveLength(2)
    expect(screen.getByRole("radio", { name: "Default backend for Survival" })).toBeChecked()
  })

  it("makes the first external backend the default and disables save when the list is emptied", async () => {
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, backendServerIds: [], defaultServerId: null } })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Add backend" }))
    await user.click(screen.getByRole("tab", { name: "External address" }))
    await user.type(screen.getByLabelText("Display name"), "Remote")
    await user.type(screen.getByLabelText("Backend address"), "remote.internal")
    await user.click(screen.getByRole("button", { name: "Add backend" }))
    expect(screen.getByRole("radio", { name: "Default backend for Remote" })).toBeChecked()
    mockedApi.saveGate.mockImplementationOnce(async(_,request)=>({...status,configuration:{...status.configuration,...request,revision:"v2"}}))
    await user.click(screen.getByRole("button", { name: "Save backends" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalled())
    const request = mockedApi.saveGate.mock.calls[0][1]
    expect(request.defaultExternalBackendId).toBe(request.externalBackends[0].id)
    expect(request.defaultServerId).toBeNull()
    await user.click(screen.getByRole("button", { name: "Remove Remote" }))
    expect(screen.getByText(/This is the last backend/)).toBeVisible()
    await user.click(screen.getByRole("button",{name:"Remove from draft"}))
    expect(screen.getByRole("button", { name: "Save backends" })).toBeDisabled()
    expect(screen.getByText("No backends yet")).toBeVisible()
  })

})
