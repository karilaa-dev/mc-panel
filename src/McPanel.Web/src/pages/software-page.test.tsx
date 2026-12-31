import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { RuntimeSettingsPage } from "@/pages/server-settings-pages"
import { api } from "@/lib/api"
import { makeCatalog, makeServer, renderRoute } from "@/test-helpers"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    software: vi.fn(),
    catalog: vi.fn(),
    java: vi.fn(),
    runtime: vi.fn(),
    saveRuntime: vi.fn(),
    systemInfo: vi.fn(),
    job: vi.fn(),
    jobByRequest:vi.fn(),
    changeSoftware: vi.fn(),
    uploadCustomJar: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

const renderPage = () => renderRoute("/servers/server-1/runtime", "servers/:serverId/runtime", <RuntimeSettingsPage />)

describe("Runtime server core settings", () => {
  beforeEach(() => {
    mockedApi.server.mockResolvedValue(makeServer({ name: "Survival", memoryMb: 4096 }))
    mockedApi.software.mockResolvedValue({
      revision:"installed-r1",kind: "Paper", version: "1.21.8", build: "100", loaderVersion: null, installerVersion: null,
      launchMode: "Jar", launchTarget: "server.jar", javaRuntimeId: "java-21", requiredJavaMajor: 21,
      isExperimental: false, jarCandidates: [{ path: "server.jar", size: 123 }],
    })
    mockedApi.catalog.mockResolvedValue(makeCatalog({
      paper: ["1.21.8"],
      paperBuilds: { "1.21.8": [{ id: "100", channel: "STABLE", experimental: false }] },
      fabricLoaders: [{ version: "0.16.14", stable: true }], fabricInstallers: [{ version: "1.0.3", stable: true }],
      forgeBuilds: { "1.21.8": [{ version: "58.1.0", channel: "Recommended", experimental: false }] },
      neoForgeBuilds: { "1.21.8": [{ version: "21.8.52", channel: "Stable", experimental: false }] },
    }))
    mockedApi.java.mockResolvedValue([{ id: "java-21", path: "/usr/bin/java", version: "21.0.7", major: 21, vendor: "OpenJDK", architecture: "x64", isCustom: false }])
    mockedApi.runtime.mockResolvedValue({
      initialMemoryMb: 4096, maximumMemoryMb: 4096, totalMemoryMb: 5120, javaRuntimeId: "java-21",
      jvmArguments: "", useAikarFlags: false, startOnBoot: false, crashRecovery: true,
    })
    mockedApi.saveRuntime.mockImplementation(async (_id, value) => value)
    mockedApi.systemInfo.mockResolvedValue({
      version: "1.0.0", dataDirectory: "/var/lib/mcpanel", instancesDirectory: "/var/lib/mcpanel/instances",
      memoryAllocationLimitBytes: 8 * 1024 ** 3,
    })
    mockedApi.changeSoftware.mockResolvedValue({ id: "change-job", type: "ChangeSoftware", state: "Queued", progress: 0, serverId: "server-1" })
    mockedApi.job.mockResolvedValue({ id: "change-job", type: "ChangeSoftware", state: "Completed", progress: 100, serverId: "server-1" })
  })

  it("offers native runtime settings and Calcite builds when Java discovery fails", async () => {
    mockedApi.server.mockResolvedValue(makeServer({ kind: "Calcite", version: "26.4.1", javaRuntimeId: "" }))
    mockedApi.java.mockRejectedValue(new Error("Java discovery failed"))
    mockedApi.runtime.mockResolvedValue({
      initialMemoryMb: 4096, maximumMemoryMb: 4096, totalMemoryMb: 4096, javaRuntimeId: "",
      jvmArguments: "", useAikarFlags: false, startOnBoot: false, crashRecovery: true,
      launchArguments: ["--nogui", "--port", "25565"],
    })
    mockedApi.software.mockResolvedValue({
      revision: "native", kind: "Calcite", version: "26.4.1", build: "v1.0.1", loaderVersion: null, installerVersion: null,
      launchMode: "Native", launchTarget: "calcite-bin/calcite", javaRuntimeId: "", requiredJavaMajor: 0,
      isExperimental: false, jarCandidates: [],
    })
    mockedApi.catalog.mockResolvedValue(makeCatalog({
      calcite: ["26.4.1"],
      calciteBuilds: { "26.4.1": [{ id: "v1.0.2", channel: "Stable", experimental: false }] },
    }))
    const user = userEvent.setup()
    renderPage()
    expect(await screen.findByText("Process memory limit: 4.0 GiB")).toBeVisible()
    expect(screen.queryByText("Java runtime")).not.toBeInTheDocument()
    expect(screen.queryByText("Additional JVM arguments")).not.toBeInTheDocument()
    expect(screen.queryByText("Use Aikar flags")).not.toBeInTheDocument()
    expect(screen.getByText("--nogui --port 25565")).toBeInTheDocument()
    const review = await screen.findByRole("button", { name: "Review server core change" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    await user.click(await screen.findByRole("button", { name: "Change server core" }))
    await waitFor(() => expect(mockedApi.changeSoftware).toHaveBeenCalledWith("server-1", expect.objectContaining({
      kind: "Calcite", version: "26.4.1", javaRuntimeId: "", build: "v1.0.2", createBackup: true,
    })))
  })

  it("defaults to a backup and confirms the exact official change", async () => {
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText("Current server core")).toBeInTheDocument()
    expect(screen.getByRole("checkbox", { name: /Create a backup/ })).toBeChecked()
    const review = screen.getByRole("button", { name: "Review server core change" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    expect(await screen.findByRole("heading", { name: "Change to Paper?" })).toBeVisible()
    expect(screen.getByText(/Backup required before activation/)).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Change server core" }))

    await waitFor(() => expect(mockedApi.changeSoftware).toHaveBeenCalledWith("server-1", expect.objectContaining({
      kind: "Paper", version: "1.21.8", javaRuntimeId: "java-21", build: "100", createBackup: true,revision:"installed-r1",
    })))
  })

  it("disables server core changes while the server is running", async () => {
    mockedApi.server.mockResolvedValue({ ...(await mockedApi.server("server-1")), state: "Running" })
    renderPage()

    expect(await screen.findByText("Stop the server first")).toBeVisible()
    expect(screen.getByRole("button", { name: "Review server core change" })).toBeDisabled()
  })

  it("requires a fresh review if the launcher changes during confirmation",async()=>{
    const user=userEvent.setup()
    const {client}=renderPage()
    const review=await screen.findByRole("button",{name:"Review server core change"})
    await waitFor(()=>expect(review).toBeEnabled())
    await user.click(review)
    const submit=await screen.findByRole("button",{name:"Change server core"})
    const server=await mockedApi.software("server-1")
    act(()=>{client.setQueryData(["software","server-1"],{...server,revision:"installed-r2",launchTarget:"changed.jar"})})
    expect(await screen.findByText(/installed software or catalog selection changed/)).toBeVisible()
    expect(submit).toBeDisabled()
    expect(mockedApi.changeSoftware).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button",{name:"Cancel"}))
    await user.click(review)
    await user.click(await screen.findByRole("button",{name:"Change server core"}))
    await waitFor(()=>expect(mockedApi.changeSoftware).toHaveBeenCalledWith("server-1",expect.objectContaining({revision:"installed-r2"})))
  })

  it("checks the original job before retrying an unconfirmed software change",async()=>{
    const user=userEvent.setup()
    mockedApi.changeSoftware.mockRejectedValueOnce(Object.assign(new Error("Lost reply"),{code:"OUTCOME_UNKNOWN"}))
    mockedApi.jobByRequest.mockResolvedValueOnce({id:"change-job",type:"ChangeSoftware",state:"Completed",progress:100,serverId:"server-1"})
    renderPage()
    const review=await screen.findByRole("button",{name:"Review server core change"})
    await waitFor(()=>expect(review).toBeEnabled())
    await user.click(review)
    await user.click(await screen.findByRole("button",{name:"Change server core"}))
    expect(await screen.findByText(/Server core change completed/)).toBeVisible()
    expect(mockedApi.jobByRequest).toHaveBeenCalledWith(mockedApi.changeSoftware.mock.calls[0][1].clientRequestId)
    expect(mockedApi.changeSoftware).toHaveBeenCalledTimes(1)
  })

  it("reuses the client request ID when a server core change is retried", async () => {
    const user = userEvent.setup()
    mockedApi.changeSoftware
      .mockRejectedValueOnce(new Error("The response was lost."))
      .mockResolvedValueOnce({ id: "change-job", type: "ChangeSoftware", state: "Queued", progress: 0, serverId: "server-1" })
    renderPage()

    const review = await screen.findByRole("button", { name: "Review server core change" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const submit = await screen.findByRole("button", { name: "Change server core" })
    await user.click(submit)
    await waitFor(() => expect(mockedApi.changeSoftware).toHaveBeenCalledTimes(1))
    const firstRequest = mockedApi.changeSoftware.mock.calls[0][1]

    await user.click(submit)
    await waitFor(() => expect(mockedApi.changeSoftware).toHaveBeenCalledTimes(2))
    const secondRequest = mockedApi.changeSoftware.mock.calls[1][1]

    expect(secondRequest.clientRequestId).toBe(firstRequest.clientRequestId)
  })

  it("refreshes software details after the queued change completes", async () => {
    const user = userEvent.setup()
    renderPage()

    const review = await screen.findByRole("button", { name: "Review server core change" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    await user.click(await screen.findByRole("button", { name: "Change server core" }))

    await waitFor(() => expect(mockedApi.job).toHaveBeenCalledWith("change-job", expect.any(AbortSignal)))
    await waitFor(() => expect(mockedApi.software.mock.calls.length).toBeGreaterThan(1))
  })

  it("clears an uploaded custom JAR after its change completes", async () => {
    const user = userEvent.setup()
    mockedApi.uploadCustomJar.mockResolvedValue({
      token: "jar-token", fileName: "custom.jar", size: 123, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    renderPage()

    await screen.findByText("Current server core")
    await user.click(screen.getByRole("button", { name: "Custom JAR" }))
    await user.upload(screen.getByLabelText("Executable JAR"), new File(["jar"], "custom.jar", { type: "application/java-archive" }))
    expect(await screen.findByText(/Ready to activate as custom-server\.jar/)).toBeVisible()
    const review = screen.getByRole("button", { name: "Review server core change" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    await user.click(await screen.findByRole("button", { name: "Change server core" }))

    await waitFor(() => expect(mockedApi.job).toHaveBeenCalledWith("change-job", expect.any(AbortSignal)))
    await waitFor(() => expect(screen.queryByText(/Ready to activate as custom-server\.jar/)).not.toBeInTheDocument())
    expect(screen.getByLabelText("Executable JAR")).toHaveValue("")
    expect(screen.getByRole("button", { name: "Review server core change" })).toBeDisabled()

    mockedApi.changeSoftware.mockResolvedValueOnce({ id: "official-job", type: "ChangeSoftware", state: "Queued", progress: 0 })
    mockedApi.job.mockResolvedValue({ id: "official-job", type: "ChangeSoftware", state: "Completed", progress: 100 })
    await user.click(screen.getByRole("button", { name: "Official server core" }))
    await user.click(review)
    await user.click(await screen.findByRole("button", { name: "Change server core" }))
    await waitFor(() => expect(mockedApi.job).toHaveBeenCalledWith("official-job", expect.any(AbortSignal)))
    await user.click(screen.getByRole("button", { name: "Custom JAR" }))
    expect(screen.queryByText(/Ready to activate as custom-server\.jar/)).not.toBeInTheDocument()
    expect(review).toBeDisabled()
  })
})
