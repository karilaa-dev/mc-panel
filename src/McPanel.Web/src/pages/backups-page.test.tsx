import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, Link, RouterProvider } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { ServerState, ServerSummaryDto } from "@/lib/contracts"
import { BackupsPage } from "@/pages/operations-pages"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    backups: vi.fn(),
    createBackup: vi.fn(),
    restoreBackup: vi.fn(),
    deleteBackup: vi.fn(),
    backupDownloadUrl: vi.fn(),
    backupSettings: vi.fn(),
    saveBackupSettings: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

function server(state: ServerState, kind: ServerSummaryDto["kind"] = "Paper"): ServerSummaryDto {
  return {
    id: "server-1",
    name: "Test server",
    kind,
    version: kind === "Velocity" ? "3.4.0" : "1.21.8",
    state,
    port: 25565,
    memoryMb: 2048,
    playerCount: 0,
    maxPlayers: 20,
    cpuPercent: 0,
    memoryUsedMb: 0,
    uptimeSeconds: 0,
    restartRequired: false,
    startOnBoot: false,
  }
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter([
    { path: "/servers/:serverId/backups", element: <><BackupsPage /><Link to="/other">Leave backups</Link></> },
    { path: "/other", element: <p>Other page</p> },
  ], { initialEntries: ["/servers/server-1/backups"] })
  return render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  mockedApi.backupSettings.mockResolvedValue({ excludedPaths: [] })
})

describe("BackupsPage restore availability", () => {
  beforeEach(() => {
    mockedApi.backups.mockResolvedValue([{ id: "backup-1", fileName: "archive.zip", size: 1024, createdAt: "2026-07-20T00:00:00Z", reason: "Manual", state: "Completed" }])
    mockedApi.createBackup.mockResolvedValue({ id: "job-12345678", type: "Backup", state: "Queued", progress: 0 })
    mockedApi.restoreBackup.mockResolvedValue({ id: "job-12345678", type: "Restore", state: "Queued", progress: 0 })
    mockedApi.deleteBackup.mockResolvedValue(undefined)
    mockedApi.backupDownloadUrl.mockReturnValue("/download/archive.zip")
  })

  it("disables restore with a reason unless the server is stopped", async () => {
    mockedApi.server.mockResolvedValue(server("Running"))
    renderPage()

    const restore = await screen.findByRole("button", { name: "Restore archive.zip" })
    expect(restore).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByText(/Stop the server to restore a backup/)).toBeVisible()
    expect(screen.getByRole("link", { name: "Download archive.zip" })).toHaveAttribute("href", "/download/archive.zip")
  })

  it("disables backup creation while the server is transitioning", async () => {
    mockedApi.server.mockResolvedValue(server("Starting"))
    renderPage()

    const create = await screen.findByRole("button", { name: "Create backup" })
    await waitFor(() => {
      expect(create).toHaveAttribute("aria-disabled", "true")
      expect(screen.getByText("A backup cannot be created while the server is starting.")).toBeVisible()
    })
  })

  it.each(["Stopped", "Running"] satisfies ServerState[])("allows backup creation while the server is %s", async (state) => {
    mockedApi.server.mockResolvedValue(server(state))
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Create backup" }))
    await waitFor(() => expect(mockedApi.createBackup).toHaveBeenCalledWith("server-1"))
  })

  it("allows a stopped server backup to be restored", async () => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    const user = userEvent.setup()
    renderPage()

    const restore = await screen.findByRole("button", { name: "Restore archive.zip" })
    expect(restore).toBeEnabled()
    await user.click(restore)
    await user.click(await screen.findByRole("button", { name: "Restore backup" }))

    await waitFor(() => expect(mockedApi.restoreBackup).toHaveBeenCalledWith("server-1", "backup-1"))
  })
})

