import { type QueryClient } from "@tanstack/react-query"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { api, ApiError } from "@/lib/api"
import type { ModFileDto, ServerKind } from "@/lib/contracts"
import { ModsPage, PluginsPage } from "@/pages/mods-page"
import { toast } from "@/lib/toast"
import * as updateJobs from "@/lib/extension-update-jobs"
import { createTestQueryClient, makeCatalog, makeServer, renderRoute } from "@/test-helpers"

vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>()
  return { ApiError: original.ApiError, replacementsOf: original.replacementsOf, isReplacePrompt: original.isReplacePrompt, api: {
  server: vi.fn(),
  mods: vi.fn(),
  plugins: vi.fn(),
  catalog: vi.fn(),
  modrinthSearch: vi.fn(),
  modrinthVersions: vi.fn(),
  installModrinthMod: vi.fn(),
  installModrinthPlugin: vi.fn(),
  uploadPlugin: vi.fn(),
  modpackChanges: vi.fn(),modpackRepairPreview:vi.fn(),repairModpackFile:vi.fn(),
  job: vi.fn(),
  extensionUpdates: vi.fn(),extensionBatch:vi.fn().mockResolvedValue({batch:null}),
  markExtensionUpdatesSeen: vi.fn(),
  checkExtensionUpdates: vi.fn(),
  applyExtensionUpdate: vi.fn(),
  applyExtensionUpdates: vi.fn(),
  previewModrinthInstall: vi.fn(),
  previewExtensionUpdate: vi.fn(),
  modIconUrl: (id: string, fileName: string, revision: string) => `/api/v1/servers/${id}/mods/icon?file=${encodeURIComponent(fileName)}&v=${encodeURIComponent(revision)}`,
} }
})

const mockedApi = vi.mocked(api)
afterEach(()=>sessionStorage.clear())
const files: ModFileDto[] = [
  {
    fileName: "example.jar", size: 1536, metadataFormat: "fabric.mod.json", status: "Parsed", license: "MIT", message: null,
    mods: [
      { id: "example", name: "Example Mod", version: "1.2.3", description: "Primary description", authors: ["Alex"] },
      { id: "helper", name: "Helper", version: "4.5.6", description: "Secondary description", authors: ["Sam"] },
    ],
  },
  { fileName: "broken.jar", size: 12, metadataFormat: null, status: "Invalid", message: "Archive is malformed.", license: null, mods: [] },
]

function renderPage(kind: ServerKind = "Fabric", client: QueryClient = createTestQueryClient(), state: "Stopped" | "Running" = "Stopped") {
  mockedApi.server.mockResolvedValue(makeServer({ name: "Test", kind, state }))
  return renderRoute("/servers/server-1/mods", "/servers/:serverId/mods", <ModsPage />, {
    client, extraRoutes: [{ path: "/servers/:serverId", element: <h1>Overview</h1> }],
  })
}

function renderPluginsPage(kind: ServerKind = "Paper") {
  mockedApi.server.mockResolvedValue(makeServer({ name: "Paper", kind, version: kind === "Velocity" ? "3.4.0" : "1.21.8" }))
  return renderRoute("/servers/server-1/plugins", "/servers/:serverId/plugins", <PluginsPage />, {
    extraRoutes: [{ path: "/servers/:serverId", element: <h1>Overview</h1> }],
  })
}

