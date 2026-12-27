import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { DashboardPage } from "@/pages/dashboard-page"

vi.mock("@/components/host-activity-chart", () => ({ HostActivityChart: () => null }))
vi.mock("@/lib/api", () => ({ api: { servers: vi.fn(), host: vi.fn(), incidents: vi.fn().mockResolvedValue([]) } }))

describe("DashboardPage", () => {
  beforeEach(() => {
    vi.mocked(api.servers).mockResolvedValue([])
    vi.mocked(api.host).mockResolvedValue({
      cpuPercent: 0, memoryUsedBytes: 0, memoryTotalBytes: 1, diskUsedBytes: 0, diskTotalBytes: 1,
      sampleTime: new Date().toISOString(), samples: [],
    })
  })

  it("shows Servers before host metrics and activity", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<MemoryRouter><QueryClientProvider client={client}><DashboardPage /></QueryClientProvider></MemoryRouter>)

    const servers = await screen.findByRole("heading", { name: "Servers" })
    const metrics = screen.getByRole("group", { name: "Host metrics" })
    const activity = screen.getByText("Host activity")
    expect(servers.compareDocumentPosition(metrics) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(servers.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText("Trusted networks only")).not.toBeInTheDocument()
  })
  it("finds by port and keeps a running server with a failed backup in the attention list", async ()=>{
    const now = new Date().toISOString()
    vi.mocked(api.servers).mockResolvedValue([{id:"a",name:"Survival",kind:"Paper",version:"1.21",state:"Running",port:25566,memoryMb:2048,playerCount:0,maxPlayers:20,cpuPercent:0,memoryUsedMb:0,uptimeSeconds:0,restartRequired:false,startOnBoot:true}])
    vi.mocked(api.incidents).mockResolvedValueOnce([{id:"1",serverId:"a",code:"BACKUP_FAILED",message:"Offline",openedAt:now},{id:"2",code:"DISK",message:"Full",openedAt:now}])
    const user = userEvent.setup()
    render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><DashboardPage /></QueryClientProvider></MemoryRouter>)
    await user.click(await screen.findByRole("button",{name:"Needs attention (1)"}))
    expect(screen.getByRole("link",{name:"1 open issue"})).toHaveAttribute("href","/activity?server=a")
    expect(screen.getByRole("link",{name:"Review open panel incidents"})).toBeVisible()
    const search = screen.getByRole("searchbox",{name:"Filter servers"})
    await user.type(search,"25565")
    expect(screen.getByText("No matching servers")).toBeVisible()
    await user.clear(search)
    await user.type(search,"25566")
    expect(screen.getByRole("heading",{name:"Survival"})).toBeVisible()
  })

  it("filters crashed servers and pending restarts while preserving roster order", async () => {
    const base = { kind: "Paper", version: "1.21", state: "Running", port: 25565, memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: true } as const
    vi.mocked(api.servers).mockResolvedValue([
      { ...base, id: "a", name: "Survival", memoryUsedMb: 2560 }, { ...base, id: "b", name: "Creative", restartRequired: true }, { ...base, id: "c", name: "Lobby", state: "Crashed" },
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<MemoryRouter><QueryClientProvider client={client}><DashboardPage /></QueryClientProvider></MemoryRouter>)
    const user = userEvent.setup()
    const filter = await screen.findByRole("button", { name: "Needs attention (2)" })
    expect(screen.getByText("2.5 GiB")).toBeVisible()
    await user.click(filter)
    expect(filter).toHaveAttribute("aria-pressed", "true")
    expect(screen.getAllByRole("heading", { level: 3 }).map(h => h.textContent)).toEqual(["Creative", "Lobby"])
    expect(screen.getByText("Restart required")).toBeVisible()
    expect(screen.getByRole("link", { name: "Open console for Creative" })).toHaveAttribute("href", "/servers/b/console")
    await user.click(filter)
    expect(screen.getByRole("heading", { name: "Survival" })).toBeVisible()
  })

})
