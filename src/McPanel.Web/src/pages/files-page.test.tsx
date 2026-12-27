import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { ServerState, ServerSummaryDto } from "@/lib/contracts"
import { FilesPage } from "@/pages/operations-pages"
import { makeServer, renderDataRoute } from "@/test-helpers"

vi.mock("@/lib/api", () => ({
  replacementsOf: () => undefined,
  api: {
    server: vi.fn(),
    files: vi.fn(),
    downloadFile: vi.fn(),
    fileDownloadUrl: vi.fn(() => "/download-image"),
    readFile: vi.fn(),
    saveFile: vi.fn(),
    createFile: vi.fn(),
    transferFile: vi.fn(),
    fileRevision: vi.fn(),
    previewArchive: vi.fn(),
    extractFile: vi.fn(),
    installPluginFromFiles: vi.fn(),
    backupSettings: vi.fn(),
    saveBackupSettings: vi.fn(),
  },
}))

vi.mock("@/components/code-editor", () => ({
  CodeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) =>
    <textarea aria-label="File contents" value={value} onChange={(event) => onChange(event.target.value)} />,
}))

const mockedApi = vi.mocked(api)

const server = (state: ServerState, kind: ServerSummaryDto["kind"] = "Paper") =>
  makeServer({ kind, state, version: kind === "Gate" ? "0.71.1" : "1.21.8" })

const renderPage = () => renderDataRoute("/servers/server-1/files", [{ path: "/servers/:serverId/files", element: <FilesPage /> }])