describe("ModsPage", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 })
    mockedApi.mods.mockResolvedValue(files)
    mockedApi.extensionBatch.mockResolvedValue({batch:null})
    mockedApi.plugins.mockResolvedValue([{
      fileName: "example-plugin.jar", size: 2048, metadataFormat: "paper-plugin.yml", status: "Parsed",
      license: null, message: null,
      mods: [{ id: "ExamplePlugin", name: "Example Plugin", version: "3.0", description: "Paper plugin", authors: ["Ada"] }],
    }])
    mockedApi.catalog.mockResolvedValue(makeCatalog())
    mockedApi.modrinthSearch.mockResolvedValue({
      projects: [{
        id: "project-1", slug: "example", title: "Example Project", description: "A compatible mod",
        projectType: "mod", author: "Author", downloads: 1000, versions: ["1.21.8"], categories: ["fabric"], followers: 20,
        iconUrl: "https://cdn.modrinth.com/data/project-1/icon.png",
        featuredGalleryUrl: "https://cdn.modrinth.com/data/project-1/hero.png",
      }],
      offset: 0, limit: 20, total: 1,
    })
    mockedApi.modrinthVersions.mockResolvedValue([{
      id: "version-1", projectId: "project-1", name: "Beta build", versionNumber: "2.0-beta",
      versionType: "beta", publishedAt: new Date().toISOString(), gameVersions: ["1.21.8"],
      loaders: ["fabric"], fileName: "example.jar", fileSize: 100,
      dependencies: [{
        type: "required", projectId: "dependency-1", versionId: "dependency-version",
        fileName: "required-api.jar",
        projectTitle: "Required API", projectUrl: "https://modrinth.com/project/dependency-1",
        installedVersions: [],
      }],
    }])
    mockedApi.installModrinthMod.mockResolvedValue({
      id: "mod-job", type: "InstallMod", state: "Completed", progress: 100, serverId: "server-1",
    })
    mockedApi.installModrinthPlugin.mockResolvedValue({
      id: "plugin-job", type: "InstallPlugin", state: "Completed", progress: 100, serverId: "server-1",
    })
    mockedApi.extensionUpdates.mockResolvedValue({ folder: "mods", available: 0, unseen: 0, pending: 0, checkedAt: null })
    mockedApi.previewModrinthInstall.mockResolvedValue({ replacements: [] })
    mockedApi.previewExtensionUpdate.mockResolvedValue({ replacements: [] })
    mockedApi.markExtensionUpdatesSeen.mockResolvedValue({ folder: "mods", available: 1, unseen: 0, pending: 0, checkedAt: "2026-11-29T08:00:00Z" })
    mockedApi.modpackChanges.mockResolvedValue({
      modpack: { name: "Pack", version: "1.0", source: "Modrinth" },
      scannedAt: new Date().toISOString(), added: 1, modified: 1, removed: 0,
      changes: [
        { path: "config/example.cfg", status: "Modified", expectedSize: 10, currentSize: 12 },
        { path: "mods/added.jar", status: "Added", currentSize: 20 },
      ],
    })
  })

  afterEach(() => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 }))

  it("uses a full-width list until selection, then opens details on the desktop right", async () => {
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findAllByRole("columnheader")).toHaveLength(4)
    expect(screen.getByRole("columnheader", { name: "Mod" })).toBeVisible()
    expect(screen.getByRole("columnheader", { name: "File name" })).toBeVisible()
    expect(screen.getByRole("columnheader", { name: "Version" })).toBeVisible()
    expect(screen.getByRole("columnheader", { name: "File size" })).toBeVisible()
    expect(screen.getByText("Example Mod (+1)")).toBeVisible()
    expect(screen.getByText("example.jar")).toBeVisible()
    expect(screen.getByText("1.2.3")).toBeVisible()
    expect(screen.getByText("1.5 KiB")).toBeVisible()
    expect(screen.getAllByText("broken.jar")).toHaveLength(2)
    expect(screen.queryByRole("complementary", { name: "Selected mod details" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("row", { name: /Example Mod/ }))
    const details = screen.getByRole("complementary", { name: "Selected mod details" })
    expect(details).toHaveTextContent("Primary description")
    expect(details).toHaveTextContent("Helper")
    expect(screen.getByRole("region", { name: "Installed mods" }).compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole("row", { name: /Example Mod/ })).toHaveAttribute("aria-selected", "true")
    expect(details.parentElement).toHaveClass("lg:grid-cols-[minmax(0,3fr)_minmax(16rem,1fr)]")
  })

  it("supports keyboard selection and clears a selection removed by refresh", async () => {
    const { client } = renderPage()
    const row = await screen.findByRole("row", { name: /Example Mod/ })
    fireEvent.keyDown(row, { key: " " })
    expect(await screen.findByText("Primary description")).toBeVisible()

    mockedApi.mods.mockResolvedValue([files[1]])
    await client.invalidateQueries({ queryKey: ["mods", "server-1"] })
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Selected mod details" })).not.toBeInTheDocument())
  })

  it.each([390, 900])("opens the detail sheet at %ipx", async (width) => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width })
    const user = userEvent.setup()
    renderPage("NeoForge")

    await user.click(await screen.findByRole("row", { name: /Example Mod/ }))
    const sheet = await screen.findByRole("dialog", { name: "Example Mod (+1)" })
    expect(sheet).toHaveAttribute("data-side", "right")
    expect(sheet).toHaveTextContent("Primary description")
  })

  it("redirects non-modded servers without requesting an inventory", async () => {
    renderPage("Paper")
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeVisible()
    expect(mockedApi.mods).not.toHaveBeenCalled()
  })

  it("shows a loading state", async () => {
    mockedApi.mods.mockReturnValue(new Promise(() => undefined))
    renderPage()
    expect(await screen.findByText("Reading metadata from the mods directory.")).toBeVisible()
  })

  it("shows an empty state", async () => {
    mockedApi.mods.mockResolvedValue([])
    renderPage()
    expect(await screen.findByText("No mods found")).toBeVisible()
  })

  it("shows an error state", async () => {
    mockedApi.mods.mockRejectedValue(new Error("Scanner unavailable"))
    renderPage()
    expect(await screen.findByRole("alert")).toHaveTextContent("Scanner unavailable")
  })

  it("preselects required dependencies and allows excluding them from installation", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    expect(await screen.findByText("Example Project")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Choose Example Project" }))

    const dialog = await screen.findByRole("dialog", { name: "Example Project" })
    expect(dialog).toHaveTextContent("2.0-beta")
    expect(dialog).toHaveTextContent("Select dependencies to install")
    const dependency = screen.getByRole("link", { name: "Required API" })
    expect(dependency).toHaveAttribute("href", "https://modrinth.com/project/dependency-1")
    expect(dependency).toHaveAttribute("target", "_blank")
    expect(dependency).toHaveAttribute("rel", "noreferrer")
    const checkbox = screen.getByRole("checkbox", { name: "Install Required API" })
    expect(checkbox).toBeChecked()

    await user.click(checkbox)
    expect(checkbox).not.toBeChecked()
    await user.click(screen.getByRole("button", { name: "Install mod" }))
    await waitFor(() => expect(mockedApi.installModrinthMod).toHaveBeenCalledWith(
      "server-1", "project-1", "version-1", [], false, undefined, [],
    ))
  })

  it("reports an installed dependency version and leaves it unchecked", async () => {
    const user = userEvent.setup()
    mockedApi.modrinthVersions.mockResolvedValue([{
      id: "version-1", projectId: "project-1", name: "Beta build", versionNumber: "2.0-beta",
      versionType: "beta", publishedAt: new Date().toISOString(), gameVersions: ["1.21.8"],
      loaders: ["fabric"], fileName: "example.jar", fileSize: 100,
      dependencies: [{
        type: "required", projectId: "dependency-1", versionId: "dependency-version",
        fileName: "required-api.jar", projectTitle: "Required API",
        projectUrl: "https://modrinth.com/project/dependency-1",
        installedVersions: [{
          versionId: "older-dependency-version",
          versionNumber: "0.100.4+1.21.8",
          fileName: "fabric-api-0.100.4.jar",
        }],
      }],
    }])
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Example Project" }))

    const checkbox = await screen.findByRole("checkbox", { name: "Install Required API" })
    expect(checkbox).not.toBeChecked()
    expect(checkbox).not.toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "A different version is already installed: 0.100.4+1.21.8 (fabric-api-0.100.4.jar). Select it to replace the installed version with the one this mod requires; you will be asked to confirm.",
    )
    expect(screen.getByRole("dialog")).not.toHaveTextContent("remove the installed version")
    await user.click(screen.getByRole("button", { name: "Install mod" }))
    await waitFor(() => expect(mockedApi.installModrinthMod).toHaveBeenCalledWith(
      "server-1", "project-1", "version-1", [], false, undefined, [],
    ))
  })

  it("keeps a dependency pinned to another installed version selectable, and sends it once checked", async () => {
    const user = userEvent.setup()
    mockedApi.modrinthVersions.mockResolvedValue([{
      id: "version-1", projectId: "project-1", name: "Build", versionNumber: "2.0",
      versionType: "release", publishedAt: new Date().toISOString(), gameVersions: ["1.21.8"],
      loaders: ["fabric"], fileName: "example.jar", fileSize: 100,
      dependencies: [{
        type: "required", projectId: "dependency-1", versionId: "dependency-version",
        fileName: "required-api.jar", projectTitle: "Required API", projectUrl: null,
        installedVersions: [{ versionId: "older-dependency-version", versionNumber: "0.9", fileName: "required-api-0.9.jar" }],
      }, {
        // Satisfied by the installed copy: nothing to install, so it cannot be selected.
        type: "required", projectId: "dependency-2", versionId: null,
        fileName: null, projectTitle: "Satisfied API", projectUrl: null,
        installedVersions: [{ versionId: "any", versionNumber: "1.0", fileName: "satisfied-api.jar" }],
      }],
    }])
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Example Project" }))
    const pinned = await screen.findByRole("checkbox", { name: "Install Required API" })
    expect(screen.getByRole("checkbox", { name: "Install Satisfied API" })).toHaveAttribute("aria-disabled", "true")
    await user.click(pinned)
    expect(pinned).toBeChecked()
    await user.click(screen.getByRole("button", { name: "Install mod" }))
    await waitFor(() => expect(mockedApi.previewModrinthInstall).toHaveBeenCalledWith("server-1", "mod", {
      projectId: "project-1", versionId: "version-1", selectedDependencyProjectIds: ["dependency-1"], reinstall: false,
    }, expect.any(AbortSignal)))
    await waitFor(() => expect(mockedApi.installModrinthMod).toHaveBeenCalledWith(
      "server-1", "project-1", "version-1", ["dependency-1"], false, undefined, [],
    ))
  })

  it("requires acknowledgment of an unresolved dependency and ties it to the exact plan",async()=>{
    const user=userEvent.setup()
    mockedApi.previewModrinthInstall.mockResolvedValue({replacements:[],plan:{
      platform:"Fabric",gameVersion:"1.21.8",revision:"r1",restartRequired:true,needsOverride:true,
      files:[{action:"Add",name:"Nested library",size:52},{action:"Skip",name:"External library",size:0,warning:"Install the library manually."}],
    }})
    renderPage()
    await user.click(await screen.findByRole("tab",{name:"Browse Modrinth"}))
    await user.click(await screen.findByRole("button",{name:"Choose Example Project"}))
    expect(await screen.findByText("Install the library manually.")).toBeVisible()
    expect(screen.getByText("Nested library")).toBeVisible()
    const submit=screen.getByRole("button",{name:"Install mod"})
    expect(submit).toBeDisabled()
    await user.click(screen.getByRole("checkbox",{name:"Accept unmet requirements"}))
    await user.click(submit)
    await waitFor(()=>expect(mockedApi.installModrinthMod).toHaveBeenCalledWith("server-1","project-1","version-1",["dependency-1"],false,undefined,[],{planRevision:"r1",allowMissingRequirements:true}))
  })

  it("keeps the catalog search and gallery across tabs and resets to this server",async()=>{
    const user=userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole("tab",{name:"Browse Modrinth"}))
    await user.type(await screen.findByRole("textbox",{name:"Search Modrinth mods"}),"example")
    await user.click(screen.getByRole("button",{name:"Search"}))
    await user.click(screen.getByRole("button",{name:"Gallery view"}))
    await user.click(screen.getByRole("tab",{name:/Installed/}))
    await user.click(screen.getByRole("tab",{name:"Browse Modrinth"}))
    expect(screen.getByRole("textbox",{name:"Search Modrinth mods"})).toHaveValue("example")
    expect(document.querySelector('[data-modrinth-card="gallery"]')).not.toBeNull()
    await user.click(screen.getByRole("button",{name:"Reset to server defaults"}))
    expect(screen.getByRole("textbox",{name:"Search Modrinth mods"})).toHaveValue("")
  })

  it("defaults filters to the server and swaps between list and gallery views", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await screen.findByText("Example Project")
    expect(mockedApi.modrinthSearch).toHaveBeenCalledWith("mod", "", 0, {
      serverId: "server-1",
      gameVersion: "1.21.8",
      loader: "fabric",
      limit: 20,
    }, expect.any(AbortSignal))
    expect(screen.getByRole("combobox", { name: "Minecraft version" })).toHaveTextContent("1.21.8")
    expect(screen.getByRole("combobox", { name: "Loader" })).toHaveTextContent("Fabric")
    expect(document.querySelector('[data-slot="avatar"]')).toHaveClass("size-24", "rounded-xl")
    expect(document.querySelector('[data-modrinth-toolbar]')).toHaveClass("mx-auto", "lg:w-2/3")
    expect(document.querySelector('[data-modrinth-results]')).toHaveClass("mx-auto", "lg:w-2/3")
    expect(document.querySelector('[data-modrinth-card="list"]')).toHaveClass("h-48", "sm:h-32")

    await user.click(screen.getByRole("button", { name: "Gallery view" }))
    expect(document.querySelector('img[src="https://cdn.modrinth.com/data/project-1/hero.png"]')).toBeInTheDocument()
    expect(document.querySelector('[data-modrinth-card="gallery"]')).toHaveClass("h-[21.5rem]")
  })

  it("shows Paper plugins and browses Modrinth with Paper defaults", async () => {
    const user = userEvent.setup()
    mockedApi.modrinthSearch.mockResolvedValue({
      projects: [{
        id: "plugin-1", slug: "plugin", title: "Example Plugin", description: "A compatible plugin",
        projectType: "plugin", author: "Author", downloads: 500, versions: ["1.21.8"],
        categories: ["paper"], followers: 12,
      }],
      offset: 0, limit: 20, total: 1,
    })
    renderPluginsPage()

    expect(await screen.findByText("example-plugin.jar")).toBeVisible()
    await user.click(screen.getByRole("tab", { name: "Browse Modrinth" }))
    await screen.findAllByText("Example Plugin")
    expect(mockedApi.modrinthSearch).toHaveBeenCalledWith("plugin", "", 0, {
      serverId: "server-1",
      gameVersion: "1.21.8",
      loader: "paper",
      limit: 20,
    }, expect.any(AbortSignal))
    await user.click(screen.getByRole("button", { name: "Choose Example Plugin" }))
    await user.click(await screen.findByRole("button", { name: "Install plugin" }))
    await waitFor(() => expect(mockedApi.installModrinthPlugin).toHaveBeenCalledWith(
      "server-1", "plugin-1", "version-1", ["dependency-1"], false, undefined, [],
    ))
  })

  it("shows an available Modrinth update beside the installed version and applies it in place", async () => {
    const user = userEvent.setup()
    const updatable: ModFileDto = {
      ...files[0],
      modrinth: {
        status: "Identified", projectId: "example-project", versionId: "v1", versionNumber: "1.2.3", checkedAt: "2026-11-29T08:00:00Z",
        update: { versionId: "v2", versionNumber: "1.3.0", versionName: "Example 1.3", publishedAt: "2026-11-28T00:00:00Z", seen: false },
      },
    }
    mockedApi.mods.mockResolvedValue([updatable, files[1]])
    mockedApi.extensionUpdates.mockResolvedValue({ folder: "mods", available: 1, unseen: 1, pending: 0, checkedAt: "2026-11-29T08:00:00Z" })
    mockedApi.applyExtensionUpdate.mockResolvedValue({ id: "update-job", type: "InstallMod", state: "Running", progress: 10, serverId: "server-1" })
    mockedApi.job.mockResolvedValue({ id: "update-job", type: "InstallMod", state: "Completed", progress: 100, serverId: "server-1", message: "Mod updated to 1.3.0" })
    renderPage()

    const row = (await screen.findByText("Example Mod (+1)")).closest("tr")!
    expect(row).toHaveTextContent("1.2.3")
    // The update is one button on the version's line: the target version and an unread mark.
    const update = within(row).getByRole("button", { name: "Update Example Mod (+1) to 1.3.0" })
    expect(update).toHaveTextContent("1.3.0")
    expect(update).toHaveAttribute("aria-description", "New · 1.3.0 available")
    expect(update).toHaveAttribute("data-update-unseen")
    expect(update.closest("[data-row-band]")).toHaveTextContent("1.2.3")
    // Viewing the list reads the updates it shows, by file and version, which clears the sidebar indicator.
    // An update found after this list loaded is not among them and stays unread.
    await waitFor(() => expect(mockedApi.markExtensionUpdatesSeen).toHaveBeenCalledWith("server-1", [{ fileName: "example.jar", versionId: "v2" }]))
    expect(screen.getByRole("heading", { name: "Installed mods" }).closest("section")).toHaveTextContent("Modrinth updates checked")

    await user.click(screen.getByRole("button", { name: "Update Example Mod (+1) to 1.3.0" }))
    // The action does not also select the row.
    expect(screen.queryByRole("complementary", { name: "Selected mod details" })).not.toBeInTheDocument()
    // The request names the installed version shown, so a same-name file holding another version is rejected.
    await waitFor(() => expect(mockedApi.applyExtensionUpdate).toHaveBeenCalledWith("server-1", "mod", { fileName: "example.jar", versionId: "v2", installedVersionId: "v1" }))
    await waitFor(() => expect(mockedApi.job).toHaveBeenCalledWith("update-job"), { timeout: 3_000 })
    await waitFor(() => expect(mockedApi.mods.mock.calls.length).toBeGreaterThan(1))
  })

  it("checks Modrinth for updates on request", async () => {
    const user = userEvent.setup()
    mockedApi.checkExtensionUpdates.mockResolvedValue({ folder: "mods", available: 0, unseen: 0, pending: 0, checkedAt: "2026-11-29T09:00:00Z" })
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Check for updates" }))
    await waitFor(() => expect(mockedApi.checkExtensionUpdates).toHaveBeenCalledWith("server-1"))
    await waitFor(() => expect(mockedApi.mods).toHaveBeenCalledTimes(2))
  })

  it("offers a neutral replacement when the installed copy's release date is unknown", async () => {
    const user = userEvent.setup()
    mockedApi.mods.mockResolvedValue([{
      ...files[0], modrinth: { status: "Pending", checkedAt: null, update: null },
    }])
    mockedApi.modrinthVersions.mockResolvedValue([{
      id: "version-1", projectId: "project-1", name: "New build", versionNumber: "2.0",
      versionType: "release", publishedAt: new Date().toISOString(), gameVersions: ["1.21.8"],
      loaders: ["fabric"], fileName: "example-2.jar", fileSize: 100, dependencies: [],
      installedVersions: [{ versionId: "version-0", versionNumber: "1.0", fileName: "example.jar" }],
    }])
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Example Project" }))

    const dialog = await screen.findByRole("dialog")
    await waitFor(() => expect(dialog).toHaveTextContent("Installed: 1.0 (example.jar). Replacing swaps it for this version in place."))
    expect(screen.getByRole("button", { name: "Replace mod" })).toBeVisible()
  })

  it("labels the picker action from the installed version and its release date", async () => {
    const user = userEvent.setup()
    const version = (id: string, versionNumber: string, publishedAt: string) => ({
      id, projectId: "project-1", name: versionNumber, versionNumber, versionType: "release" as const, publishedAt,
      gameVersions: ["1.21.8"], loaders: ["fabric"], fileName: `example-${versionNumber}.jar`, fileSize: 100, dependencies: [],
      // The installed 2.0 is filtered out of this list (another Minecraft version), but it carries its own date.
      installedVersions: [{ versionId: "installed", versionNumber: "2.0", fileName: "example-2.0.jar", publishedAt: "2026-06-01T00:00:00Z" }],
    })
    mockedApi.modrinthVersions.mockResolvedValue([
      version("newer", "3.0", "2026-09-01T00:00:00Z"),
      version("older", "1.0", "2026-01-01T00:00:00Z"),
    ])
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Example Project" }))
    const dialog = await screen.findByRole("dialog")
    expect(await within(dialog).findByRole("button", { name: "Update mod" })).toBeVisible()
    expect(dialog).toHaveTextContent("This version is newer; updating replaces it in place.")

    await user.click(within(dialog).getByRole("combobox", { name: "Mod version" }))
    await user.click(await screen.findByRole("option", { name: /^1\.0/ }))
    expect(await within(dialog).findByRole("button", { name: "Downgrade mod" })).toBeVisible()
    expect(dialog).toHaveTextContent("This version is older; downgrading replaces it in place.")
    await user.click(within(dialog).getByRole("button", { name: "Downgrade mod" }))
    await waitFor(() => expect(mockedApi.installModrinthMod).toHaveBeenCalledWith("server-1", "project-1", "older", [], false, undefined, []))
  })

  it("offers to reinstall the exact installed plugin version and sends a real reinstall", async () => {
    const user = userEvent.setup()
    const success = vi.spyOn(toast, "success")
    mockedApi.modrinthSearch.mockResolvedValue({
      projects: [{
        id: "voicechat", slug: "simple-voice-chat", title: "Simple Voice Chat", description: "Proximity voice chat",
        projectType: "plugin", author: "henkelmax", downloads: 500, versions: [], categories: ["velocity"], followers: 12,
        iconUrl: "https://cdn.modrinth.com/data/voicechat/icon.png",
      }],
      offset: 0, limit: 20, total: 1,
    })
    mockedApi.modrinthVersions.mockResolvedValue([{
      id: "velocity-2.6.26", projectId: "voicechat", name: "velocity-2.6.26", versionNumber: "velocity-2.6.26",
      versionType: "alpha", publishedAt: "2026-11-20T00:00:00Z", gameVersions: [], loaders: ["velocity"],
      fileName: "voicechat-velocity-2.6.26.jar", fileSize: 100, fileSha512: "incoming-voicechat", dependencies: [],
      installedVersions: [{ versionId: "velocity-2.6.26", versionNumber: "velocity-2.6.26", fileName: "voicechat-velocity-2.6.26.jar", publishedAt: "2026-11-20T00:00:00Z", sha512: "installed-voicechat" }],
    }])
    renderPluginsPage("Velocity")

    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Simple Voice Chat" }))
    const dialog = await screen.findByRole("dialog")
    const reinstall = await within(dialog).findByRole("button", { name: "Reinstall plugin" })
    expect(dialog).toHaveTextContent("Reinstalling downloads it again and replaces the file in place.")
    expect(within(dialog).queryByRole("button", { name: "Install plugin" })).not.toBeInTheDocument()
    // The dialog icon is drawn at the slot's own 40px size, so it is never cropped.
    expect(dialog.querySelector('[data-slot="dialog-icon"] [data-slot="avatar"]')).toHaveAttribute("data-size", "sm")
    await user.click(reinstall)
    await waitFor(() => expect(mockedApi.installModrinthPlugin).toHaveBeenCalledWith("server-1", "voicechat", "velocity-2.6.26", [], true, undefined,
      // The copy the dialog showed, so the job replaces exactly that file and content.
      [{ fileName: "voicechat-velocity-2.6.26.jar", sha512: "installed-voicechat", incomingSha512: "incoming-voicechat" }]))
    await waitFor(() => expect(success).toHaveBeenCalledWith("Plugin reinstalled", expect.anything()))
  })

  it("truncates a long JAR name inside its cell so the stacked layout cannot wrap it", async () => {
    const long = "create-fabric-0.5.1-j-build.1631+mc1.20.1-with-an-unusually-long-classifier-and-no-spaces-at-all.jar"
    mockedApi.mods.mockResolvedValue([{ ...files[0], fileName: long }])
    renderPage()

    const cell = (await screen.findAllByTitle(long)).find((element) => element.tagName === "TD")!
    const name = cell.querySelector("[data-file-name]")!
    expect(name).toHaveTextContent(long)
    // The cell wraps in the stacked layout; the inner block is what truncates.
    expect(name).toHaveClass("block", "min-w-0", "truncate")
    expect(cell).not.toHaveClass("truncate")
  })

  it("shows each file's Modrinth icon, its embedded logo, or the default glyph in a fixed box", async () => {
    const user = userEvent.setup()
    mockedApi.mods.mockResolvedValue([
      { ...files[0], hasIcon: true, iconRevision: "a1b2c3d4400", modrinth: { status: "Identified", projectId: "p", versionId: "v", versionNumber: "1.2.3", checkedAt: null, update: null, iconUrl: "https://cdn.modrinth.com/data/p/icon.png" } },
      { ...files[0], fileName: "logo.jar", hasIcon: true, iconRevision: "deadbeef9f", mods: [{ ...files[0].mods[0], name: "Logo Mod" }] },
      files[1],
    ])
    renderPage()

    const icon = (name: string) => screen.getAllByText(name)[0].closest("tr")!.querySelector('[data-slot="extension-icon"]')!
    await screen.findByText("Logo Mod")
    expect(icon("Example Mod (+1)").querySelector("img")).toHaveAttribute("src", "https://cdn.modrinth.com/data/p/icon.png")
    expect(icon("Logo Mod").querySelector("img")).toHaveAttribute("src", "/api/v1/servers/server-1/mods/icon?file=logo.jar&v=deadbeef9f")
    expect(icon("broken.jar")).toHaveAttribute("data-source", "fallback")
    // A Modrinth icon that fails gives way to the logo in the JAR.
    fireEvent.error(icon("Example Mod (+1)").querySelector("img")!)
    expect(icon("Example Mod (+1)").querySelector("img")).toHaveAttribute("src", "/api/v1/servers/server-1/mods/icon?file=example.jar&v=a1b2c3d4400")
    fireEvent.error(icon("Example Mod (+1)").querySelector("img")!)
    expect(icon("Example Mod (+1)")).toHaveAttribute("data-source", "fallback")

    // Contain-fit, so a wide or tall logo is shown whole rather than cropped.
    expect(icon("Logo Mod").querySelector("img")).toHaveClass("object-contain")
    expect(icon("Logo Mod").querySelector("img")).not.toHaveClass("object-cover")

    await user.click(screen.getByRole("row", { name: /Logo Mod/ }))
    const details = screen.getByRole("complementary", { name: "Selected mod details" })
    expect(details.querySelector('[data-slot="extension-icon"] img')).toHaveAttribute("src", "/api/v1/servers/server-1/mods/icon?file=logo.jar&v=deadbeef9f")
  })

  it("shows pack drift in its own Changes tab", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole("tab", { name: "Changes" }))

    expect(await screen.findByText("config/example.cfg")).toBeVisible()
    expect(screen.getByText("mods/added.jar")).toBeVisible()
    expect(screen.getByText("1 modified")).toBeVisible()
    expect(screen.getByText("1 added mod")).toBeVisible()
  })

  it("filters a pack scan, follows the file and confirms only the reviewed original",async()=>{
    const user=userEvent.setup()
    const plan={path:"config/example.cfg",pack:"Pack",version:"1.0",ready:true,revision:"r123",originalBytes:10,currentBytes:12,backupSourceBytes:2400,peakBytes:8000,availableBytes:12500,source:"Original pack archive"}
    mockedApi.modpackRepairPreview.mockResolvedValue(plan)
    mockedApi.repairModpackFile.mockResolvedValue({id:"r-job",type:"ModpackRepair",progress:0,state:"Queued"})
    mockedApi.job.mockResolvedValue({id:"r-job",type:"ModpackRepair",progress:100,state:"Completed",resultBackupId:"safety"})
    renderPage()
    await user.click(await screen.findByRole("tab",{name:"Changes"}))
    await user.type(await screen.findByRole("searchbox",{name:"Search paths"}),"CONFIG")
    expect(screen.queryByText("mods/added.jar")).not.toBeInTheDocument()
    expect(screen.getByRole("link",{name:"Open in Files"})).toHaveAttribute("href","/servers/server-1/files?folder=config&filter=example.cfg")
    await user.click(screen.getByRole("button",{name:"Clear filters"}))
    expect(screen.getAllByRole("button",{name:/Review repair/})).toHaveLength(1)
    await user.click(screen.getByRole("button",{name:/Review repair/}))
    expect(await screen.findByText(/Original pack archive/)).toBeVisible()
    expect(mockedApi.repairModpackFile).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button",{name:"Back up and repair"}))
    expect(mockedApi.repairModpackFile).toHaveBeenCalledWith("server-1","config/example.cfg","r123")
    expect(await screen.findByRole("link",{name:"Open pinned safety backup"})).toHaveAttribute("href","/servers/server-1/backups?backup=safety")
    expect(screen.getByRole("link",{name:"View repair job"})).toHaveAttribute("href","/activity?job=r-job")
    await waitFor(()=>expect(mockedApi.modpackChanges).toHaveBeenCalledTimes(2))
  })
  it("requires the server to stop before reviewing a pack repair",async()=>{
    const user=userEvent.setup()
    renderPage("Fabric",createTestQueryClient(),"Running")
    await user.click(await screen.findByRole("tab",{name:"Changes"}))
    expect(await screen.findByRole("button",{name:/Review repair/})).toBeDisabled()
    expect(screen.getByText(/Repair needs a stopped server/)).toBeVisible()
  })

  it("offers to replace a different installed copy of an uploaded plugin, and Escape keeps it", async () => {
    const user = userEvent.setup()
    const replacement = {
      installed: { fileName: "Motd-spigot.jar", name: "Motd", version: "0.9" },
      installedSha512: "abc123",
      incoming: { fileName: "Motd-paper.jar", name: "Motd", version: "1.1" },
      reason: "same-plugin-id" as const,
      incomingSha512: "in-paper",
    }
    mockedApi.uploadPlugin.mockRejectedValueOnce(new ApiError("Motd 0.9 (Motd-spigot.jar) is already installed.", 409, "PLUGIN_ALREADY_INSTALLED", undefined, [replacement]))
    renderPluginsPage()
    const upload = await screen.findByRole("button", { name: "Upload plugin JAR" })
    await waitFor(() => expect(upload).not.toHaveAttribute("aria-disabled", "true"))
    const jar = new File(["jar"], "Motd-paper.jar", { type: "application/java-archive" })
    await user.upload(screen.getByTestId("plugin-jar-input"), jar)

    const dialog = await screen.findByRole("alertdialog", { name: "Replace the installed plugin?" })
    const rows = within(dialog).getByRole("list", { name: "Files to replace" })
    expect(rows).toHaveTextContent("Same plugin ID")
    expect(rows).toHaveTextContent("InstalledMotd 0.9Motd-spigot.jar")
    expect(rows).toHaveTextContent("Replaced byMotd 1.1Motd-paper.jar")
    // Focus starts on the safe choice, and Escape cancels without sending anything.
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus())
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(mockedApi.uploadPlugin).toHaveBeenCalledTimes(1)

    mockedApi.uploadPlugin.mockRejectedValueOnce(new ApiError("Conflict", 409, "PLUGIN_ALREADY_INSTALLED", undefined, [replacement]))
    mockedApi.uploadPlugin.mockResolvedValueOnce({
      fileName: "Motd-paper.jar", alreadyInstalled: false, restartRequired: false, replacedFiles: ["Motd-spigot.jar"],
      plugin: { fileName: "Motd-paper.jar", size: 10, metadataFormat: "plugin.yml", status: "Parsed", mods: [{ id: "Motd", name: "Motd", version: "1.1", description: null, authors: [] }] },
    })
    await user.upload(screen.getByTestId("plugin-jar-input"), jar)
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Replace" }))
    // The confirmation names the file and the content it showed.
    await waitFor(() => expect(mockedApi.uploadPlugin).toHaveBeenLastCalledWith("server-1", jar, [{ fileName: "Motd-spigot.jar", sha512: "abc123", incomingSha512: "in-paper" }]))
  })

  it("asks before a catalog install replaces another copy of the plugin and sends only the confirmed files", async () => {
    const user = userEvent.setup()
    mockedApi.modrinthSearch.mockResolvedValue({
      projects: [{
        id: "plugin-1", slug: "plugin", title: "Example Plugin", description: "A compatible plugin",
        projectType: "plugin", author: "Author", downloads: 500, versions: ["1.21.8"],
        categories: ["paper"], followers: 12,
      }],
      offset: 0, limit: 20, total: 1,
    })
    mockedApi.previewModrinthInstall.mockResolvedValueOnce({ replacements: [{
      installed: { fileName: "example-spigot.jar", name: "Example", version: "1.0" },
      installedSha512: "def456",
      incoming: { fileName: "example-paper.jar", name: "Example", version: "1.1" },
      reason: "same-plugin-id",
      incomingSha512: "in-example",
    }] })
    renderPluginsPage()
    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Example Plugin" }))
    await user.click(await screen.findByRole("button", { name: "Install plugin" }))

    const dialog = await screen.findByRole("alertdialog", { name: "Replace the installed plugin?" })
    expect(dialog).toHaveTextContent("example-spigot.jar")
    expect(dialog).toHaveTextContent("example-paper.jar")
    expect(mockedApi.installModrinthPlugin).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Replace" }))
    await waitFor(() => expect(mockedApi.installModrinthPlugin).toHaveBeenCalledWith(
      "server-1", "plugin-1", "version-1", ["dependency-1"], false, [{ fileName: "example-spigot.jar", sha512: "def456", incomingSha512: "in-example" }], [],
    ))
    expect(mockedApi.previewModrinthInstall).toHaveBeenCalledTimes(1)
  })

  it("asks again when a catalog install's job finds a replacement nobody confirmed", async () => {
    const user = userEvent.setup()
    mockedApi.modrinthSearch.mockResolvedValue({
      projects: [{
        id: "plugin-1", slug: "plugin", title: "Example Plugin", description: "A compatible plugin",
        projectType: "plugin", author: "Author", downloads: 500, versions: ["1.21.8"],
        categories: ["paper"], followers: 12,
      }],
      offset: 0, limit: 20, total: 1,
    })
    const conflict = {
      installed: { fileName: "example-spigot.jar", name: "Example", version: "1.0" }, installedSha512: "def456",
      incoming: { fileName: "example-paper.jar", name: "Example", version: "1.1" }, reason: "same-plugin-id" as const, incomingSha512: "in-example",
    }
    // Nothing to replace when asked; the plugin appeared before the job ran.
    mockedApi.previewModrinthInstall.mockResolvedValueOnce({ replacements: [] }).mockResolvedValueOnce({ replacements: [conflict] })
    mockedApi.installModrinthPlugin.mockResolvedValueOnce({
      id: "plugin-job", type: "InstallPlugin", state: "Failed", progress: 100, serverId: "server-1",
      error:"Recheck installed files.",errorCode:"PLUGIN_ALREADY_INSTALLED",replacements:[conflict],
    })
    renderPluginsPage()
    await user.click(await screen.findByRole("tab", { name: "Browse Modrinth" }))
    await user.click(await screen.findByRole("button", { name: "Choose Example Plugin" }))
    await user.click(await screen.findByRole("button", { name: "Install plugin" }))

    const dialog = await screen.findByRole("alertdialog", { name: "Replace the installed plugin?" })
    expect(dialog).toHaveTextContent("example-spigot.jar")
    await user.click(within(dialog).getByRole("button", { name: "Replace" }))
    await waitFor(() => expect(mockedApi.installModrinthPlugin).toHaveBeenLastCalledWith(
      "server-1", "plugin-1", "version-1", ["dependency-1"], false, [{ fileName: "example-spigot.jar", sha512: "def456", incomingSha512: "in-example" }], [],
    ))
    expect(mockedApi.installModrinthPlugin).toHaveBeenCalledTimes(2)
  })

  it("asks before a single update replaces another installed file and cancels without updating", async () => {
    const user = userEvent.setup()
    mockedApi.mods.mockResolvedValue([{
      ...files[0],
      modrinth: {
        status: "Identified", projectId: "example-project", versionId: "v1", versionNumber: "1.2.3", checkedAt: "2026-11-29T08:00:00Z",
        update: { versionId: "v2", versionNumber: "1.3.0", versionName: "Example 1.3", publishedAt: "2026-11-28T00:00:00Z", seen: true },
      },
    }])
    mockedApi.previewExtensionUpdate.mockResolvedValue({ replacements: [{
      installed: { fileName: "lib.jar", name: "Library", version: "1.0" },
      installedSha512: "aaa",
      incoming: { fileName: "lib-2.jar", name: "Library", version: "2.0" },
      reason: "dependency-version",
      incomingSha512: "bbb",
    }] })
    mockedApi.applyExtensionUpdate.mockResolvedValue({ id: "update-job", type: "InstallMod", state: "Running", progress: 10, serverId: "server-1" })
    mockedApi.job.mockResolvedValue({ id: "update-job", type: "InstallMod", state: "Completed", progress: 100, serverId: "server-1" })
    renderPage()

    await user.click(await screen.findByRole("button", { name: "Update Example Mod (+1) to 1.3.0" }))
    let dialog = await screen.findByRole("alertdialog", { name: "Replace the installed mod?" })
    expect(dialog).toHaveTextContent("Dependency at another version")
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(mockedApi.applyExtensionUpdate).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "Update Example Mod (+1) to 1.3.0" }))
    dialog = await screen.findByRole("alertdialog", { name: "Replace the installed mod?" })
    await user.click(within(dialog).getByRole("button", { name: "Replace" }))
    await waitFor(() => expect(mockedApi.applyExtensionUpdate).toHaveBeenCalledWith("server-1", "mod", {
      fileName: "example.jar", versionId: "v2", installedVersionId: "v1", replace: [{ fileName: "lib.jar", sha512: "aaa", incomingSha512: "bbb" }],
    }))
  })

  it("keeps every plugin source reachable on an empty Velocity inventory and uploads a JAR", async () => {
    const user = userEvent.setup()
    mockedApi.plugins.mockResolvedValue([])
    mockedApi.uploadPlugin.mockResolvedValue({
      fileName: "motd.jar", alreadyInstalled: false, restartRequired: false,
      plugin: { fileName: "motd.jar", size: 10, metadataFormat: "velocity-plugin.json", status: "Parsed", mods: [{ id: "motd", name: "MOTD", version: "1", description: null, authors: [] }] },
    })
    renderPluginsPage("Velocity")

    expect(await screen.findByText("No plugins found")).toBeVisible()
    expect(screen.getByRole("link", { name: "Open Files" })).toHaveAttribute("href", "/servers/server-1/files")
    expect(screen.getByRole("tab", { name: "Browse Modrinth" })).toBeVisible()
    const upload = screen.getByRole("button", { name: "Upload plugin JAR" })
    await waitFor(() => expect(upload).not.toHaveAttribute("aria-disabled", "true"))
    const jar = new File(["jar"], "motd.jar", { type: "application/java-archive" })
    await user.upload(screen.getByTestId("plugin-jar-input"), jar)
    await waitFor(() => expect(mockedApi.uploadPlugin).toHaveBeenCalledWith("server-1", jar, undefined))
    await waitFor(() => expect(mockedApi.plugins).toHaveBeenCalledTimes(2))

    await user.click(screen.getByRole("button", { name: "Browse Modrinth" }))
    expect(screen.getByRole("tab", { name: "Browse Modrinth" })).toHaveAttribute("aria-selected", "true")
  })

  /** An identified file with an update to `next`, as the inventory reports it. */
  function withUpdate(fileName: string, name: string, installed: string, next: string): ModFileDto {
    return {
      fileName, size: 1024, metadataFormat: "fabric.mod.json", status: "Parsed", license: null, message: null,
      mods: [{ id: name.toLowerCase(), name, version: installed, description: null, authors: [] }],
      modrinth: {
        status: "Identified", projectId: `${name}-project`, versionId: `${name}-${installed}`, versionNumber: installed, checkedAt: "2026-11-29T08:00:00Z",
        update: { versionId: `${name}-${next}`, versionNumber: next, versionName: null, publishedAt: null, seen: true },
      },
    }
  }
  const job = (id: string, state: "Running" | "Completed" | "Failed" = "Running", error?: string) =>
    ({ id, type: "InstallMod", state, progress: state === "Running" ? 10 : 100, serverId: "server-1", error })

  it("keeps Update all in place but disabled when nothing has an update", async () => {
    renderPage()
    await screen.findByText("Example Mod (+1)")
    const updateAll = screen.getByRole("button", { name: "Update all" })
    expect(updateAll).toHaveAttribute("aria-disabled", "true")
    expect(updateAll).toHaveAttribute("aria-description", "No updates available")
    await userEvent.setup().click(updateAll)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("lists every update with its versions and writes nothing on Cancel or Escape", async () => {
    const user = userEvent.setup()
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"), files[1], withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0")])
    renderPage()
    await screen.findByText("Sodium")
    const updateAll = screen.getByRole("button", { name: "Update all" })
    await waitFor(() => expect(updateAll).not.toHaveAttribute("aria-disabled"))
    expect(updateAll).toHaveAttribute("aria-description", "2 updates available")

    await user.click(updateAll)
    const dialog = await screen.findByRole("alertdialog", { name: "Update 2 mods?" })
    const items = within(within(dialog).getByRole("list", { name: "Updates to apply" })).getAllByRole("listitem")
    expect(items.map((item) => item.textContent)).toEqual(["Sodium0.5.11 →  to 0.6.13", "Lithium0.14.3 →  to 0.15.0"])
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())

    await user.click(updateAll)
    await screen.findByRole("alertdialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(mockedApi.applyExtensionUpdate).not.toHaveBeenCalled()
  })

  /** The batch endpoint's reply: a queued job per pair, or the error a failing file gets. */
  const admitted = (updates: { fileName: string; versionId: string }[], errors: Record<string, string> = {}, state: "Running" | "Completed" = "Running") => ({
    results: updates.map(({ fileName, versionId }) => errors[fileName]
      ? { fileName, versionId, job: null, error: { code: "UPDATE_CHANGED", message: errors[fileName] } }
      : { fileName, versionId, job: job(`job-${fileName}`, state), error: null }),
  })
  const pair = (fileName: string, name: string, installed: string, next: string) =>
    ({ fileName, versionId: `${name}-${next}`, installedVersionId: `${name}-${installed}` })

  async function openUpdateAll(name: string) {
    const updateAll = screen.getByRole("button", { name: "Update all" })
    await waitFor(() => expect(updateAll).not.toHaveAttribute("aria-disabled"))
    fireEvent.click(updateAll)
    return await screen.findByRole("alertdialog", { name })
  }

  it("filters, selects one update and submits the reviewed pair only",async()=>{
    const user=userEvent.setup()
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar","Sodium","1","2"),withUpdate("lithium.jar","Lithium","2","3")])
    mockedApi.applyExtensionUpdates.mockImplementation(async(_id,_kind,updates)=>admitted(updates,{},"Completed"))
    renderPage()
    await user.type(await screen.findByRole("searchbox",{name:"Search installed files"}),"lith")
    expect(screen.queryByText("Sodium")).not.toBeInTheDocument()
    await user.click(screen.getByRole("checkbox",{name:"Select lithium.jar for update"}))
    await user.click(screen.getByRole("button",{name:"Update selected (1)"}))
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button",{name:"Update selected"}))
    await waitFor(()=>expect(mockedApi.applyExtensionUpdates.mock.calls[0]?.[2]).toEqual([pair("lithium.jar","Lithium","2","3")]))
  })

  it("loads a partial batch after a reload and retries only confirmed failures",async()=>{
    const user=userEvent.setup()
    const pairs=[pair("a.jar","Alpha","1","2"),pair("b.jar","Bravo","1","2"),pair("c.jar","Charlie","1","2")]
    mockedApi.mods.mockResolvedValue([withUpdate("a.jar","Alpha","1","2"),withUpdate("b.jar","Bravo","1","2"),withUpdate("c.jar","Charlie","1","2")])
    mockedApi.extensionBatch.mockResolvedValue({batch:{batchId:"prior",createdAt:new Date().toISOString(),
      entries:pairs.map((pair,i)=>({...pair,jobId:String(i)})),jobs:[job("0","Completed"),job("1","Failed"),{...job("2","Failed"),state:"Interrupted"}],
    }})
    mockedApi.applyExtensionUpdates.mockImplementation(async(_id,_kind,updates)=>admitted(updates,{},"Completed"))
    renderPage()
    await user.click(await screen.findByRole("button",{name:"View batch report"}))
    expect(await screen.findByRole("link",{name:"View job 2"})).toHaveAttribute("href","/activity?job=2")
    await user.click(screen.getByRole("button",{name:"Done"}))
    await user.click(await screen.findByRole("button",{name:"Retry 1 failed"}))
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button",{name:"Retry failed"}))
    await waitFor(()=>expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledWith("server-1","mod",[pairs[1]],expect.any(String),"prior"))
  })

  it("applies exactly the displayed pairs in one request, even when a refresh finds more or the confirm is pressed twice", async () => {
    const success = vi.spyOn(toast, "success")
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"), withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0")])
    mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) => admitted(updates, {}, "Completed"))
    const { client } = renderPage()
    await screen.findByText("Sodium")
    const dialog = await openUpdateAll("Update 2 mods?")

    // While the confirmation is open, a refresh finds a newer Sodium and a new update; neither is applied.
    mockedApi.mods.mockResolvedValue([
      withUpdate("sodium.jar", "Sodium", "0.5.11", "0.7.0"),
      withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0"),
      withUpdate("iris.jar", "Iris", "1.7.0", "1.8.0"),
    ])
    await client.invalidateQueries({ queryKey: ["mods", "server-1"] })
    await screen.findByText("Iris")
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(2)

    const confirm = within(dialog).getByRole("button", { name: "Update all" })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => expect(success).toHaveBeenCalledWith("2 mods updated", { description: undefined }))
    expect(mockedApi.applyExtensionUpdates.mock.calls).toEqual([["server-1", "mod", [
      pair("sodium.jar", "Sodium", "0.5.11", "0.6.13"),
      pair("lithium.jar", "Lithium", "0.14.3", "0.15.0"),
    ],expect.any(String),undefined]])
    expect(mockedApi.applyExtensionUpdate).not.toHaveBeenCalled()
    success.mockRestore()
  })

  it("starts nothing else in the same tick as a confirmed Update all", async () => {
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"), withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0")])
    mockedApi.applyExtensionUpdates.mockReturnValue(new Promise(() => {}))
    renderPage()
    await screen.findByText("Sodium")
    const single = screen.getByRole("button", { name: "Update Sodium to 0.6.13" })
    const dialog = await openUpdateAll("Update 2 mods?")
    // Both events land before React renders the disabled state.
    fireEvent.click(within(dialog).getByRole("button", { name: "Update all" }))
    fireEvent.click(single)
    await waitFor(() => expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledTimes(1))
    expect(mockedApi.applyExtensionUpdate).not.toHaveBeenCalled()
  })

  it("keeps updates in flight disabled when the page is left and opened again", async () => {
    const client = createTestQueryClient()
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"), withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0")])
    let reply!: (value: ReturnType<typeof admitted>) => void
    mockedApi.applyExtensionUpdates.mockReturnValue(new Promise((resolve) => { reply = resolve }))
    const first = renderPage("Fabric", client)
    await screen.findByText("Sodium")
    fireEvent.click(within(await openUpdateAll("Update 2 mods?")).getByRole("button", { name: "Update all" }))
    await waitFor(() => expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledTimes(1))
    first.unmount()

    // A fresh mount of the same server's Mods page sees the request still in flight.
    renderPage("Fabric", client)
    await screen.findByText("Sodium")
    // It shows the batch in progress (its spinner joins the name) and cannot be pressed.
    const updateAll = screen.getByRole("button", { name: /Update all$/ })
    expect(updateAll).toBeDisabled()
    expect(within(updateAll).getByRole("status", { name: "Loading" })).toBeInTheDocument()
    expect(updateAll).toHaveAttribute("aria-description", "2 updates are being applied.")
    const single = screen.getByRole("button", { name: "Update Sodium to 0.6.13" })
    expect(single).toBeDisabled()
    fireEvent.click(single)
    fireEvent.click(updateAll)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(mockedApi.applyExtensionUpdate).not.toHaveBeenCalled()

    // The admitted batch finishes; the page is usable again.
    mockedApi.mods.mockResolvedValue([files[1]])
    reply(admitted([pair("sodium.jar", "Sodium", "0.5.11", "0.6.13"), pair("lithium.jar", "Lithium", "0.14.3", "0.15.0")], {}, "Completed"))
    await waitFor(() => expect(screen.queryByText("Sodium")).not.toBeInTheDocument())
    expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledTimes(1)
  })

  it("reports each failed update by name, keeps the list on the page and still applies the rest", async () => {
    const warning = vi.spyOn(toast, "warning")
    mockedApi.mods.mockResolvedValue([
      withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"),
      withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0"),
      withUpdate("iris.jar", "Iris", "1.7.0", "1.8.0"),
    ])
    mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) =>
      admitted(updates, { "sodium.jar": "The available update changed. Refresh the list and try again." }))
    mockedApi.job.mockImplementation(async (id) => id === "job-lithium.jar"
      ? job(id, "Failed", "A required dependency is installed at another version.")
      : job(id, "Completed"))
    renderPage("Fabric", undefined, "Running")
    await screen.findByText("Sodium")
    fireEvent.click(within(await openUpdateAll("Update 3 mods?")).getByRole("button", { name: "Update all" }))
    await waitFor(() => expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledTimes(1))
    // Rows show their update in progress, and single updates wait for the batch.
    const iris = within(screen.getAllByRole("row").find((row) => row.textContent?.includes("Iris"))!).getByRole("button", { name: "Update Iris to 1.8.0" })
    expect(iris).toBeDisabled()
    await waitFor(() => expect(warning).toHaveBeenCalled(), { timeout: 4_000 })
    // A short toast that still says to restart for the one that was updated.
    expect(warning).toHaveBeenCalledWith("1 of 3 mods updated", { description: "2 not updated; see the list on this page. Restart the server to load it." })
    const problems = screen.getByRole("list", { name: "mods not updated" })
    expect(problems).toHaveAttribute("tabindex", "0")
    expect(within(problems).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Sodium: The available update changed. Refresh the list and try again.",
      "Lithium: A required dependency is installed at another version.",
    ])
    expect(mockedApi.job).toHaveBeenCalledWith("job-iris.jar")
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => expect(screen.queryByRole("list", { name: "mods not updated" })).not.toBeInTheDocument())
    warning.mockRestore()
  })

  it("reports an unobservable batch separately from failed updates", async () => {
    const warning = vi.spyOn(toast, "warning")
    const tracker = vi.spyOn(updateJobs, "trackUpdateJobs").mockImplementationOnce(async (jobs) =>
      new Map(jobs.map(({ target }) => [target.fileName, { target, status: "unknown", message: updateJobs.unobservedMessage }])))
    try {
      mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13")])
      mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) => admitted(updates))
      renderPage()
      await screen.findByText("Sodium")
      fireEvent.click(within(await openUpdateAll("Update 1 mod?")).getByRole("button", { name: "Update all" }))
      await waitFor(() => expect(warning).toHaveBeenCalledWith("1 unconfirmed", { description: "Check Activity for unconfirmed updates." }))
      expect(screen.getByRole("list", { name: "Update results" })).toHaveTextContent("Sodium (outcome unknown)")
    } finally {
      tracker.mockRestore()
      warning.mockRestore()
    }
  })

  const libraryReplacement = (installed: string, incoming = "lib-2.jar") => ({
    installed: { fileName: installed, name: "Library", version: "1.0" },
    installedSha512: `sha-${installed}`,
    incoming: { fileName: incoming, name: "Library", version: "2.0" },
    reason: "dependency-version" as const,
    incomingSha512: `sha-${incoming}`,
  })
  const confirmedLibrary = (installed: string, incoming = "lib-2.jar") =>
    [{ fileName: installed, sha512: `sha-${installed}`, incomingSha512: `sha-${incoming}` }]
  const changedLibrary=(id:string)=>({...job(id,"Failed","Library changed."),errorCode:"PROJECT_ALREADY_INSTALLED",replacements:[libraryReplacement("lib.jar")]})

  it("asks before Update all replaces other files, lists each under its update, and sends the confirmation only with it", async () => {
    const success = vi.spyOn(toast, "success")
    mockedApi.mods.mockResolvedValue([
      withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"),
      withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0"),
    ])
    mockedApi.previewExtensionUpdate.mockImplementation(async (_id, _kind, update) =>
      ({ replacements: update.fileName === "lithium.jar" ? [libraryReplacement("lib.jar")] : [] }))
    mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) => admitted(updates, {}, "Completed"))
    renderPage()
    await screen.findByText("Sodium")
    fireEvent.click(within(await openUpdateAll("Update 2 mods?")).getByRole("button", { name: "Update all" }))

    let prompt = await screen.findByRole("alertdialog", { name: "Replace an installed file?" })
    const groups = within(prompt).getByRole("list", { name: "Updates with files to replace" })
    expect(groups.querySelectorAll("[data-replace-target]")).toHaveLength(1)
    expect(within(groups).getByRole("list", { name: "Files Lithium replaces" })).toHaveTextContent("InstalledLibrary 1.0lib.jar")
    expect(mockedApi.applyExtensionUpdates).not.toHaveBeenCalled()
    // Cancel queues nothing, not even the update that replaces nothing else.
    fireEvent.click(within(prompt).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(mockedApi.applyExtensionUpdates).not.toHaveBeenCalled()

    fireEvent.click(within(await openUpdateAll("Update 2 mods?")).getByRole("button", { name: "Update all" }))
    prompt = await screen.findByRole("alertdialog", { name: "Replace an installed file?" })
    fireEvent.click(within(prompt).getByRole("button", { name: "Replace and update all" }))
    await waitFor(() => expect(success).toHaveBeenCalledWith("2 mods updated", { description: undefined }))
    // One request, in the displayed order, the confirmation carried only by Lithium.
    expect(mockedApi.applyExtensionUpdates.mock.calls).toEqual([["server-1", "mod", [
      { ...pair("sodium.jar", "Sodium", "0.5.11", "0.6.13"), replace: undefined },
      { ...pair("lithium.jar", "Lithium", "0.14.3", "0.15.0"), replace: confirmedLibrary("lib.jar") },
    ],expect.any(String),undefined]])
    success.mockRestore()
  })

  it("can update only the files that replace nothing else", async () => {
    mockedApi.mods.mockResolvedValue([
      withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"),
      withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0"),
    ])
    mockedApi.previewExtensionUpdate.mockImplementation(async (_id, _kind, update) =>
      ({ replacements: update.fileName === "lithium.jar" ? [libraryReplacement("lib.jar")] : [] }))
    mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) => admitted(updates, {}, "Completed"))
    renderPage()
    await screen.findByText("Sodium")
    fireEvent.click(within(await openUpdateAll("Update 2 mods?")).getByRole("button", { name: "Update all" }))
    const prompt = await screen.findByRole("alertdialog", { name: "Replace an installed file?" })
    fireEvent.click(within(prompt).getByRole("button", { name: "Update 1 without conflicts" }))
    await waitFor(() => expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledTimes(1))
    expect(mockedApi.applyExtensionUpdates.mock.calls[0][2]).toEqual([{ ...pair("sodium.jar", "Sodium", "0.5.11", "0.6.13"), replace: undefined }])
  })

  it("offers again only the updates whose jobs found a replacement while they ran, and merges the retry into the report", async () => {
    const success = vi.spyOn(toast, "success")
    mockedApi.mods.mockResolvedValue([
      withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13"),
      withUpdate("lithium.jar", "Lithium", "0.14.3", "0.15.0"),
    ])
    // Nothing conflicts up front; Lithium's job then finds a library an earlier job left behind.
    let lithiumRuns = 0
    mockedApi.previewExtensionUpdate.mockImplementation(async (_id, _kind, update) =>
      ({ replacements: update.fileName === "lithium.jar" && lithiumRuns > 0 ? [libraryReplacement("lib.jar")] : [] }))
    mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) => admitted(updates))
    mockedApi.job.mockImplementation(async (id) => {
      if (id === "job-lithium.jar" && lithiumRuns++ === 0) return changedLibrary(id)
      return job(id, "Completed")
    })
    renderPage()
    await screen.findByText("Sodium")
    fireEvent.click(within(await openUpdateAll("Update 2 mods?")).getByRole("button", { name: "Update all" }))
    const prompt = await screen.findByRole("alertdialog", { name: "Replace an installed file?" }, { timeout: 4_000 })
    expect(prompt).toHaveTextContent("Replacing retries just this update.")
    expect(prompt.querySelectorAll("[data-replace-target]")).toHaveLength(1)
    expect(within(prompt).queryByRole("button", { name: /without conflicts/ })).not.toBeInTheDocument()
    fireEvent.click(within(prompt).getByRole("button", { name: "Replace and retry" }))
    await waitFor(() => expect(success).toHaveBeenCalledWith("2 mods updated", { description: undefined }), { timeout: 4_000 })
    expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledTimes(2)
    expect(mockedApi.applyExtensionUpdates.mock.calls[1][2]).toEqual([
      { ...pair("lithium.jar", "Lithium", "0.14.3", "0.15.0"), replace: confirmedLibrary("lib.jar") },
    ])
    expect(screen.queryByRole("list", { name: "mods not updated" })).not.toBeInTheDocument()
    success.mockRestore()
  })

  it("asks again when a single update's job finds a replacement nobody confirmed", async () => {
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13")])
    let runs = 0
    mockedApi.previewExtensionUpdate.mockImplementation(async () => ({ replacements: runs > 0 ? [libraryReplacement("lib.jar")] : [] }))
    mockedApi.applyExtensionUpdate.mockResolvedValue(job("update-job"))
    mockedApi.job.mockImplementation(async (id) => runs++ === 0 ? changedLibrary(id) : job(id, "Completed"))
    renderPage()
    await screen.findByText("Sodium")
    fireEvent.click(screen.getByRole("button", { name: "Update Sodium to 0.6.13" }))
    const prompt = await screen.findByRole("alertdialog", { name: "Replace the installed mod?" }, { timeout: 4_000 })
    expect(prompt).toHaveTextContent("While it ran")
    fireEvent.click(within(prompt).getByRole("button", { name: "Replace" }))
    await waitFor(() => expect(mockedApi.applyExtensionUpdate).toHaveBeenCalledTimes(2))
    expect(mockedApi.applyExtensionUpdate).toHaveBeenLastCalledWith("server-1", "mod", {
      ...pair("sodium.jar", "Sodium", "0.5.11", "0.6.13"), replace: confirmedLibrary("lib.jar"),
    })
  })

  it("does not claim a failure when the reply to Update all is lost", async () => {
    const error = vi.spyOn(toast, "error")
    mockedApi.mods.mockResolvedValue([withUpdate("sodium.jar", "Sodium", "0.5.11", "0.6.13")])
    mockedApi.applyExtensionUpdates.mockRejectedValue(new TypeError("Failed to fetch"))
    renderPage()
    await screen.findByText("Sodium")
    fireEvent.click(within(await openUpdateAll("Update 1 mod?")).getByRole("button", { name: "Update all" }))
    await waitFor(() => expect(error).toHaveBeenCalledWith("The panel did not confirm which updates were queued. Check Activity before trying again."))
    error.mockRestore()
  })

  it("keeps the title and actions of a long confirmation in view with a scrollable list", async () => {
    mockedApi.mods.mockResolvedValue(Array.from({ length: 30 }, (_, index) => withUpdate(`mod-${index}.jar`, `Mod ${index}`, "1.0.0", "1.1.0")))
    renderPage()
    await screen.findByText("Mod 0")
    const dialog = await openUpdateAll("Update 30 mods?")
    const list = within(dialog).getByRole("list", { name: "Updates to apply" })
    expect(within(list).getAllByRole("listitem")).toHaveLength(30)
    // The list, not the dialog, scrolls, and a keyboard can focus it to scroll.
    expect(list).toHaveAttribute("tabindex", "0")
    expect(list).toHaveClass("min-h-0", "overflow-y-auto")
    expect(within(dialog).getByRole("button", { name: "Update all" })).toBeVisible()
  })

  it("updates every plugin on the Plugins route and reports when none succeeded", async () => {
    const error = vi.spyOn(toast, "error")
    mockedApi.plugins.mockResolvedValue([withUpdate("luckperms.jar", "LuckPerms", "5.4.0", "5.5.0")])
    mockedApi.extensionUpdates.mockResolvedValue({ folder: "plugins", available: 1, unseen: 0, pending: 0, checkedAt: "2026-11-29T08:00:00Z" })
    mockedApi.applyExtensionUpdates.mockImplementation(async (_id, _kind, updates) =>
      admitted(updates, { "luckperms.jar": "Plugins cannot be changed while the server is changing state." }))
    renderPluginsPage()
    await screen.findByText("LuckPerms")
    const dialog = await openUpdateAll("Update 1 plugin?")
    expect(within(dialog).getByRole("listitem")).toHaveTextContent("LuckPerms5.4.0")
    fireEvent.click(within(dialog).getByRole("button", { name: "Update all" }))
    await waitFor(() => expect(error).toHaveBeenCalledWith("No plugins were updated", { description: "1 not updated; see the list on this page." }))
    expect(mockedApi.applyExtensionUpdates).toHaveBeenCalledWith("server-1", "plugin", [pair("luckperms.jar", "LuckPerms", "5.4.0", "5.5.0")],expect.any(String),undefined)
    expect(screen.getByRole("list", { name: "plugins not updated" })).toHaveTextContent("LuckPerms: Plugins cannot be changed while the server is changing state.")
    error.mockRestore()
  })
})
