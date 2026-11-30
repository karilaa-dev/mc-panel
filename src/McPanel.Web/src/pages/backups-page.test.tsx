import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, Link, RouterProvider } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { ServerState, ServerSummaryDto } from "@/lib/contracts"
import { BackupsPage } from "@/pages/operations-pages"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    files: vi.fn(),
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
  const rootEntries = [
    { name: "bluemap", path: "bluemap", isDirectory: true, size: 0, modifiedAt: "2026-07-20T00:00:00Z" },
    { name: "logs", path: "logs", isDirectory: true, size: 0, modifiedAt: "2026-07-20T00:00:00Z" },
    { name: "server.properties", path: "server.properties", isDirectory: false, size: 1200, modifiedAt: "2026-07-20T00:00:00Z" },
  ]
  const logEntries = [
    { name: "latest.log", path: "logs/latest.log", isDirectory: false, size: 4096, modifiedAt: "2026-07-20T00:00:00Z" },
    { name: "debug.log", path: "logs/debug.log", isDirectory: false, size: 2048, modifiedAt: "2026-07-20T00:00:00Z" },
  ]
  const bluemapEntries = [
    { name: "web", path: "bluemap/web", isDirectory: true, size: 0, modifiedAt: "2026-07-20T00:00:00Z" },
    { name: "core.conf", path: "bluemap/core.conf", isDirectory: false, size: 512, modifiedAt: "2026-07-20T00:00:00Z" },
  ]

  beforeEach(() => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.backups.mockResolvedValue([])
    mockedApi.backupDownloadUrl.mockReturnValue("/download/archive.zip")
    mockedApi.files.mockImplementation(async (_id, directory = "") => {
      if (directory === "logs") return logEntries
      if (directory === "bluemap") return bluemapEntries
      return rootEntries
    })
    mockedApi.saveBackupSettings.mockImplementation(async (_id, excludedPaths) => ({ excludedPaths }))
  })

  it("opens the file explorer modal, lets the user toggle folders and nested files with checkboxes, and saves", async () => {
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText("No excluded paths")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Browse files" }))
    const dialog = await screen.findByRole("dialog")

    const save = within(dialog).getByRole("button", { name: "Save exclusions" })
    expect(save).toBeDisabled()

    await user.click(await within(dialog).findByRole("checkbox", { name: "Exclude bluemap from backups" }))
    await user.click(within(dialog).getByRole("button", { name: "Open folder logs" }))
    await user.click(await within(dialog).findByRole("checkbox", { name: "Exclude logs/latest.log from backups" }))

    const selected = within(dialog).getByRole("list", { name: "Selected excluded paths" })
    expect(selected).toHaveTextContent("bluemap")
    expect(selected).toHaveTextContent("logs/latest.log")
    expect(save).toBeEnabled()

    await user.click(save)
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", ["bluemap", "logs/latest.log"]))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

    const list = await screen.findByRole("list", { name: "Excluded backup paths" })
    expect(list).toHaveTextContent("bluemap")
    expect(list).toHaveTextContent("logs/latest.log")
  })

  it("shows indeterminate parent folders, disables inherited children, and allows removing exclusions directly", async () => {
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: ["bluemap", "logs/latest.log"] })
    const user = userEvent.setup()
    renderPage()

    const list = await screen.findByRole("list", { name: "Excluded backup paths" })
    expect(list).toHaveTextContent("bluemap")
    expect(list).toHaveTextContent("logs/latest.log")

    await user.click(screen.getByRole("button", { name: "Browse files" }))
    const dialog = await screen.findByRole("dialog")

    const logsBox = await within(dialog).findByRole("checkbox", { name: "Exclude logs from backups" })
    expect(logsBox).toHaveAttribute("aria-checked", "mixed")
    expect(within(dialog).getByText("1 excluded")).toBeVisible()

    // Opening an excluded folder disables inherited checkboxes until the parent is included.
    await user.click(within(dialog).getByRole("button", { name: "Open folder bluemap" }))
    const childBox = await within(dialog).findByRole("checkbox", { name: "Exclude bluemap/core.conf from backups" })
    expect(childBox).toBeChecked()
    expect(childBox).toHaveAttribute("aria-disabled", "true")
    await user.click(within(dialog).getByRole("button", { name: "Include bluemap" }))
    await waitFor(() => expect(childBox).not.toBeChecked())
    expect(childBox).not.toHaveAttribute("aria-disabled", "true")

    // Navigate back to Root and check logs to collapse logs/latest.log into logs.
    await user.click(within(dialog).getByRole("button", { name: "Root" }))
    await user.click(await within(dialog).findByRole("checkbox", { name: "Exclude logs from backups" }))
    await user.click(within(dialog).getByRole("button", { name: "Save exclusions" }))
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", ["logs"]))

    // Remove the remaining path straight from the Backups page list.
    await user.click(await screen.findByRole("button", { name: "Remove logs" }))
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", []))
  })

  it("discards unsaved modal changes on cancel and preserves selection when save fails", async () => {
    mockedApi.saveBackupSettings.mockRejectedValueOnce(new Error("“bluemap” is or passes through a symbolic link."))
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Browse files" }))
    const dialog = await screen.findByRole("dialog")
    await user.click(await within(dialog).findByRole("checkbox", { name: "Exclude bluemap from backups" }))
    await user.click(within(dialog).getByRole("button", { name: "Save exclusions" }))

    expect(await within(dialog).findByText(/symbolic link/)).toBeVisible()
    expect(within(dialog).getByRole("checkbox", { name: "Exclude bluemap from backups" })).toBeChecked()

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.getByText("No excluded paths")).toBeVisible()
  })

  it("waits for a pending removal before opening the picker", async () => {
    let finishRemoval!: (value: { excludedPaths: string[] }) => void
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: ["bluemap"] })
    mockedApi.saveBackupSettings.mockReturnValueOnce(new Promise((resolve) => { finishRemoval = resolve }))
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Remove bluemap" }))
    const browse = screen.getByRole("button", { name: "Browse files" })
    expect(browse).toBeDisabled()

    finishRemoval({ excludedPaths: [] })
    await waitFor(() => expect(browse).toBeEnabled())
    await user.click(browse)
    expect(await screen.findByRole("checkbox", { name: "Exclude bluemap from backups" })).not.toBeChecked()
  })

  it("rejects a filename the backup settings API would trim", async () => {
    mockedApi.files.mockResolvedValue([...rootEntries, {
      name: "server.properties ", path: "server.properties ", isDirectory: false, size: 512, modifiedAt: "2026-07-20T00:00:00Z",
    }])
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Browse files" }))
    const boxes = await screen.findAllByRole("checkbox", { name: "Exclude server.properties from backups" })
    await user.click(boxes[1])
    expect(await screen.findByText(/This path starts or ends with whitespace/)).toBeVisible()
    expect(boxes[0]).not.toBeChecked()
    expect(boxes[1]).not.toBeChecked()
    expect(screen.getByRole("button", { name: "Save exclusions" })).toBeDisabled()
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