describe("FilesPage mutation availability", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedApi.files.mockResolvedValue([])
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: [] })
  })

  const entry=(name:string)=>({name,path:name,size:5,isDirectory:false,modifiedAt:"2026-09-05T00:00:00Z"})

  it("keeps the path editable after a failed creation",async()=>{
    const user=userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.createFile.mockRejectedValueOnce(new Error("Name taken"))
    renderPage()
    await user.click(await screen.findByRole("button",{name:"New file"}))
    const name=screen.getByRole("textbox",{name:"Name"})
    await user.type(name,"build")
    await user.click(screen.getByRole("button",{name:"Create"}))
    expect(await screen.findByText("Name taken")).toBeVisible()
    expect(name).toHaveValue("build")
    await waitFor(()=>expect(name).toHaveFocus())
  })

  it("binds a collision to its observed version and keeps unrelated files ready",async()=>{
    const user=userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockResolvedValue([entry("a")])
    mockedApi.fileRevision.mockResolvedValue({...entry("a"),revision:"r1"})
    mockedApi.transferFile.mockResolvedValue(undefined)
    const {container}=renderPage()
    await screen.findByRole("button",{name:"a"})
    const input=container.querySelector<HTMLInputElement>("input[type=file]")!
    input.removeAttribute("aria-hidden")
    await user.upload(input,[new File(["new"],"a"),new File(["two"],"b")])
    await user.click(await screen.findByRole("button",{name:"Review replacement"}))
    expect(mockedApi.transferFile).not.toHaveBeenCalled()
    await user.click(await screen.findByRole("button",{name:"Replace this version"}))
    await user.click(screen.getByRole("button",{name:"Upload ready (2)"}))
    await screen.findByText(/2 uploaded/)
    expect(mockedApi.transferFile.mock.calls.map(([, ,file,revision])=>[file.name,revision])).toEqual([["a","r1"],["b",undefined]])
  })

  it("checks a canceled upload receipt without sending another copy", async () => {
    const user = userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockResolvedValue([entry("other")])
    mockedApi.transferFile.mockRejectedValueOnce({ code: "OUTCOME_UNKNOWN", receipt: "first" })
    const { container } = renderPage()
    await screen.findByRole("button", { name: "other" })
    const input = container.querySelector<HTMLInputElement>("input[type=file]")!
    input.removeAttribute("aria-hidden")
    await user.upload(input, new File(["bytes"], "example"))
    await user.click(await screen.findByRole("button", { name: "Upload ready (1)" }))
    const check = await screen.findByRole("button", { name: "Check upload" })
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    const lookup = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ status: 204 }))
    try {
      await user.click(check)
      expect(await screen.findByText(/1 uploaded/)).toBeVisible()
      expect(lookup).toHaveBeenCalledWith("/api/v1/write-receipts/first", expect.anything())
      expect(mockedApi.transferFile).toHaveBeenCalledOnce()
    } finally {
      lookup.mockRestore()
    }
  })

  it("requires a new preview when the ZIP destination changes",async()=>{
    const user=userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockResolvedValue([entry("pack.zip")])
    mockedApi.previewArchive.mockResolvedValue({files:1,bytes:5,destination:"pack",revision:"r1",replacements:[{...entry("existing"),revision:"old"}]})
    renderPage()
    await user.click(await screen.findByRole("button",{name:"pack.zip"}))
    await user.click(screen.getByRole("button",{name:"Preview extraction"}))
    const extract=await screen.findByRole("button",{name:"Extract files"})
    expect(screen.getByText(/^1 file · /)).toBeVisible()
    expect(screen.getByText(/^1 replacement · /)).toBeVisible()
    expect(extract).toBeDisabled()
    await user.click(screen.getByRole("checkbox",{name:/Replace the listed files/}))
    expect(extract).toBeEnabled()
    await user.type(screen.getByRole("textbox",{name:"Destination from root"}),"2")
    expect(screen.queryByRole("button",{name:"Extract files"})).not.toBeInTheDocument()
    expect(mockedApi.extractFile).not.toHaveBeenCalled()
  })

  it("uses properties and JAR details without a text request",async()=>{
    const user=userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockResolvedValue([{...entry("server.properties"),managedBy:"properties"},entry("b.jar")])
    renderPage()
    await user.click(await screen.findByRole("button",{name:"server.properties"}))
    expect(await screen.findByRole("link",{name:"Edit in Properties"})).toHaveAttribute("href","/servers/server-1/properties")
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button",{name:"b.jar"}))
    expect(await screen.findByRole("button",{name:"Install plugin"})).toBeVisible()
    expect(mockedApi.readFile).not.toHaveBeenCalled()
  })

  it("shows a failed request instead of an empty directory", async () => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockRejectedValueOnce(new Error("Disk unavailable"))
    renderPage()
    expect(await screen.findByText("Disk unavailable")).toBeVisible()
    expect(screen.queryByText("This folder is empty")).not.toBeInTheDocument()
  })

  it("disables file mutations while the server is transitioning", async () => {
    mockedApi.server.mockResolvedValue(server("Updating"))
    renderPage()

    const create = await screen.findByRole("button", { name: "New file" })
    await waitFor(() => {
      expect(create).toHaveAttribute("aria-disabled", "true")
      expect(screen.getByText("Files cannot be changed while the server is updating.")).toBeVisible()
      expect(screen.getByRole("button", { name: "Upload" })).toHaveAttribute("aria-disabled", "true")
      expect(screen.getByRole("button", { name: "New folder" })).toHaveAttribute("aria-disabled", "true")
    })
  })

  it.each(["Stopped", "Running", "Crashed"] satisfies ServerState[])("allows file mutations while the server is %s", async (state) => {
    mockedApi.server.mockResolvedValue(server(state))
    renderPage()

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Upload" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "New folder" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "New file" })).toBeEnabled()
    })
  })

  it.each([false, true])("keeps the current folder when a previous read settles, failed = %s", async (failed) => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockResolvedValue(["notes.txt", "world"].map((name) => ({
      name, path: name, size: 10, isDirectory: name === "world", modifiedAt: "2026-09-05T00:00:00Z",
    })))
    let finish!: (value: { content: string; revision: string }) => void
    let fail!: (reason: Error) => void
    const read = new Promise<{ content: string; revision: string }>((resolve, reject) => { finish = resolve; fail = reject })
    mockedApi.readFile.mockReturnValueOnce(read)
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "notes.txt" }))
    expect(screen.getByRole("button",{name:"Cancel opening"})).toBeVisible()
    const signal=mockedApi.readFile.mock.calls.at(-1)?.[2]
    expect(signal?.aborted).toBe(false)
    await user.click(screen.getByRole("button", { name: "world" }))
    expect(signal?.aborted).toBe(true)
    await act(async () => { if (failed) fail(new Error("Stale read")); else finish({ content: "old file", revision: "1" }) })
    expect(screen.queryByText("Stale read")).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Parent folder" })).toBeVisible()
  })

  it.each([false, true])("preserves edits made during a save, external change = %s", async (externalChange) => {
    mockedApi.server.mockResolvedValue(server("Stopped"))
    mockedApi.files.mockResolvedValue([{ name: "notes", path: "notes", size: 4, isDirectory: false, modifiedAt: "2026-09-05T00:00:00Z" }])
    mockedApi.readFile.mockResolvedValueOnce({ content: "base", revision: "r1" })
      .mockResolvedValueOnce({ content: externalChange ? "external" : "base1", revision: "r2" })
    let finishSave!: () => void
    mockedApi.saveFile.mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve }))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "notes" }))
    const contents = await screen.findByRole("textbox", { name: "File contents" })
    await user.type(contents, "1")
    await user.click(screen.getByRole("button", { name: "Save file" }))
    await waitFor(() => expect(mockedApi.saveFile).toHaveBeenCalledWith("server-1", "notes", "base1", "r1"))
    await user.type(contents, "2")
    await act(async () => finishSave())
    expect(contents).toHaveValue("base12")
    await user.click(await screen.findByRole("button", { name: "Save file" }))
    if (externalChange) {
      await waitFor(() => expect(mockedApi.readFile).toHaveBeenCalledTimes(2))
      expect(mockedApi.saveFile).toHaveBeenCalledTimes(1)
      expect(contents).toHaveValue("base12")
    } else {
      await waitFor(() => expect(mockedApi.saveFile).toHaveBeenCalledWith("server-1", "notes", "base12", "r2"))
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    }
  })

  it("supports Gate instance files while keeping forwarding keys protected", async () => {
    mockedApi.server.mockResolvedValue(server("Running", "Gate"))
    renderPage()

    expect(await screen.findByText("Manage this Gate instance’s files. Forwarding secrets remain protected.")).toBeVisible()
    expect(screen.getByText("Gate configuration, versions, rollback data, and logs are available here. The keys directory is intentionally hidden.")).toBeVisible()
    expect(screen.getByRole("button", { name: "New file" })).toBeEnabled()
  })
})

