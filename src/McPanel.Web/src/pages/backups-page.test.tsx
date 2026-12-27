import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Link } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { ServerState, ServerSummaryDto } from "@/lib/contracts"
import { BackupsPage } from "@/pages/operations-pages"
import { makeServer, renderDataRoute } from "@/test-helpers"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    lifecycle:vi.fn(),
    files: vi.fn(),
    archivePlan:vi.fn(),job:vi.fn(),jobByRequest:vi.fn(),
    backups: vi.fn(),
    createBackup: vi.fn(),
    restoreBackup: vi.fn(),
    deleteBackup: vi.fn(),
    backupDownloadUrl: vi.fn(),
    backupSettings: vi.fn(),backupTarget:vi.fn().mockResolvedValue({targetMinutes:null,graceMinutes:15,source:"Hourly default",overdue:false,revision:"auto/15"}),saveBackupTarget:vi.fn(),
    saveBackupSettings: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

const server = (state: ServerState, kind: ServerSummaryDto["kind"] = "Paper") =>
  makeServer({ kind, state, version: kind === "Velocity" ? "3.4.0" : "1.21.8" })

const renderPage = () => renderDataRoute("/servers/server-1/backups", [
  { path: "/servers/:serverId/backups", element: <><BackupsPage /><Link to="/other">Leave backups</Link></> },
  { path: "/other", element: <p>Other page</p> },
])

