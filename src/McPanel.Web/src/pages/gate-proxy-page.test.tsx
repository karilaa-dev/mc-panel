import { act,fireEvent,screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { defaultGateClassicConfiguration } from "@/lib/contracts"
import { GateProxyPage } from "@/pages/gate-proxy-page"
import {makeGateStatus, makeServer, renderRoute, renderDataRoute} from "@/test-helpers"

vi.mock("@/lib/api", () => ({ api: {
  servers:vi.fn().mockResolvedValue([]),job:vi.fn(),gateVersions: vi.fn(), gate: vi.fn(), server: vi.fn(), updateGate: vi.fn(), saveGate: vi.fn(),
  revealGateSecret: vi.fn(), generateGateSecret: vi.fn(),
  checkGateBackends: vi.fn(),
} }))
const mockedApi = vi.mocked(api)
const gateServer = makeServer({ id: "gate-1", name: "Edge Gate", kind: "Gate", version: "0.71.1", memoryMb: 256, maxPlayers: 0, addressRevision: "address-1" })
const status = makeGateStatus()
const renderPage = () => renderRoute("/servers/gate-1/gate", "/servers/:serverId/gate", <GateProxyPage />)

describe("GateProxyPage", () => {
  beforeEach(() => {
    mockedApi.gateVersions.mockResolvedValue(["0.73.0", "0.72.6", "0.71.1"])
    mockedApi.gate.mockResolvedValue(status)
    mockedApi.server.mockResolvedValue(gateServer)
    mockedApi.saveGate.mockResolvedValue(status)
    mockedApi.checkGateBackends.mockResolvedValue([])
    mockedApi.generateGateSecret.mockResolvedValue({ secret: "generated-secret", generatedAt: "2026-08-08T00:00:00Z" })
  })

  it("rebases untouched fields, resolves an overlapping listener and guards a server switch",async()=>{
    const user=userEvent.setup()
    const {client,router}=renderDataRoute("/servers/gate-1/gate",[
      {path:"/servers/:serverId/gate",element:<GateProxyPage/>},{path:"/servers/:id",element:<p>Another server</p>},
    ])
    const port=await screen.findByRole("spinbutton",{name:"Listener port"})
    fireEvent.change(port,{target:{value:"25590"}})
    const refreshed=makeGateStatus({configuration:{startOnBoot:true,revision:"other"}})
    await act(async()=>{client.setQueryData(["gate","gate-1"],refreshed)})
    await waitFor(()=>expect(screen.getByRole("switch",{name:"Start on boot"})).toBeChecked())
    expect(port).toHaveValue(25590)
    const concurrent=makeGateStatus({configuration:{startOnBoot:true,listenerPort:25601,revision:"remote"}})
    await act(async()=>{client.setQueryData(["gate","gate-1"],concurrent)})
    expect(await screen.findByRole("heading",{name:"Saved configuration changed"})).toBeVisible()
    expect(screen.getByRole("button",{name:"Save settings"})).toBeDisabled()
    expect(screen.getByText("25601")).toBeVisible()
    await user.click(screen.getByRole("button",{name:"Keep my edit"}))
    await user.click(screen.getByRole("tab",{name:"Players"}))
    expect(router.state.location.search).toBe("?tab=players")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await act(async()=>{await router.navigate("/servers/another")})
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Discard unsaved changes?")
    await user.click(screen.getByRole("button",{name:"Keep editing"}))
    await user.click(screen.getByRole("button",{name:"Save settings"}))
    await waitFor(()=>expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1",expect.objectContaining({listenerPort:25590,startOnBoot:true,expectedRevision:"remote"})))
  })
  it("retains a new edit made while another listener value was being saved",async()=>{
    const user=userEvent.setup()
    let resolve!:(value:typeof status)=>void
    mockedApi.saveGate.mockImplementationOnce(()=>new Promise(done=>{resolve=done}))
    renderPage()
    const port=await screen.findByRole("spinbutton",{name:"Listener port"})
    fireEvent.change(port,{target:{value:"25590"}})
    await user.click(screen.getByRole("button",{name:"Save settings"}))
    fireEvent.change(port,{target:{value:"25591"}})
    await act(async()=>resolve(makeGateStatus({configuration:{listenerPort:25590,revision:"saved"}})))
    expect(port).toHaveValue(25591)
    expect(screen.queryByText("Saved configuration changed")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button",{name:"Save settings"}))
    await waitFor(()=>expect(mockedApi.saveGate).toHaveBeenLastCalledWith("gate-1",expect.objectContaining({listenerPort:25591,expectedRevision:"saved"})))
  })
  it("finds invalid override JSON from a different tab and expands its advanced section",async()=>{
    const user=userEvent.setup()
    mockedApi.gate.mockResolvedValue(makeGateStatus({configuration:{classic:{...defaultGateClassicConfiguration,bedrockEnabled:true}}}))
    renderPage()
    await user.click(await screen.findByRole("tab",{name:"Compatibility"}))
    await user.click(screen.getByRole("button",{name:"Show bedrock overrides"}))
    fireEvent.change(screen.getByRole("textbox",{name:"Geyser config overrides"}),{target:{value:"{"}})
    await user.click(screen.getByRole("tab",{name:"Maintenance"}))
    expect(screen.getByRole("button",{name:"Save settings"})).toBeDisabled()
    await user.click(screen.getByRole("button",{name:"Review first field"}))
    const json=screen.getByRole("textbox",{name:"Geyser config overrides"})
    expect(json).toHaveFocus()
    expect(json).toHaveAttribute("aria-invalid","true")
    fireEvent.change(json,{target:{value:"{}"}})
    expect(screen.getByRole("button",{name:"Save settings"})).toBeDisabled()
    fireEvent.change(json,{target:{value:'{"debug-mode":true}'}})
    expect(screen.getByRole("button",{name:"Save settings"})).toBeEnabled()
  })
  it("distinguishes the installed release, effective version and unhealthy control check",async()=>{
    mockedApi.gate.mockResolvedValue(makeGateStatus({runtime:{...status.runtime,state:"Running",effectiveVersion:"0.70.0",listenerReady:true,controlReady:false}}))
    renderPage()
    await userEvent.click(await screen.findByRole("tab",{name:"Maintenance"}))
    expect(screen.getByText("Installed · 0.71.1")).toBeVisible()
    expect(screen.getByText("Running · 0.70.0")).toBeVisible()
    expect(screen.getByText("TCP 25565 · Open")).toBeVisible()
    expect(screen.getByText("Control API · Unavailable")).toBeVisible()
  })
  it("keeps backend management off the settings page and removes acknowledgement checkboxes", async () => {
    renderPage()

    expect(await screen.findByText("Proxy mode and listener")).toBeVisible()
    expect(screen.queryByText("Selected backends")).not.toBeInTheDocument()
    expect(screen.queryByText(/I configured every selected backend/i)).not.toBeInTheDocument()
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    expect(screen.queryByText(/acknowledgement is invalidated/i)).not.toBeInTheDocument()
  })

  it("queues the selected Gate version after confirmation", async () => {
    mockedApi.job.mockResolvedValue({id:"version-job",type:"GateUpdate",state:"Completed",progress:100})
    mockedApi.updateGate.mockResolvedValue({ id: "version-job", type: "GateUpdate", state: "Queued", progress: 0 })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("tab", { name: "Maintenance" }))
    await user.click(screen.getByRole("combobox", { name: "Gate release" }))
    await user.click(await screen.findByRole("option", { name: "0.72.6" }))
    await user.click(screen.getByRole("button", { name: "Change Gate version" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Install Gate 0.72.6?")
    await user.click(screen.getByRole("button", { name: "Queue version change" }))
    await waitFor(() => expect(mockedApi.updateGate).toHaveBeenCalledWith("gate-1", true, "0.72.6"))
    expect(await screen.findByRole("link",{name:"View version job"})).toHaveAttribute("href","/activity?job=version-job")
  })

  it("checks proposed forwarding settings before they are saved", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("tab", { name: "Players" }))
    await user.click(screen.getByRole("button", { name: "Legacy" }))
    await waitFor(() => expect(mockedApi.checkGateBackends).toHaveBeenCalledWith("gate-1", expect.objectContaining({ mode: "Classic", classicForwardingMode: "Legacy" }), expect.any(AbortSignal)))
    expect(mockedApi.saveGate).not.toHaveBeenCalled()
  })

  it("saves the selected Gate RAM and provides no backend preparation action", async () => {
    const user = userEvent.setup()
    renderPage()
    const memory = await screen.findByRole("spinbutton", { name: "RAM limit (MiB)" })
    await user.clear(memory)
    await user.type(memory, "1024")
    await user.click(screen.getByRole("button", { name: "Save settings" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ memoryMb: 1024 })))
    expect(screen.queryByRole("button", { name: /Prepare backend/i })).not.toBeInTheDocument()
  })

  it("requires a stopped Gate and a valid RAM limit", async () => {
    mockedApi.server.mockResolvedValue({ ...gateServer, state: "Running" })
    renderPage()
    expect(await screen.findByRole("spinbutton", { name: "RAM limit (MiB)" })).toBeDisabled()
  })

  it("shows backend connection problems and release fetch failures", async () => {
    mockedApi.gate.mockResolvedValue({ ...status, connectionProblems: ["Vanilla world requires online authentication. Use Lite."] })
    mockedApi.gateVersions.mockRejectedValue(new Error("Release service unavailable"))
    renderPage()
    expect(await screen.findByText("Backend setup prevents joining")).toBeVisible()
    expect(screen.getByText("Vanilla world requires online authentication. Use Lite.")).toBeVisible()
    await userEvent.setup().click(screen.getByRole("tab", { name: "Maintenance" }))
    expect(await screen.findByText("Release service unavailable")).toBeVisible()
    expect(screen.getByRole("button", { name: "Change Gate version" })).toBeDisabled()
  })

  it("generates the first forwarding secret without a replacement confirmation", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Players" }))
    await user.click(await screen.findByRole("button", { name: "Generate secret" }))

    await waitFor(() => expect(mockedApi.generateGateSecret).toHaveBeenCalledWith("gate-1", "velocity", false))
    expect(await screen.findByDisplayValue("generated-secret")).toBeVisible()
    await user.click(screen.getByText("BungeeGuard"))
    expect(screen.queryByDisplayValue("generated-secret")).not.toBeInTheDocument()
    expect(screen.getByText("BungeeGuard secret")).toBeVisible()
  })

  it("confirms before replacing an existing forwarding secret", async () => {
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, hasVelocitySecret: true } })
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Players" }))
    await user.click(await screen.findByRole("button", { name: "Generate new secret" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Replace the existing Velocity secret?")
    await user.click(screen.getByRole("button", { name: "Generate new secret" }))

    await waitFor(() => expect(mockedApi.generateGateSecret).toHaveBeenCalledWith("gate-1", "velocity", true))
  })

  it("saves proxy settings without changing backend membership", async () => {
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole("button", { name: "Save settings" })
    expect(button).toBeDisabled()
    fireEvent.change(screen.getByRole("spinbutton",{name:"RAM limit (MiB)"}),{target:{value:"1024"}})
    expect(button).toBeEnabled()
    await user.click(button)
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ backendServerIds: ["server-1"], externalBackends: [], classic: defaultGateClassicConfiguration })))
  })

  it("hides Classic-only categories in Lite while maintenance stays available", async () => {
    mockedApi.gate.mockResolvedValue({ ...status, configuration: { ...status.configuration, mode: "Lite" } })
    renderPage()

    expect(await screen.findByRole("tab", { name: "General" })).toBeVisible()
    expect(screen.queryByRole("tab", { name: "Players" })).not.toBeInTheDocument()
    expect(screen.getByText("Player features require Classic mode")).toBeVisible()
    for (const name of ["Server list", "Compatibility", "Network"]) expect(screen.queryByRole("tab", { name })).not.toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Maintenance" })).toBeVisible()
  })

  it("keeps advanced controls with their feature and preserves edits across categories", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Players" }))
    expect(screen.queryByRole("textbox", { name: "Session server URL" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Show authentication details" }))
    await user.type(screen.getByRole("textbox", { name: "Session server URL" }), "https://session.example/hasJoined")
    await user.click(screen.getByRole("tab", { name: "Network" }))

    const connectionTimeout = screen.getByRole("textbox", { name: "Connection timeout" })
    await user.clear(connectionTimeout)
    await user.type(connectionTimeout, "12s")
    await user.click(screen.getByRole("button", { name: "Save settings" }))

    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ classic: expect.objectContaining({ connectionTimeout: "12s", sessionServerUrl: "https://session.example/hasJoined" }) })))
  })

  it("groups player identity separately from server list appearance and query", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Players" }))

    expect(screen.getByRole("switch", { name: "Force key authentication" })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Edit MOTD" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Server list" }))
    expect(screen.getByText("Server list appearance")).toBeVisible()
    expect(screen.getByRole("switch", { name: "Enable GameSpy query" })).toBeVisible()
    expect(screen.getByRole("button", { name: "Edit MOTD" })).toBeVisible()
    expect(screen.queryByRole("textbox", { name: "MOTD message" })).not.toBeInTheDocument()
    expect(screen.queryByText("Authentication details")).not.toBeInTheDocument()
  })

  it("applies MOTD popup changes to the Gate settings request", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Server list" }))
    await user.click(screen.getByRole("button", { name: "Edit MOTD" }))
    const message = screen.getByRole("textbox", { name: "MOTD message" })
    await user.clear(message)
    await user.type(message, "§aA green Gate")
    await user.click(screen.getByRole("button", { name: "Apply MOTD" }))
    await user.click(screen.getByRole("button", { name: "Save settings" }))

    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ classic: expect.objectContaining({ motd: "§aA green Gate" }) })))
  })

  it("shows setting descriptions from the help control", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Players" }))
    await user.hover(screen.getByRole("button", { name: "About Online mode" }))

    expect(await screen.findByText(/Authenticate Java players with Mojang/)).toBeVisible()
  })

  it("shows friendly labels for selected Classic list values", async () => {
    mockedApi.gate.mockResolvedValue({
      ...status,
      configuration: {
        ...status.configuration,
        classic: {
          ...defaultGateClassicConfiguration,
          bedrockEnabled: true,
          bedrockManagedEnabled: true,
        },
      },
    })
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Compatibility" }))

    expect(screen.getByRole("combobox", { name: "Managed engine" })).toHaveTextContent("Geyserlite")
    expect(screen.getByRole("combobox", { name: "Geyserlite mode" })).toHaveTextContent("Subprocess")
  })
  it("keeps the current category after saving a new revision", async () => {
    mockedApi.saveGate.mockResolvedValue({ ...status, configuration: { ...status.configuration, revision: "revision-2" } })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("tab", { name: "Network" }))
    fireEvent.change(screen.getByRole("textbox",{name:"Connection timeout"}),{target:{value:"8s"}})
    await user.click(screen.getByRole("button", { name: "Save settings" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalled())
    expect(screen.getByRole("tab", { name: "Network" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("textbox", { name: "Connection timeout" })).toBeVisible()
  })

  it("links compatibility memory requirements to the RAM control without losing feature edits", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("tab", { name: "Compatibility" }))
    await user.click(screen.getByRole("switch", { name: "Via protocol translation" }))
    expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Review RAM limit" }))
    const memory = screen.getByRole("spinbutton", { name: "RAM limit (MiB)" })
    await user.clear(memory)
    await user.type(memory, "768")
    await user.click(screen.getByRole("tab", { name: "Compatibility" }))
    expect(screen.getByRole("switch", { name: "Via protocol translation" })).toBeChecked()
    await user.click(screen.getByRole("button", { name: "Save settings" }))
    await waitFor(() => expect(mockedApi.saveGate).toHaveBeenCalledWith("gate-1", expect.objectContaining({ memoryMb: 768, classic: expect.objectContaining({ viaEnabled: true }) })))
  })

})