describe("File image preview", () => {
  const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue("blob:image-preview")
  const revokeObjectURL = vi.fn()

  beforeEach(() => {
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] })
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    })
    mockedApi.server.mockResolvedValue(server("Running"))
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: [] })
    mockedApi.files.mockResolvedValue([{ name: "server-icon.PNG", path: "server-icon.PNG", size: 100, isDirectory: false, modifiedAt: "2026-09-05T00:00:00Z" }])
    mockedApi.downloadFile.mockResolvedValue(new Blob(["image"], { type: "application/octet-stream" }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it("opens images as images and releases the preview URL when closed", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "server-icon.PNG" }))
    const dialog = await screen.findByRole("dialog")
    expect(await within(dialog).findByRole("img", { name: "server-icon.PNG" })).toHaveAttribute("src", "blob:image-preview")
    expect(mockedApi.readFile).not.toHaveBeenCalled()
    expect(mockedApi.downloadFile).toHaveBeenCalledWith("server-1", "server-icon.PNG", expect.any(AbortSignal))
    expect(createObjectURL.mock.calls[0][0]).toHaveProperty("type", "image/png")
    await user.click(within(dialog).getAllByRole("button", { name: "Close" })[0])
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:image-preview"))
  })

  it("shows a failed image request with a download option", async () => {
    mockedApi.downloadFile.mockRejectedValueOnce(new Error("Image unavailable"))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("button", { name: "server-icon.PNG" }))
    expect(await screen.findByText("Could not preview image")).toBeVisible()
    expect(screen.getByRole("link", { name: "Download image" })).toHaveAttribute("href", "/download-image")
  })
})

describe("FilesPage plugin installation", () => {
  const jar = { name: "motd.jar", path: "uploads/motd.jar", isDirectory: false, size: 2048, modifiedAt: new Date().toISOString() }

  it("copies a JAR into plugins from its menu and refreshes the listing", async () => {
    const user = userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Running", "Velocity"))
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: [] })
    mockedApi.files.mockResolvedValue([jar])
    mockedApi.installPluginFromFiles.mockResolvedValue({
      fileName: "motd.jar", alreadyInstalled: false, restartRequired: true,
      plugin: { fileName: "motd.jar", size: 2048, metadataFormat: "velocity-plugin.json", status: "Parsed", mods: [{ id: "motd", name: "MOTD", version: "1", description: null, authors: [] }] },
    })
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Actions for motd.jar" }))
    await user.click(await screen.findByRole("menuitem", { name: "Install plugin (copy to plugins)" }))
    await waitFor(() => expect(mockedApi.installPluginFromFiles).toHaveBeenCalledWith("server-1", "uploads/motd.jar", undefined))
    await waitFor(() => expect(mockedApi.files).toHaveBeenCalledTimes(2))
  })

  it("offers Install plugin only on servers that load plugins", async () => {
    const user = userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Stopped", "Fabric"))
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: [] })
    mockedApi.files.mockResolvedValue([jar])
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Actions for motd.jar" }))
    expect(await screen.findByRole("menuitem", { name: "Move or rename" })).toBeVisible()
    expect(screen.queryByRole("menuitem", { name: /Install plugin/ })).not.toBeInTheDocument()
  })
})