describe("BackupsPage for Velocity", () => {
  beforeEach(() => {
    mockedApi.backups.mockResolvedValue([])
    mockedApi.backupDownloadUrl.mockReturnValue("/download/archive.zip")
  })

  it("describes an on-demand proxy snapshot instead of world saves", async () => {
    mockedApi.server.mockResolvedValue(server("Running", "Velocity"))
    renderPage()

    expect(await screen.findByText(/Snapshot the proxy’s configuration, forwarding secret, plugins and their local data/)).toBeVisible()
    expect(screen.queryByText(/save-off/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Export proxy" })).toBeVisible()
    expect(screen.getByText(/Stop the proxy to restore a backup/)).toBeVisible()
    expect(await screen.findByText("Create an archive to keep a copy of your current proxy setup.")).toBeVisible()
    expect(screen.queryByText(/add one to a schedule/)).not.toBeInTheDocument()
  })
})

describe("BackupsPage excluded paths", () => {
  beforeEach(() => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.backupDownloadUrl.mockReturnValue("/download/archive.zip")
  })

  it("saves one trimmed path per line and keeps the format guidance visible", async () => {
    mockedApi.backups.mockResolvedValue([])
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: ["logs/latest.log"] })
    mockedApi.saveBackupSettings.mockResolvedValue({ excludedPaths: ["bluemap", "logs/latest.log"] })
    const user = userEvent.setup()
    renderPage()

    const field = await screen.findByLabelText("Paths to leave out")
    await waitFor(() => expect(field).toHaveValue("logs/latest.log"))
    expect(screen.getByText(/One path per line, relative to the server folder/)).toBeVisible()
    const save = screen.getByRole("button", { name: "Save exclusions" })
    expect(save).toBeDisabled()

    await user.clear(field)
    await user.type(field, "  bluemap/  {enter}{enter}logs/latest.log")
    await user.click(save)

    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", ["bluemap/", "logs/latest.log"]))
    await waitFor(() => expect(field).toHaveValue("bluemap\nlogs/latest.log"))
  })

  it("keeps unsaved exclusions when navigation is canceled and allows explicit discard", async () => {
    mockedApi.backups.mockResolvedValue([])
    const user = userEvent.setup()
    renderPage()
    const field = await screen.findByLabelText("Paths to leave out")
    await waitFor(() => expect(field).toBeEnabled())
    await user.type(field, "bluemap")

    const leave = screen.getByRole("link", { name: "Leave backups" })
    await user.click(leave)
    await user.click(await screen.findByRole("button", { name: "Keep editing" }))
    expect(field).toHaveValue("bluemap")
    await user.click(leave)
    await user.click(await screen.findByRole("button", { name: "Discard changes" }))
    expect(await screen.findByText("Other page")).toBeVisible()
    expect(mockedApi.saveBackupSettings).not.toHaveBeenCalled()
  })

  it("shows a rejected path next to the field and keeps the draft", async () => {
    mockedApi.backups.mockResolvedValue([])
    mockedApi.saveBackupSettings.mockRejectedValue(new Error("“../world” must stay inside the server folder without . or .. segments."))
    const user = userEvent.setup()
    renderPage()

    const field = await screen.findByLabelText("Paths to leave out")
    await waitFor(() => expect(field).toBeEnabled())
    await user.type(field, "../world")
    await user.click(screen.getByRole("button", { name: "Save exclusions" }))

    expect(await screen.findByText(/must stay inside the server folder/)).toBeVisible()
    expect(field).toHaveValue("../world")
  })

  it("lists the paths a restore keeps in its confirmation", async () => {
    mockedApi.backups.mockResolvedValue([{ id: "backup-1", fileName: "archive.zip", size: 1024, createdAt: "2026-07-20T00:00:00Z", reason: "Scheduled", state: "Completed", excludedPaths: ["bluemap", "world/region"] }])
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText("2 paths excluded")).toBeVisible()
    await user.click(await screen.findByRole("button", { name: "Restore archive.zip" }))

    const kept = await screen.findByRole("list", { name: "Paths kept during restore" })
    expect(kept).toHaveTextContent("bluemap")
    expect(kept).toHaveTextContent("world/region")
    expect(screen.getByText(/Restoring keeps the current files there, including changes and new files/)).toBeVisible()
  })
})
