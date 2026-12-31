import { fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, useLocation } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CreateServerPage } from "@/pages/create-server-page"
import { api } from "@/lib/api"
import { recommendedJavaMajor } from "@/lib/java-version"
import { makeCatalog, renderWithQuery } from "@/test-helpers"

vi.mock("@/lib/api", () => ({
  api: {
    servers: vi.fn().mockResolvedValue([]), checkImport: vi.fn().mockResolvedValue({expiresAt:"checked"}),
    gateVersions: vi.fn(),
    catalog: vi.fn(),
    java: vi.fn(),
    systemInfo: vi.fn(),
    createServer: vi.fn(),
    createModpackServer: vi.fn(),
    createGateServer: vi.fn(),
    uploadCustomJar: vi.fn(),
    modrinthSearch: vi.fn(),
    modrinthVersions: vi.fn(),
    prepareModrinthPack: vi.fn(),
    uploadModpack: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

function CurrentLocation() {
  return <output data-testid="current-location">{useLocation().pathname}</output>
}

const renderPage = () => renderWithQuery(<MemoryRouter><CreateServerPage /><CurrentLocation /></MemoryRouter>)

describe("CreateServerPage", () => {
  beforeEach(() => {
    mockedApi.gateVersions.mockResolvedValue(["0.73.0", "0.72.6", "0.71.1"])
    mockedApi.catalog.mockResolvedValue(makeCatalog({
      paper: ["1.21.8"],
      fabricLoaders: [{ version: "0.16.14", stable: true }],
      fabricInstallers: [{ version: "1.0.3", stable: true }],
      forgeBuilds: { "1.21.8": [{ version: "58.1.0", channel: "Recommended", experimental: false }] },
      neoForgeBuilds: { "1.21.8": [{ version: "21.8.52", channel: "Stable", experimental: false }] },
      velocity: ["3.5.1", "3.4.0"],
      velocityBuilds: { "3.5.1": [{ id: "615", channel: "STABLE", experimental: false }], "3.4.0": [{ id: "520", channel: "RECOMMENDED", experimental: false }] },
      velocityJava: { "3.5.1": 21, "3.4.0": 17 },
    }))
    mockedApi.java.mockResolvedValue([{ id: "java-21", path: "/usr/bin/java", version: "21.0.7", major: 21, vendor: "OpenJDK", architecture: "x64", isCustom: false }])
    mockedApi.systemInfo.mockResolvedValue({ version: "1.0.0", dataDirectory: "/var/lib/mcpanel", instancesDirectory: "/var/lib/mcpanel/instances", memoryAllocationLimitBytes: 8 * 1024 ** 3 })
    mockedApi.createServer.mockResolvedValue({ id: "job-12345678", type: "Install", state: "Queued", progress: 0, serverId: "server-1" })
    mockedApi.createModpackServer.mockResolvedValue({ id: "job-pack", type: "InstallModpack", state: "Queued", progress: 0, serverId: "pack-server" })
    mockedApi.createGateServer.mockResolvedValue({ id: "job-gate", type: "GateInstall", state: "Queued", progress: 0, serverId: "gate-server" })
    mockedApi.uploadCustomJar.mockResolvedValue({ token: "jar-token", expiresAt: new Date(Date.now() + 60_000).toISOString(), fileName: "server.jar", size: 123 })
    mockedApi.modrinthSearch.mockResolvedValue({ projects: [], offset: 0, limit: 5, total: 0 })
    mockedApi.modrinthVersions.mockResolvedValue([])
    mockedApi.uploadModpack.mockResolvedValue({
      token: "pack-token", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      name: "Uploaded Pack", version: "1.0", kind: "Fabric", minecraftVersion: "1.21.8",
      loaderVersion: "0.16.14", source: "Upload",
      optionalFiles: [{ path: "mods/optional.jar", size: 123 }],
    })
  })

  it("creates Calcite with an explicit stable build, a process limit and the Minecraft EULA without Java", async () => {
    mockedApi.java.mockResolvedValue([])
    mockedApi.catalog.mockResolvedValue(makeCatalog({
      calcite: ["26.4.1"],
      calciteBuilds: { "26.4.1": [{ id: "v1.0.2", channel: "Stable", experimental: false }] },
    }))
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: "Calcite" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByRole("combobox", { name: "Calcite build" })).toHaveTextContent("v1.0.2")
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByText("Process memory limit: 4.0 GiB")).toBeInTheDocument()
    expect(screen.queryByText("Java runtime")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(screen.getByText("Native Linux executable")).toBeVisible()
    await user.click(screen.getByRole("checkbox", { name: /I accept the Minecraft EULA/i }))
    await user.click(screen.getByRole("button", { name: "Create server" }))
    await waitFor(() => expect(mockedApi.createServer).toHaveBeenCalledWith(expect.objectContaining({
      kind: "Calcite", version: "26.4.1", build: "v1.0.2", javaRuntimeId: "", memoryMb: 4096, eulaAccepted: true,
    })))
  })

  it("creates Gate through the normal server flow without Minecraft-only fields", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: "Proxy" }))
    await user.click(screen.getByRole("button", { name: "Minekube Gate" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByText("Create Gate Proxy")).toBeInTheDocument()
    expect(screen.queryByText("Minecraft version")).not.toBeInTheDocument()
    expect(screen.queryByText("Minecraft EULA")).not.toBeInTheDocument()
    const gateVersion = await screen.findByRole("combobox", { name: "Gate version" })
    await waitFor(() => expect(gateVersion).toHaveTextContent("0.73.0"))
    await user.click(gateVersion)
    await user.click(await screen.findByRole("option", { name: "0.72.6" }))
    await user.clear(screen.getByLabelText("Real local listener port"))
    await user.type(screen.getByLabelText("Real local listener port"), "25570")
    await user.click(screen.getByRole("button", { name: "Create Gate server" }))
    await waitFor(() => expect(mockedApi.createGateServer).toHaveBeenCalledWith(expect.objectContaining({
      name: "Gate Proxy", port: 25570, startOnBoot: false, clientRequestId: expect.any(String), version: "0.72.6",
    })))
    await waitFor(() => expect(screen.getByTestId("current-location")).toHaveTextContent("/servers/gate-server/creating/job-gate"))
  })

  it("creates Velocity as the default proxy without a Minecraft EULA", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: "Proxy" }))
    expect(screen.getByRole("button", { name: "Velocity" })).toHaveAttribute("aria-pressed", "true")
    await user.click(screen.getByRole("button", { name: /continue/i }))

    expect(await screen.findByText("Create Velocity proxy")).toBeInTheDocument()
    const version = await screen.findByRole("combobox", { name: "Velocity version" })
    await waitFor(() => expect(version).toHaveTextContent("3.5.1"))
    expect(screen.getByRole("combobox", { name: "Velocity build" })).toHaveTextContent("615 · STABLE")
    expect(mockedApi.gateVersions).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    // Fill reports Java 21 for 3.5.1, which the Java 21 runtime satisfies.
    expect(await screen.findByRole("combobox", { name: "Java runtime" })).toHaveTextContent("Java 21")
    expect(screen.getByText("Java heap size: 0.5 GiB")).toBeInTheDocument()
    expect(screen.getByText(/0\.5 GiB is the starting heap for a small proxy/)).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /Velocity heap guidance/ })).toHaveAttribute("href", "https://docs.papermc.io/velocity/tuning/#allocate-enough-heap")
    const advance = screen.getByRole("button", { name: /continue/i })
    await user.click(advance)
    expect(advance).not.toBeInTheDocument()
    expect(mockedApi.createServer).not.toHaveBeenCalled()
    expect(screen.queryByRole("checkbox", { name: /Minecraft EULA/i })).not.toBeInTheDocument()
    expect(screen.getByLabelText("Listener port")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Create proxy" }))

    await waitFor(() => expect(mockedApi.createServer).toHaveBeenCalledWith(expect.objectContaining({
      kind: "Velocity", version: "3.5.1", build: "615", javaRuntimeId: "java-21", memoryMb: 512, eulaAccepted: false,
    })))
  })

  it("lets a Velocity proxy raise its heap above the small-proxy default", async () => {
    mockedApi.systemInfo.mockResolvedValue({ version: "1.0.0", dataDirectory: "/var/lib/mcpanel", instancesDirectory: "/var/lib/mcpanel/instances", memoryAllocationLimitBytes: 1024 ** 3 })
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: "Proxy" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Velocity version" })).toHaveTextContent("3.5.1"))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await screen.findByRole("combobox", { name: "Java runtime" })

    await waitFor(() => expect(document.querySelector('[data-slot="slider"] input[type="range"]')).toHaveAttribute("max", "1024"))
    const slider = document.querySelector('[data-slot="slider"] input[type="range"]') as HTMLInputElement
    expect(slider).toHaveValue("512")
    expect(screen.getByText("Java heap size: 0.5 GiB")).toBeInTheDocument()

    fireEvent.change(slider, { target: { value: "1024" } })
    await waitFor(() => expect(slider).toHaveValue("1024"))
    expect(screen.getByText("Java heap size: 1.0 GiB")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await user.click(screen.getByRole("button", { name: "Create proxy" }))
    await waitFor(() => expect(mockedApi.createServer).toHaveBeenCalledWith(expect.objectContaining({ kind: "Velocity", memoryMb: 1024 })))
  })

  it("drops a previously chosen modpack source when switching to Gate", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: "Modrinth modpack" }))
    await user.click(screen.getByRole("button", { name: "Proxy" }))
    await user.click(screen.getByRole("button", { name: "Minekube Gate" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))

    expect(await screen.findByText("Create Gate Proxy")).toBeInTheDocument()
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument()
    expect(screen.queryByText(/\.mrpack/)).not.toBeInTheDocument()
    expect(mockedApi.modrinthSearch).not.toHaveBeenCalled()
    const gateVersion = await screen.findByRole("combobox", { name: "Gate version" })
    await waitFor(() => expect(gateVersion).toHaveTextContent("0.73.0"))
    await user.click(gateVersion)
    await user.click(await screen.findByRole("option", { name: "0.72.6" }))
    await user.click(screen.getByRole("button", { name: "Create Gate server" }))
    await waitFor(() => expect(mockedApi.createGateServer).toHaveBeenCalledWith(expect.objectContaining({ version: "0.72.6" })))
    expect(mockedApi.createModpackServer).not.toHaveBeenCalled()
  })

  it("creates a regular Custom JAR server from a single-use upload", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Custom JAR" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await user.type(screen.getByLabelText("Minecraft version"), "1.21.8")
    await user.upload(screen.getByLabelText("Executable server JAR"), new File(["jar"], "server.jar", { type: "application/java-archive" }))
    expect(await screen.findByText("Ready to install as Custom JAR.")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await screen.findByRole("combobox", { name: "Java runtime" })
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await user.click(screen.getByRole("checkbox", { name: /I accept the Minecraft EULA/i }))
    await user.click(screen.getByRole("button", { name: "Create server" }))

    await waitFor(() => expect(mockedApi.createServer).toHaveBeenCalledWith(expect.objectContaining({
      kind: "CustomJar", version: "1.21.8", customJarImportToken: "jar-token", javaRuntimeId: "java-21",
    })))
  })

  it("uses a simple host-bounded Java heap size slider", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await screen.findByText("Minecraft version")
    expect(screen.getByRole("combobox", { name: "Minecraft version" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByRole("combobox", { name: "Java runtime" })).toBeInTheDocument()
    await waitFor(() => expect(document.querySelector('[data-slot="slider"] input[type="range"]')).toBeInTheDocument())
    const slider = document.querySelector('[data-slot="slider"] input[type="range"]') as HTMLInputElement
    expect(slider).toHaveAttribute("aria-label", "Java heap size")
    expect(slider).toHaveAttribute("min", "512")
    expect(slider).toHaveAttribute("max", "8192")
    expect(slider).toHaveValue("4096")
    expect(screen.getByText("Java heap size: 4.0 GiB")).toBeInTheDocument()
    expect(screen.queryByText(/both Xms and Xmx/i)).not.toBeInTheDocument()
    expect(screen.getByText(/Maximum selectable heap size: 8.0 GiB/)).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: /Velocity heap guidance/ })).not.toBeInTheDocument()
    expect(screen.getByText(/Compatible runtime found/)).toBeInTheDocument()

    fireEvent.change(slider, { target: { value: "512" } })
    await waitFor(() => expect(slider).toHaveValue("512"))
    expect(screen.getByText("Java heap size: 0.5 GiB")).toBeInTheDocument()
    expect(slider).toHaveAttribute("aria-valuetext", "0.5 GiB")
    expect(screen.queryByText(/NaN GiB/)).not.toBeInTheDocument()
  })

  it("blocks creation when the host ceiling is below the minimum heap", async () => {
    mockedApi.systemInfo.mockResolvedValue({ version: "1.0.0", dataDirectory: "/var/lib/mcpanel", instancesDirectory: "/var/lib/mcpanel/instances", memoryAllocationLimitBytes: 256 * 1024 ** 2 })
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: /continue/i }))
    await screen.findByText("Minecraft version")
    await user.click(screen.getByRole("button", { name: /continue/i }))

    expect(document.querySelector('[data-slot="slider"]')).not.toBeInTheDocument()
    expect(screen.getByText("Not enough allocatable host RAM")).toBeInTheDocument()
    expect(screen.getByText(/host has 0.3 GiB/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled()
    expect(mockedApi.createServer).not.toHaveBeenCalled()
  })

  it("creates Forge with one loader version and no Fabric installer", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Forge" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByRole("combobox", { name: "Forge version" })).toHaveTextContent("58.1.0")
    expect(screen.queryByRole("combobox", { name: "Fabric installer" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await user.click(screen.getByRole("checkbox", { name: /I accept the Minecraft EULA/i }))
    await user.click(screen.getByRole("button", { name: "Create server" }))

    await waitFor(() => expect(mockedApi.createServer).toHaveBeenCalled())
    expect(mockedApi.createServer).toHaveBeenCalledWith(expect.objectContaining({
      kind: "Forge", version: "1.21.8", loaderVersion: "58.1.0",
    }))
    expect(mockedApi.createServer.mock.calls.at(-1)?.[0]).not.toHaveProperty("installerVersion")
    await waitFor(() => expect(screen.getByTestId("current-location")).toHaveTextContent("/servers/server-1/creating/job-12345678"))
  })

  it("offers a single NeoForge loader selector", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "NeoForge" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByRole("combobox", { name: "NeoForge version" })).toHaveTextContent("21.8.52")
    expect(screen.queryByRole("combobox", { name: /Fabric installer/i })).not.toBeInTheDocument()
  })

  it("creates a server from an uploaded mrpack with optional files selected", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Modrinth modpack" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    const upload = await screen.findByLabelText("Upload .mrpack")
    await user.upload(upload, new File(["pack"], "example.mrpack", { type: "application/x-modrinth-modpack+zip" }))
    expect(await screen.findByText("Uploaded Pack 1.0")).toBeVisible()
    expect(screen.getByRole("checkbox", { name: "Install mods/optional.jar" })).toBeChecked()

    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByRole("combobox", { name: "Java runtime" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /continue/i }))
    await user.click(screen.getByRole("checkbox", { name: /I accept the Minecraft EULA/i }))
    await user.click(screen.getByRole("button", { name: "Create server" }))

    await waitFor(() => expect(mockedApi.createModpackServer).toHaveBeenCalledWith(expect.objectContaining({
      importToken: "pack-token",
      selectedOptionalFiles: ["mods/optional.jar"],
    })))
    await waitFor(() => expect(screen.getByTestId("current-location")).toHaveTextContent("/servers/pack-server/creating/job-pack"))
  })

  it("requests five Modrinth packs per page and opens version selection in a dialog", async () => {
    mockedApi.modrinthSearch.mockResolvedValue({
      projects: [{
        id: "pack-1", slug: "pack", title: "Icon Pack", description: "Pack description",
        projectType: "modpack", author: "Author", iconUrl: "https://cdn.modrinth.com/data/pack-1/icon.png",
        downloads: 100, versions: ["1.21.8"], categories: ["fabric"], followers: 2,
      }],
      offset: 0, limit: 5, total: 1,
    })
    mockedApi.modrinthVersions.mockResolvedValue([{
      id: "pack-version-1", projectId: "pack-1", name: "Pack release", versionNumber: "1.0",
      versionType: "release", publishedAt: new Date().toISOString(), gameVersions: ["1.21.8"],
      loaders: ["fabric"], fileName: "icon-pack.mrpack", fileSize: 1024, dependencies: [],
    }])
    mockedApi.prepareModrinthPack.mockResolvedValue({
      token: "remote-pack-token", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      name: "Icon Pack", version: "1.0", kind: "Fabric", minecraftVersion: "1.21.8",
      loaderVersion: "0.16.14", source: "Modrinth", projectId: "pack-1",
      modrinthVersionId: "pack-version-1", optionalFiles: [],
    })
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Modrinth modpack" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))

    expect(await screen.findByText("Icon Pack")).toBeVisible()
    expect(mockedApi.modrinthSearch).toHaveBeenCalledWith("modpack", "", 0, { limit: 5 }, expect.any(AbortSignal))

    await user.click(screen.getByRole("button", { name: "Choose Icon Pack" }))
    const dialog = await screen.findByRole("dialog", { name: "Icon Pack" })
    expect(dialog).toHaveTextContent("Pack description")
    expect(screen.getByRole("combobox", { name: "Modpack version" })).toHaveTextContent("1.0")
    await user.click(screen.getByRole("button", { name: "Use this modpack" }))
    await waitFor(() => expect(mockedApi.prepareModrinthPack).toHaveBeenCalledWith("pack-version-1"))
  })

  it("keeps the current modpack page mounted while the next page loads", async () => {
    mockedApi.modrinthSearch.mockImplementation((_type, _query, offset) => {
      if (offset === 0) {
        return Promise.resolve({
          projects: [{
            id: "pack-1", slug: "pack", title: "First Pack", description: "Pack description",
            projectType: "modpack", author: "Author", downloads: 100, versions: ["1.21.8"],
            categories: ["fabric"], followers: 2,
          }],
          offset: 0, limit: 5, total: 10,
        })
      }
      return new Promise(() => undefined)
    })
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Modrinth modpack" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))
    expect(await screen.findByText("First Pack")).toBeVisible()
    const next = screen.getByRole("button", { name: "Next" })

    await user.click(next)

    expect(screen.getByRole("button", { name: "Next" })).toBe(next)
    expect(next).toHaveAttribute("aria-disabled", "true")
    expect(next).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(mockedApi.modrinthSearch).toHaveBeenCalledTimes(2)
    expect(screen.getByText("First Pack")).toBeVisible()
  })

  it("reserves five standardized modpack cards while the catalog loads", async () => {
    mockedApi.modrinthSearch.mockReturnValue(new Promise(() => undefined))
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: "Modrinth modpack" }))
    await user.click(screen.getByRole("button", { name: /continue/i }))

    await waitFor(() => expect(document.querySelectorAll('[data-modrinth-card-skeleton="list"]')).toHaveLength(5))
  })
})

describe("recommendedJavaMajor", () => {
  it.each([
    ["1.16.5", 8],
    ["1.17.1", 16],
    ["1.20.4", 17],
    ["1.20.5", 21],
    ["1.21.8", 21],
    ["26.2", 25],
    ["26.3", 25],
    ["26.3-rc-1", 25],
  ])("maps Minecraft %s to Java %s", (version, expected) => {
    expect(recommendedJavaMajor(version)).toBe(expected)
  })

  it.each([
    ["1.16.5", 16],
    ["1.17.1", 17],
    ["1.20.1", 21],
    ["26.3", 25],
  ])("applies Paper's Java matrix for %s", (version, expected) => {
    expect(recommendedJavaMajor(version, "Paper")).toBe(expected)
  })
})
