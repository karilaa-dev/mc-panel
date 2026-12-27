import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Link, MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ServerOverviewPage } from "@/pages/overview-page"
import { AppShell } from "@/components/app-shell"
import { Page } from "@/components/page"
import { ThemeProvider } from "@/components/theme-provider"
import { api } from "@/lib/api"

vi.mock("@/lib/api", () => ({
  api: {
    servers: vi.fn(),
    players: vi.fn().mockResolvedValue([]),
    recentConsole: vi.fn().mockResolvedValue([]),
    server: vi.fn(),
    logout: vi.fn(),
    lifecycle: vi.fn(),
    job: vi.fn(),
    kill: vi.fn(),
    extensionUpdates: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

function renderShell(initialEntry = "/", overview = <h1>Server destination</h1>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <Routes>
            <Route element={<AppShell />}>
              <Route index element={<Page title="Dashboard destination"><p>Dashboard content</p></Page>} />
              <Route path="create" element={<h1>Create destination</h1>} />
              <Route path="servers/:serverId" element={overview} />
              <Route path="servers/:serverId/players" element={<h1>Player list</h1>} />
              <Route path="servers/:serverId/backends" element={<h1>Backends</h1>} />
              <Route path="servers/:serverId/console" element={<><h1>Console destination</h1><Link to="/servers/server-2/console">Second console</Link></>} />
            </Route>
          </Routes>
        </ThemeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

describe("AppShell", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 })
    mockedApi.servers.mockResolvedValue([])
    mockedApi.server.mockImplementation(async (id) => (await mockedApi.servers()).find((server) => server.id === id)!)
    mockedApi.logout.mockResolvedValue(undefined)
    mockedApi.lifecycle.mockResolvedValue({ id: "job-12345678", type: "Start", state: "Queued", progress: 0 })
    mockedApi.job.mockImplementation(async (id) => ({ id, type: "Start", state: "Queued", progress: 0 }))
    mockedApi.extensionUpdates.mockResolvedValue({ folder: "mods", available: 0, unseen: 0, pending: 0, checkedAt: null })
  })

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 })
  })

  it("opens the account menu without nesting a tooltip trigger", async () => {
    const user = userEvent.setup()
    renderShell()

    await user.click(await screen.findByRole("button", { name: "Administrator" }))

    expect(await screen.findByRole("menuitem", { name: "Dark" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: "Log out" })).toBeVisible()
  })

  it("keeps a single top-level main landmark around page content", async () => {
    renderShell()

    expect(await screen.findByRole("heading", { name: "Dashboard destination" })).toBeVisible()
    expect(screen.getAllByRole("main")).toHaveLength(1)
    expect(screen.getByRole("complementary", { name: "Application sidebar" })).toBeInTheDocument()
  })

  it("closes the mobile sidebar after route navigation", async () => {
    const defaultMatchMedia = window.matchMedia
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes("max-width"),
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    })
    try {
      const user = userEvent.setup()
      renderShell()

      await user.click(screen.getByRole("button", { name: "Open navigation" }))
      const navigation = await screen.findByRole("navigation", { name: "Application sidebar" })
      await user.click(within(navigation).getByRole("link", { name: "Create server" }))

      expect(await screen.findByRole("heading", { name: "Create destination" })).toBeVisible()
      await waitFor(() => expect(screen.queryByRole("navigation", { name: "Application sidebar" })).not.toBeInTheDocument())

      await user.click(screen.getByRole("button", { name: "Open navigation" }))
      const reopened = await screen.findByRole("navigation", { name: "Application sidebar" })
      await user.click(within(reopened).getByRole("link", { name: "Create server" }))
      await waitFor(() => expect(screen.queryByRole("navigation", { name: "Application sidebar" })).not.toBeInTheDocument())
    } finally {
      Object.defineProperty(window, "matchMedia", { configurable: true, value: defaultMatchMedia })
    }
  })

  it("runs the header lifecycle action through a handled mutation", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Test server", kind: "Paper", version: "1.21.8", state: "Stopped", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    const user = userEvent.setup()
    renderShell("/servers/server-1/console")

    await user.click(await screen.findByRole("button", { name: "Start" }))

    await waitFor(() => expect(mockedApi.lifecycle).toHaveBeenCalledWith("server-1", "start",expect.any(String)))
  })

  it("keeps a pending lifecycle action with the server that requested it", async () => {
    const stoppedServer = {
      kind: "Paper", version: "1.21.8", state: "Stopped", port: 25565, memoryMb: 2048, playerCount: 0, maxPlayers: 20,
      cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: false,
    } as const
    mockedApi.servers.mockResolvedValue([
      { ...stoppedServer, id: "server-1", name: "First server" },
      { ...stoppedServer, id: "server-2", name: "Second server" },
    ])
    let rejectFirst: (error: Error) => void = () => undefined
    mockedApi.lifecycle.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject }))
    let resolveSecond: () => void = () => undefined
    mockedApi.lifecycle.mockImplementationOnce(() => new Promise((resolve) => {
      resolveSecond = () => resolve({ id: "job-22222222", type: "Start", state: "Queued", progress: 0 })
    }))
    const user = userEvent.setup()
    renderShell("/servers/server-1/console")
    const header = within(screen.getByRole("banner"))

    await user.click(await header.findByRole("button", { name: "Start" }))
    expect(await header.findByText("Starting…")).toBeVisible()

    const secondServer = screen.getByRole("link", { name: "Second server" })
    expect(secondServer).toHaveAttribute("href", "/servers/server-2/console")
    await user.click(secondServer)
    await waitFor(() => expect(header.getAllByText("Second server")[0]).toBeVisible())
    expect(header.queryByText("Starting…")).not.toBeInTheDocument()
    await user.click(header.getByRole("button", { name: "Start" }))
    expect(await header.findByText("Starting…")).toBeVisible()

    rejectFirst(new Error("first start failed"))
    await waitFor(() => expect(mockedApi.lifecycle).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(header.getByText("Starting…")).toBeVisible()
    expect(mockedApi.lifecycle).toHaveBeenNthCalledWith(1, "server-1", "start",expect.any(String))
    expect(mockedApi.lifecycle).toHaveBeenNthCalledWith(2, "server-2", "start",expect.any(String))
    resolveSecond()
  })

  it("keeps restart pending when returning to Console through Overview", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Survival", kind: "Paper", version: "1.21", state: "Running", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 100,
      restartRequired: false, startOnBoot: true,
    }])
    mockedApi.lifecycle.mockReturnValueOnce(new Promise(() => {}))
    const user = userEvent.setup()
    renderShell("/servers/server-1/console")
    const header = within(screen.getByRole("banner"))
    await user.click(await header.findByRole("button", { name: "Restart" }))
    await user.click(screen.getByRole("link", { name: "Overview" }))
    await screen.findByRole("heading", { name: "Server destination" })
    await user.click(screen.getByRole("link", { name: "Console" }))
    expect(await header.findByText("Restarting…")).toBeVisible()
    expect(header.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument()
    expect(mockedApi.lifecycle).toHaveBeenCalledTimes(1)
  })

  it("keeps a queued restart pending when the roster still has an older state", async () => {
    const running = {
      id: "server-1", name: "Survival", kind: "Paper", version: "1.21", state: "Running", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 100,
      restartRequired: false, startOnBoot: true,
    } as const
    mockedApi.server.mockResolvedValue(running)
    mockedApi.servers.mockResolvedValue([{ ...running, state: "Stopped" }])
    let finish!: () => void
    mockedApi.lifecycle.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ id: "job-restart", type: "Restart", state: "Queued", progress: 0 })
    }))
    const user = userEvent.setup()
    renderShell("/servers/server-1", <ServerOverviewPage />)
    await user.click(await screen.findByRole("button", { name: "Restart" }))
    await user.click(screen.getByRole("link", { name: "Open console" }))
    const header = within(screen.getByRole("banner"))
    expect(await header.findByText("Restarting…")).toBeVisible()
    mockedApi.servers.mockResolvedValue([running])
    const requests = mockedApi.servers.mock.calls.length
    finish()
    await waitFor(() => expect(mockedApi.servers.mock.calls.length).toBeGreaterThan(requests))
    expect(header.getByText("Restarting…")).toBeVisible()
    expect(header.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument()
  })

  it("offers graceful stop and requires confirmation to force-stop a running server", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Survival", kind: "Paper", version: "1.21", state: "Running", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 100,
      restartRequired: false, startOnBoot: true,
    }])
    const user = userEvent.setup()
    renderShell("/servers/server-1/console")
    await user.click(await screen.findByRole("button", { name: "Stop immediately" }))
    const dialog = await screen.findByRole("alertdialog", { name: "Stop Survival immediately?" })
    expect(mockedApi.kill).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() => expect(mockedApi.lifecycle).toHaveBeenCalledWith("server-1", "stop",expect.any(String)))
  })

  it("keeps immediate stop available in the console header while starting", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Test server", kind: "Paper", version: "1.21.8", state: "Starting", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    mockedApi.kill.mockResolvedValue({ id: "kill-job", type: "Kill", state: "Completed", progress: 100 })
    const user = userEvent.setup()
    renderShell("/servers/server-1/console")
    await user.click(await screen.findByRole("button", { name: "Stop immediately" }))
    expect(mockedApi.kill).not.toHaveBeenCalled()
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", {name:"Stop immediately"}))
    await waitFor(() => expect(mockedApi.kill).toHaveBeenCalledWith("server-1"))
  })

  it("shows server tabs above the page and groups the current server tools in the sidebar", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Test server", kind: "Paper", version: "1.21.8", state: "Stopped", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    renderShell("/servers/server-1")

    const sidebar = within(screen.getByRole("complementary", { name: "Application sidebar" }))
    const tabs = within(screen.getByRole("navigation", { name: "Servers" }))
    const serverLink = await tabs.findByRole("link", { name: "Test server" })
    expect(serverLink).toHaveAttribute("aria-current", "true")
    expect(serverLink).toHaveAccessibleDescription("Stopped")
    expect(screen.getByRole("link", { name: "Create server" })).toHaveAttribute("href", "/create")
    expect(sidebar.getByRole("link", { name: "MC Panel dashboard" })).toHaveAttribute("href", "/")
    expect(sidebar.getByRole("button", { name: "Switch server, Test server" })).toBeVisible()
    expect(sidebar.getByRole("link", { name: "Overview" })).toHaveAttribute("href", "/servers/server-1")
    expect(sidebar.getByRole("link", { name: "Java" })).toHaveAttribute("href", "/java")
    expect(screen.queryByRole("link", { name: "Gate Proxy" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: /server links/i })).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Server properties" })).toBeVisible()
    expect(screen.queryByRole("link", { name: "Connection" })).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Server icon" })).toBeVisible()
    expect(screen.getByRole("link", { name: "Runtime" })).toHaveAttribute("href", "/servers/server-1/runtime")
    expect(screen.queryByRole("link", { name: "Software" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Mods" })).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Plugins" })).toHaveAttribute("href", "/servers/server-1/plugins")
  })

  it("preserves supported sections, maps proxy backends, and falls back to overview for unsupported tools", async () => {
    const base = {
      version: "1.21.8", state: "Stopped", port: 25565, memoryMb: 2048, playerCount: 0, maxPlayers: 20,
      cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: false,
    } as const
    mockedApi.servers.mockResolvedValue([
      { ...base, id: "one", name: "One", kind: "Paper" },
      { ...base, id: "two", name: "Two", kind: "Fabric" },
      { ...base, id: "gate", name: "Gate", kind: "Gate" },
      { ...base, id: "velocity", name: "Velocity", kind: "Velocity" },
    ])
    const user = userEvent.setup()
    renderShell("/servers/one/players")
    const tabs = within(screen.getByRole("navigation", { name: "Servers" }))
    const two = await tabs.findByRole("link", { name: "Two" })
    expect(two).toHaveAttribute("href", "/servers/two/players")
    await user.click(two)
    expect(two).toHaveAttribute("aria-current", "true")
    const gate = tabs.getByRole("link", { name: "Gate" })
    expect(gate).toHaveAttribute("href", "/servers/gate")
    await user.click(gate)
    await user.click(screen.getByRole("link", { name: "Backends" }))
    expect(tabs.getByRole("link", { name: "Velocity" })).toHaveAttribute("href", "/servers/velocity/velocity")
    expect(two).toHaveAttribute("href", "/servers/two")
  })

  it("keeps shared server pages in the same rows on every server type", async () => {
    const stopped = {
      version: "1.21.8", state: "Stopped", port: 25565, memoryMb: 2048, playerCount: 0, maxPlayers: 20,
      cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0, restartRequired: false, startOnBoot: false,
    } as const
    mockedApi.servers.mockResolvedValue([
      { ...stopped, id: "paper-1", name: "Paper server", kind: "Paper" },
      { ...stopped, id: "gate-1", name: "Gate server", kind: "Gate" },
    ])
    const serverPages = async (path: string, lastPage: string) => {
      const view = renderShell(path)
      const sidebar = within(screen.getByRole("complementary", { name: "Application sidebar" }))
      await sidebar.findByRole("link", { name: lastPage })
      const labels = sidebar.getAllByRole("link").map((link) => link.textContent)
      view.unmount()
      return labels.slice(labels.indexOf("Overview"), labels.indexOf("Activity"))
    }

    const paper = await serverPages("/servers/paper-1", "Plugins")
    const gate = await serverPages("/servers/gate-1", "Gate settings")
    expect(paper.slice(0, 3)).toEqual(["Overview", "Console", "Files"])
    expect(gate.slice(0, 3)).toEqual(["Overview", "Console", "Files"])
    expect(paper.at(-1)).toBe("Plugins")
  })

  it("starts with a compact tool header and guards unsupported direct links", async () => {
    mockedApi.servers.mockResolvedValue([{ id: "one", name: "Lobby", kind: "Gate", state: "Stopped" } as Awaited<ReturnType<typeof api.server>>])
    renderShell("/servers/one/players")
    expect(await screen.findByRole("heading", { name: "Page unavailable" })).toBeVisible()
    expect(screen.queryByText("Player list")).toBeNull()
    expect(screen.getByRole("button", {name: "Show server summary"})).toHaveAttribute("aria-expanded","false")
    expect(document.title).toBe("Players · Lobby · MC Panel")
  })

  it("can change theme when preferences are blocked", async () => {
    const read = vi.spyOn(Storage.prototype,"getItem").mockImplementation(() => { throw new Error("blocked") })
    const write = vi.spyOn(Storage.prototype,"setItem").mockImplementation(() => { throw new Error("blocked") })
    try {
      renderShell()
      await userEvent.click(screen.getByRole("button", {name:"Administrator"}))
      await userEvent.click(await screen.findByRole("menuitem",{name:"Dark"}))
      expect(document.documentElement.dataset.mode).toBe("dark")
    } finally { read.mockRestore();write.mockRestore() }
  })

  it("shows Mods navigation for Fabric, Forge, and NeoForge servers", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Modded server", kind: "NeoForge", version: "1.21.8", state: "Stopped", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    renderShell("/servers/server-1")

    expect(await screen.findByRole("link", { name: "Mods" })).toHaveAttribute("href", "/servers/server-1/mods")
    expect(screen.queryByRole("link", { name: "Plugins" })).not.toBeInTheDocument()
  })

  it("marks the Plugins page while Modrinth updates there are unread", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Paper server", kind: "Paper", version: "1.21.8", state: "Stopped", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    mockedApi.extensionUpdates.mockResolvedValue({ folder: "plugins", available: 3, unseen: 2, pending: 0, checkedAt: "2026-11-29T08:00:00Z" })
    renderShell("/servers/server-1")

    const plugins = await screen.findByRole("link", { name: "Plugins" })
    await waitFor(() => expect(plugins).toHaveAccessibleDescription("2 new updates"))
    expect(within(plugins).getByTestId("unread-indicator")).toBeInTheDocument()
    expect(mockedApi.extensionUpdates).toHaveBeenCalledWith("server-1", expect.any(AbortSignal))
    // Other pages never carry the mark.
    expect(within(screen.getByRole("link", { name: "Files" })).queryByTestId("unread-indicator")).not.toBeInTheDocument()
  })

  it("leaves the Mods link unmarked once updates are read", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "server-1", name: "Modded server", kind: "Fabric", version: "1.21.8", state: "Stopped", port: 25565,
      memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    mockedApi.extensionUpdates.mockResolvedValue({ folder: "mods", available: 1, unseen: 0, pending: 0, checkedAt: "2026-11-29T08:00:00Z" })
    renderShell("/servers/server-1")

    const mods = await screen.findByRole("link", { name: "Mods" })
    await waitFor(() => expect(mockedApi.extensionUpdates).toHaveBeenCalled())
    expect(within(mods).queryByTestId("unread-indicator")).not.toBeInTheDocument()
    expect(mods).not.toHaveAccessibleDescription()
  })

  it("shows Backends and Files for Gate without Minecraft-only pages", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "gate-1", name: "Edge Gate", kind: "Gate", version: "0.71.1", state: "Stopped", port: 25565,
      memoryMb: 256, playerCount: 0, maxPlayers: 0, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    renderShell("/servers/gate-1")

    await screen.findAllByText("Edge Gate")
    expect(screen.queryByRole("link", { name: "Connection" })).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Backends" })).toHaveAttribute("href", "/servers/gate-1/backends")
    expect(screen.getByRole("link", { name: "Files" })).toHaveAttribute("href", "/servers/gate-1/files")
    expect(screen.getByRole("link", { name: "Gate settings" })).toHaveAttribute("href", "/servers/gate-1/gate")
    expect(screen.queryByRole("link", { name: "Server properties" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Players" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Software" })).not.toBeInTheDocument()
  })

  it("gives Velocity the proxy Backends row plus Java server pages, without Minecraft world pages", async () => {
    mockedApi.servers.mockResolvedValue([{
      id: "velocity-1", name: "Edge Velocity", kind: "Velocity", version: "3.5.1", state: "Stopped", port: 25565,
      memoryMb: 1024, playerCount: 0, maxPlayers: 500, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
      restartRequired: false, startOnBoot: false,
    }])
    renderShell("/servers/velocity-1")

    const sidebar = within(screen.getByRole("complementary", { name: "Application sidebar" }))
    await sidebar.findByRole("link", { name: "Plugins" })
    const labels = sidebar.getAllByRole("link").map((link) => link.textContent)
    expect(labels.slice(labels.indexOf("Overview"), labels.indexOf("Activity"))).toEqual(
      ["Overview", "Console", "Files", "Backends", "Backups", "Schedules", "Server icon", "Runtime", "Plugins"])
    expect(sidebar.getByRole("link", { name: "Backends" })).toHaveAttribute("href", "/servers/velocity-1/velocity")
    expect(sidebar.getByRole("link", { name: "Plugins" })).toHaveAttribute("href", "/servers/velocity-1/plugins")
  })
})
