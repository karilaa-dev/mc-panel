import userEvent from "@testing-library/user-event"
import { act, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { ServerState, ServerSummaryDto } from "@/lib/contracts"
import { serverRam } from "@/lib/server-display"
import { ServerOverviewPage } from "@/pages/overview-page"
import { makeServer, renderRoute } from "@/test-helpers"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    players: vi.fn(),
    recentConsole: vi.fn(),
    command: vi.fn(),
    lifecycle: vi.fn(),
    updatePlan: vi.fn(),
    jobByRequest:vi.fn(),
    kill: vi.fn(),
    job: vi.fn(),
    deleteServer: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

const server = (state: ServerState) => makeServer({ state })

function renderPage(state: ServerState, changes: Partial<ServerSummaryDto> = {}) {
  mockedApi.server.mockResolvedValue(makeServer({ state, ...changes }))
  return renderRoute("/servers/server-1", "/servers/:serverId", <ServerOverviewPage />)
}

describe("ServerOverviewPage lifecycle controls", () => {
  beforeEach(() => {
    mockedApi.job.mockResolvedValue({id:"job-12345678",state:"Queued",type:"Start",progress:0})
    mockedApi.lifecycle.mockResolvedValue({ id: "job-12345678", type: "Lifecycle", state: "Queued", progress: 0 })
    mockedApi.kill.mockResolvedValue({ id: "job-12345678", type: "Kill", state: "Queued", progress: 0 })
    mockedApi.deleteServer.mockResolvedValue(undefined)
    mockedApi.recentConsole.mockResolvedValue([])
    mockedApi.players.mockResolvedValue([])
    mockedApi.command.mockResolvedValue(undefined)
  })

  it("shows Calcite's live cgroup limit separately from a change awaiting restart", async () => {
    const settings = makeServer({
      state: "Running", kind: "Calcite", memoryMb: 4096, memoryUsedMb: 700, processMemoryLimitMb: 2048,
      memoryEnforced: true, restartRequired: true,
    })
    renderPage("Running", settings)
    expect(await screen.findByText("Process budget 2048 MiB · Enforced · After restart 4096 MiB")).toBeVisible()
    expect(screen.getByText("/ 2048 MiB")).toBeInTheDocument()
    expect(serverRam(settings)).toBe("700 / 2048 MiB")
  })

  it("does not treat the saved Calcite memory as an observed limit without a live sample", async () => {
    const settings = makeServer({
      state: "Running", kind: "Calcite", memoryMb: 4096, memoryUsedMb: 700, memoryEnforced: true,
    })
    renderPage("Running", settings)
    expect(await screen.findByText("Live limit unavailable · Saved limit 4096 MiB")).toBeVisible()
    expect(screen.queryByText("/ 4096 MiB")).not.toBeInTheDocument()
    expect(serverRam(settings)).toBe("700 MiB")
  })

  it.each<{
    state: ServerState
    primary: string
    update: boolean
    restart: boolean
    kill: boolean
    remove: boolean
  }>([
    { state: "Installing", primary: "Installing…", update: false, restart: false, kill: false, remove: false },
    { state: "Stopped", primary: "Start", update: true, restart: false, kill: false, remove: true },
    { state: "Starting", primary: "Starting…", update: false, restart: false, kill: true, remove: false },
    { state: "Running", primary: "Stop", update: false, restart: true, kill: true, remove: false },
    { state: "Stopping", primary: "Stopping…", update: false, restart: false, kill: true, remove: false },
    { state: "BackingUp", primary: "Backing up…", update: false, restart: false, kill: false, remove: false },
    { state: "Updating", primary: "Updating…", update: false, restart: false, kill: false, remove: false },
    { state: "Crashed", primary: "Start", update: false, restart: false, kill: false, remove: true },
    { state: "Error", primary: "Error", update: false, restart: false, kill: false, remove: true },
  ])("gates actions while the server is $state", async ({ state, primary, update, restart, kill, remove }) => {
    renderPage(state)
    const title = await screen.findByText("Test server")
    expect(within(title.parentElement!).getByText(state === "BackingUp" ? "Backing up" : state)).toBeVisible()

    expect(screen.getByRole("button", { name: "Update" }).matches(":disabled, [aria-disabled=true]")).toBe(!update)
    expect(screen.getByRole("button", { name: "Restart" }).matches(":disabled, [aria-disabled=true]")).toBe(!restart)
    expect(screen.getByRole("button", { name: primary }).matches(":disabled, [aria-disabled=true]")).toBe(!["Start", "Stop"].includes(primary))
    expect(screen.queryByRole("button", { name: "Stop immediately" }) !== null).toBe(kill)
    expect(screen.queryByRole("button", { name: "Delete server" }) !== null).toBe(remove)
    if (!["Start"].includes(primary)) expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument()
  })

  it("reviews the actual launcher and sends the reviewed revision with the update",async()=>{
    const user=userEvent.setup()
    mockedApi.updatePlan.mockResolvedValueOnce({release:"567",host:"example.invalid",files:"bin/paper.jar",revision:"reviewed-build"})
    renderPage("Stopped")
    await user.click(await screen.findByRole("button",{name:"Update"}))
    expect(await screen.findByText("bin/paper.jar")).toBeVisible()
    expect(screen.getByText("567")).toBeVisible()
    expect(mockedApi.lifecycle).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button",{name:"Update server"}))
    await waitFor(()=>expect(mockedApi.lifecycle).toHaveBeenCalledWith("server-1","update",expect.any(String),"reviewed-build"))
  })

  it("resumes tracking an accepted job on reload",async ()=>{
    renderPage("Stopped",{activeJobId:"job-12345678",activeAction:"start"})
    expect(await screen.findByRole("link",{name:/View job/})).toHaveAttribute("href","/activity?job=job-12345678")
    expect(screen.getByRole("button",{name:"Starting…"})).toBeDisabled()
  })
  it("retries only by explicit choice and keeps the original operation key after a missed receipt",async()=>{
    const user=userEvent.setup()
    mockedApi.lifecycle.mockRejectedValueOnce(Object.assign(new Error("Lost response"),{code:"OUTCOME_UNKNOWN"}))
    mockedApi.jobByRequest.mockRejectedValueOnce(Object.assign(new Error("No receipt"),{status:404}))
    renderPage("Stopped")
    await user.click(await screen.findByRole("button",{name:"Start"}))
    const retry=await screen.findByRole("button",{name:"Retry same request"})
    const key=mockedApi.lifecycle.mock.calls[0][2]
    expect(key).toBeTruthy()
    expect(mockedApi.jobByRequest).toHaveBeenCalledWith(key,expect.any(AbortSignal))
    expect(mockedApi.lifecycle).toHaveBeenCalledTimes(1)
    await user.click(retry)
    await waitFor(()=>expect(mockedApi.lifecycle).toHaveBeenCalledTimes(2))
    expect(mockedApi.lifecycle.mock.calls[1]).toEqual(mockedApi.lifecycle.mock.calls[0])
    expect(await screen.findByRole("link",{name:/View job/})).toBeVisible()
  })

  it("tracks a start after the state has changed and leaves a failure with a job link",async()=>{
    const user=userEvent.setup()
    const {client}=renderPage("Stopped")
    await user.click(await screen.findByRole("button",{name:"Start"}))
    await screen.findByRole("link",{name:/View job/})
    act(()=>{
      client.setQueryData(["server","server-1"],server("Running"))
      client.setQueryData(["job","job-12345678"],{id:"job-12345678",type:"Start",state:"Running",progress:68})
    })
    expect(await screen.findByRole("link",{name:/68%/})).toBeVisible()
    expect(screen.queryByRole("button",{name:"Stop"})).toBeNull()
    mockedApi.server.mockResolvedValue(server("Error"))
    act(()=>client.setQueryData(["job","job-12345678"],{id:"job-12345678",type:"Start",state:"Failed",progress:68,error:"Java stopped unexpectedly"}))
    expect(await screen.findByText(/Java stopped unexpectedly/)).toBeVisible()
    expect(screen.getByRole("link",{name:"View job"})).toHaveAttribute("href","/activity?job=job-12345678")
    await user.click(screen.getByRole("button",{name:"Dismiss"}))
    expect(screen.queryByText(/Java stopped unexpectedly/)).toBeNull()
  })
  it("keeps graceful stop and diagnostics available during a lock while preventing writes",async()=>{
    const user=userEvent.setup()
    renderPage("Running",{recoveryRequired:true,recoveryReason:"Interrupted rollback"})
    await screen.findByText("Interrupted rollback")
    expect(screen.queryByText("Edit advertised address")).toBeNull()
    expect(screen.getByRole("textbox",{name:"Console command"})).toBeDisabled()
    expect(screen.getByRole("link",{name:"Inspect logs"})).toHaveAttribute("href","/servers/server-1/console")
    await user.click(screen.getByRole("button",{name:"Stop"}))
    await waitFor(()=>expect(mockedApi.lifecycle).toHaveBeenCalledWith("server-1","stop",expect.any(String)))
  })

  it("explains a recovery lock and prevents deleting the affected server",async ()=>{
    renderPage("Error",{recoveryRequired:true,recoveryReason:"Interrupted software replacement"})
    expect(await screen.findByText("Interrupted software replacement")).toBeVisible()
    expect(screen.queryByRole("button",{name:"Delete server"})).toBeNull()
    expect(screen.getByRole("link",{name:"Review recovery"})).toHaveAttribute("href","/activity?server=server-1")
  })
  it("focuses the unavailable Update button and explains why activation is blocked", async () => {
    const user = userEvent.setup()
    renderPage("Running")
    const stop = await screen.findByRole("button", { name: "Stop" })
    stop.focus()
    await user.tab()
    const update = screen.getByRole("button", { name: "Update" })
    expect(update).toHaveFocus()
    expect(update).toHaveAccessibleDescription("Updates require a stopped server.")
    expect(update).toHaveAttribute("aria-disabled", "true")
    await user.keyboard("{Enter} ")
    await user.click(update)
    expect(mockedApi.lifecycle).not.toHaveBeenCalled()
  })

  it("stops during startup even while the start request is pending", async () => {
    const user = userEvent.setup()
    mockedApi.lifecycle.mockReturnValue(new Promise(() => {}))
    const { client } = renderPage("Stopped")
    await user.click(await screen.findByRole("button", { name: "Start" }))
    mockedApi.server.mockResolvedValue(server("Starting"))
    act(() => client.setQueryData(["server", "server-1"], server("Starting")))

    const immediateStop = await screen.findByRole("button", { name: "Stop immediately" })
    expect(immediateStop).toBeEnabled()
    await user.click(immediateStop)
    expect(mockedApi.kill).not.toHaveBeenCalled()
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", {name:"Stop immediately"}))
    await waitFor(() => expect(mockedApi.kill).toHaveBeenCalledWith("server-1"))
    await waitFor(()=>expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("shows real online players and sanitized console output, and targets the selected server", async () => {
    const user = userEvent.setup()
    mockedApi.players.mockResolvedValue(["Oakley", "Offline"].map((name, index) =>
      ({ name, online: !index, operator: false, banned: false, whitelisted: false })))
    mockedApi.recentConsole.mockResolvedValue([{
      serverId: "server-1", sequence: 501, timestamp: "2026-12-01T13:00:00Z", stream: "stdout", level: "info",
      text: "[13:00:00] [Server thread/INFO]: \u001b[31mSaved the game\u001b[0m",
    }])
    renderPage("Running", { playerCount: 1, javaMajor: 21, resolvedConnectionAddress: "play.example.test" })
    expect(await screen.findByText("Oakley")).toBeVisible()
    expect(screen.queryByText("Offline")).not.toBeInTheDocument()
    expect(await screen.findByText("Saved the game")).toBeVisible()
    expect(screen.getByText("play.example.test")).toBeVisible()
    expect(screen.getByText(/Java 21/)).toBeVisible()
    await user.type(screen.getByRole("textbox", { name: "Console command" }), "list{Enter}")
    await waitFor(() => expect(mockedApi.command).toHaveBeenCalledWith("server-1", "list"))
  })

  it("keeps Gate read-only and uses its backend tools instead of player controls", async () => {
    renderPage("Running", { kind: "Gate", playerCount: 3, memoryUsedMb: 1290 })
    expect(await screen.findByRole("link", { name: "Backends" })).toHaveAttribute("href", "/servers/server-1/backends")
    expect(screen.getByText("Connections")).toBeVisible()
    expect(screen.getByText("1290")).toHaveTextContent("1290 / 2048 MiB")
    expect(screen.queryByRole("textbox", { name: "Console command" })).not.toBeInTheDocument()
    expect(mockedApi.players).not.toHaveBeenCalled()
  })

  it("does not turn missing activity into a zero or an empty player list",async()=>{
    renderPage("Running",{playerCountKnown:false,runtimeMetricsKnown:false,samples:[
      {time:"2026-09-01T03:29:00Z",cpu:35,memoryMb:1080,players:6},
      {time:"2026-09-01T03:29:05Z",cpu:0,memoryMb:0,players:0,runtimeMetricsKnown:false,playerCountKnown:false}
    ]})
    const panel=await screen.findByLabelText("Server metrics")
    expect(panel).toHaveTextContent("CPU, process memory and uptime unavailable")
    expect(panel).toHaveTextContent("Gaps mark missing readings")
    expect(panel).toHaveTextContent("Peak CPU 35.0%")
    expect(within(panel).queryByText("0%")).not.toBeInTheDocument()
    expect(screen.queryByText("No players online.")).not.toBeInTheDocument()
  })

  it("reveals the advertised-address editor on request", async () => {
    renderPage("Stopped")

    expect(await screen.findByText("Runtime details")).toBeVisible()
    const toggle = screen.getByText("Edit advertised address")
    expect(toggle.parentElement).not.toHaveAttribute("open")
    await userEvent.click(toggle)
    expect(screen.getByRole("textbox", { name: "Advertised connection address" })).toBeVisible()
    expect(screen.getByText("Connection")).toBeVisible()
  })
})