describe("FilesPage properties and backup exclusion", () => {
  const rootEntries = [
    { name: "bluemap", path: "bluemap", isDirectory: true, size: 0, modifiedAt: "2026-09-05T00:00:00Z" },
    { name: "logs", path: "logs", isDirectory: true, size: 0, modifiedAt: "2026-09-05T00:00:00Z" },
    { name: "notes.txt", path: "notes.txt", isDirectory: false, size: 2048, modifiedAt: "2026-09-05T00:00:00Z" },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    mockedApi.server.mockResolvedValue(server("Running"))
    mockedApi.files.mockResolvedValue(rootEntries)
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: [] })
    mockedApi.saveBackupSettings.mockImplementation(async (_id, excludedPaths) => ({ excludedPaths }))
  })

  it("toggles backup exclusion for a folder or file from its Properties modal", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Actions for bluemap" }))
    await user.click(await screen.findByRole("menuitem", { name: "Properties" }))
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText("bluemap", { selector: "dd" })).toBeVisible()

    const toggle = await within(dialog).findByRole("switch", { name: "Exclude from backups" })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", ["bluemap"]))
    await waitFor(() => expect(toggle).toBeChecked())

    await user.click(within(dialog).getAllByRole("button", { name: "Close" })[0])
    expect(await screen.findByText("Excluded from backups")).toBeVisible()

    await user.click(screen.getByRole("button", { name: "Actions for bluemap" }))
    await user.click(await screen.findByRole("menuitem", { name: "Properties" }))
    const reopened = await screen.findByRole("dialog")
    await user.click(await within(reopened).findByRole("switch", { name: "Exclude from backups" }))
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", []))
  })

  it("collapses nested exclusions when excluding their parent folder from Properties", async () => {
    const user = userEvent.setup()
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: ["logs/latest.log"] })
    renderPage()

    expect(await screen.findByText("1 excluded")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Actions for logs" }))
    await user.click(await screen.findByRole("menuitem", { name: "Properties" }))
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText(/1 item inside this folder is already excluded/)).toBeVisible()

    await user.click(within(dialog).getByRole("switch", { name: "Exclude from backups" }))
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", ["logs"]))
  })

  it("explains inherited parent exclusions and lets the user include the parent folder", async () => {
    const user = userEvent.setup()
    mockedApi.backupSettings.mockResolvedValue({ excludedPaths: ["bluemap"] })
    mockedApi.files.mockImplementation(async (_id, directory = "") =>
      directory === "bluemap"
        ? [{ name: "settings.conf", path: "bluemap/settings.conf", isDirectory: false, size: 512, modifiedAt: "2026-09-05T00:00:00Z" }]
        : rootEntries,
    )
    renderPage()

    await user.click(await screen.findByRole("button", { name: "bluemap" }))
    expect(await screen.findByText(/This folder is excluded from backups via/)).toBeVisible()
    await user.click(await screen.findByRole("button", { name: "Actions for settings.conf" }))
    await user.click(await screen.findByRole("menuitem", { name: "Properties" }))

    const dialog = await screen.findByRole("dialog")
    const toggle = await within(dialog).findByRole("switch", { name: "Exclude from backups" })
    expect(toggle).toBeChecked()
    expect(toggle).toBeDisabled()

    await user.click(within(dialog).getByRole("button", { name: "Include bluemap" }))
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", []))
  })

  it("allows toggling backup exclusions even while file mutations are paused", async () => {
    const user = userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Updating"))
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Actions for notes.txt" }))
    await user.click(await screen.findByRole("menuitem", { name: "Properties" }))
    const dialog = await screen.findByRole("dialog")
    await user.click(await within(dialog).findByRole("switch", { name: "Exclude from backups" }))
    await waitFor(() => expect(mockedApi.saveBackupSettings).toHaveBeenCalledWith("server-1", ["notes.txt"]))
  })

  it("omits backup exclusion controls in Properties for Gate proxies", async () => {
    const user = userEvent.setup()
    mockedApi.server.mockResolvedValue(server("Running", "Gate"))
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Actions for notes.txt" }))
    await user.click(await screen.findByRole("menuitem", { name: "Properties" }))
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText("notes.txt", { selector: "dd" })).toBeVisible()
    expect(within(dialog).queryByRole("switch", { name: "Exclude from backups" })).not.toBeInTheDocument()
    expect(mockedApi.backupSettings).not.toHaveBeenCalled()
  })
})