beforeEach(() => {
  vi.clearAllMocks()
  mockedApi.archivePlan.mockResolvedValue({sourceBytes:100,peakBytes:200,freeBytes:500,reserveBytes:10,inFlightBytes:10,ready:true,instances:[],omitted:[]})
  mockedApi.job.mockResolvedValue({id:"job-12345678",type:"Backup",state:"Running",progress:5})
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

  it("cancels pending crash recovery from Backups and waits for Stopped before allowing restore", async () => {
    const user = userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Crashed"))
    mockedApi.lifecycle.mockImplementationOnce(async () => {
      mockedApi.server.mockResolvedValue(server("Stopped"))
      return {id:"stop", type:"Stop", state:"Completed", progress:100}
    })
    mockedApi.job.mockResolvedValueOnce({id:"stop", type:"Stop", state:"Completed", progress:100})
    renderPage()
    const keep = await screen.findByRole("button",{name:"Keep stopped"})
    const restore = await screen.findByRole("button",{name:"Restore archive.zip"})
    expect(restore).toHaveAttribute("aria-disabled","true")
    await user.click(restore)
    expect(mockedApi.archivePlan).not.toHaveBeenCalled()
    expect(screen.getByRole("link",{name:"Inspect logs"})).toHaveAttribute("href","/servers/server-1/console")
    await user.click(keep)
    expect(mockedApi.lifecycle).toHaveBeenCalledWith("server-1","stop",expect.any(String))
    await waitFor(()=>expect(restore).not.toHaveAttribute("aria-disabled","true"))
    expect(restore).toBeEnabled()
    expect(mockedApi.restoreBackup).not.toHaveBeenCalled()
  })

  it.each([
    ["Paper", "Off", 0],
    ["Velocity", "Automatic · optional for proxies", null],
  ] as const)("keeps the saved grace period when %s hides an invalid draft", async (kind, mode, targetMinutes) => {
    mockedApi.server.mockResolvedValue(server("Stopped", kind))
    mockedApi.saveBackupTarget.mockResolvedValue({ targetMinutes, graceMinutes: 15, revision: "r2", source: mode, overdue: false })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Edit target" }))
    const select = screen.getByRole("combobox", { name: "Overdue warnings" })
    await user.click(select)
    await user.click(await screen.findByRole("option", { name: "Custom maximum age" }))
    const grace = screen.getByLabelText("Grace period in minutes")
    await user.clear(grace)
    await user.type(grace, "10081")
    const save = screen.getByRole("button", { name: "Save target" })
    expect(save).toBeDisabled()
    await user.click(select)
    await user.click(await screen.findByRole("option", { name: mode }))
    expect(grace).not.toBeInTheDocument()
    expect(save).toBeEnabled()
    await user.click(save)
    await waitFor(() => expect(mockedApi.saveBackupTarget).toHaveBeenCalledWith("server-1", {
      targetMinutes, graceMinutes: 15, revision: "auto/15",
    }))
  })

  it("saves a separate verified-copy target and protects the current revision",async()=>{
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.saveBackupTarget.mockResolvedValue({targetMinutes:1440,graceMinutes:15,revision:"1440/15",source:"Custom maximum age",overdue:false})
    const user=userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button",{name:"Edit target"}))
    await user.click(screen.getByRole("combobox",{name:"Overdue warnings"}))
    await user.click(await screen.findByRole("option",{name:"Custom maximum age"}))
    const age=screen.getByRole("spinbutton",{name:"Maximum age in minutes"})
    await user.clear(age)
    expect(screen.getByRole("button",{name:"Save target"})).toBeDisabled()
    await user.type(age,"1440")
    await user.click(screen.getByRole("button",{name:"Save target"}))
    await waitFor(()=>expect(mockedApi.saveBackupTarget).toHaveBeenCalledWith("server-1",{targetMinutes:1440,graceMinutes:15,revision:"auto/15"}))
    expect(mockedApi.createBackup).not.toHaveBeenCalled()
  })
  it("blocks a capture that would use the recovery reserve",async()=>{
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.archivePlan.mockResolvedValueOnce({peakBytes:300,sourceBytes:120,freeBytes:350,reserveBytes:60,inFlightBytes:10,ready:false,instances:[],omitted:[]})
    const user=userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button",{name:"Create backup"}))
    expect(await screen.findByText(/Free 20 B more/)).toBeVisible()
    expect(screen.getByRole("button",{name:"Start backup"})).toBeDisabled()
  })
  it("requires deliberate unpinning before deletion",async()=>{
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.backups.mockResolvedValue([{id:"p",fileName:"safety.zip",size:244,createdAt:"2026-07-20T00:00:00Z",reason:"Pre-restore safety",state:"Completed",pinned:true}])
    renderPage()
    const user=userEvent.setup()
    await user.click(await screen.findByRole("button",{name:"More actions for safety.zip"}))
    expect(await screen.findByRole("menuitem",{name:"Unpin before deleting"})).toHaveAttribute("aria-disabled","true")
    await user.click(screen.getByRole("menuitem",{name:"Unpin"}))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Unpin this recovery copy?")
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
    expect(mockedApi.createBackup).not.toHaveBeenCalled()
    await waitFor(()=>expect(screen.getByRole("button",{name:"Start backup"})).toBeEnabled())
    await user.click(screen.getByRole("button",{name:"Start backup"}))
    await waitFor(() => expect(mockedApi.createBackup).toHaveBeenCalledWith("server-1",expect.any(String)))
  })

  it("recovers an accepted restore without sending a second request",async()=>{
    const user=userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.restoreBackup.mockRejectedValueOnce(Object.assign(new Error("Gateway timeout"),{code:"OUTCOME_UNKNOWN"}))
    const receipt={id:"known-job",serverId:"server-1",restoreBackupId:"backup-1",type:"Restore",state:"Completed",progress:100} as const
    mockedApi.jobByRequest.mockResolvedValueOnce(receipt)
    mockedApi.job.mockResolvedValue(receipt)
    renderPage()
    await user.click(await screen.findByRole("button",{name:"Restore archive.zip"}))
    await waitFor(()=>expect(screen.getByRole("button",{name:"Restore backup"})).toBeEnabled())
    await user.click(screen.getByRole("button",{name:"Restore backup"}))
    expect(await screen.findByRole("link",{name:"View job"})).toHaveAttribute("href","/activity?job=known-job")
    expect(mockedApi.restoreBackup).toHaveBeenCalledTimes(1)
    expect(mockedApi.jobByRequest).toHaveBeenCalledWith(mockedApi.restoreBackup.mock.calls[0][2])
  })
  it("allows a stopped server backup to be restored", async () => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    const user = userEvent.setup()
    renderPage()

    const restore = await screen.findByRole("button", { name: "Restore archive.zip" })
    expect(restore).toBeEnabled()
    await user.click(restore)
    await waitFor(()=>expect(screen.getByRole("button",{name:"Restore backup"})).toBeEnabled())
    await user.click(await screen.findByRole("button", { name: "Restore backup" }))

    await waitFor(() => expect(mockedApi.restoreBackup).toHaveBeenCalledWith("server-1", "backup-1",expect.any(String)))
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

  it("preserves another tab’s new exclusions when reviewing a conflict",async()=>{
    mockedApi.backupSettings.mockResolvedValueOnce({excludedPaths:[],revision:"old"}).mockResolvedValue({excludedPaths:["logs"],revision:"new"})
    mockedApi.saveBackupSettings.mockRejectedValueOnce(Object.assign(new Error("Another editor changed this list"),{code:"BACKUP_EXCLUSIONS_CHANGED"}))
    const user=userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button",{name:"Browse files"}))
    await user.click(await screen.findByRole("checkbox",{name:"Exclude bluemap from backups"}))
    await user.click(screen.getByRole("button",{name:"Save exclusions"}))
    await user.click(await screen.findByRole("button",{name:"Merge and review"}))
    expect(screen.getByRole("checkbox",{name:"Exclude logs from backups"})).toBeChecked()
    expect(mockedApi.saveBackupSettings).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole("button",{name:"Save exclusions"}))
    await waitFor(()=>expect(mockedApi.saveBackupSettings).toHaveBeenLastCalledWith("server-1",["bluemap","logs"],"new"))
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
