import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { ThemeProvider } from "@/components/theme-provider"
import type { ScheduleWriteDto } from "@/lib/contracts"
import { withFrequencyDefaults } from "@/lib/schedule-defaults"
import { PanelSettingsPage, SchedulesPage } from "@/pages/management-pages"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    schedules: vi.fn(),
    createSchedule: vi.fn(),
    updateSchedule: vi.fn(),
    toggleSchedule: vi.fn(),
    deleteSchedule: vi.fn(),
    players: vi.fn(),
    authStatus: vi.fn(),
    systemInfo: vi.fn(),
    panelSettings: vi.fn(),
    savePanelSettings: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

function serverOfKind(kind: "Paper" | "Velocity") {
  return {
    id: "server-1", name: "Test server", kind, version: kind === "Velocity" ? "3.4.0" : "1.21.8", state: "Stopped", port: 25565,
    memoryMb: 2048, playerCount: 0, maxPlayers: 20, cpuPercent: 0, memoryUsedMb: 0, uptimeSeconds: 0,
    restartRequired: false, startOnBoot: false,
  } as const
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function renderSchedules(client = newClient()) {
  return render(
    <MemoryRouter initialEntries={["/servers/server-1/schedules"]}>
      <QueryClientProvider client={client}>
        <Routes>
          <Route path="/servers/:serverId/schedules" element={<SchedulesPage />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

describe("schedule defaults", () => {
  beforeEach(() => {
    mockedApi.server.mockResolvedValue(serverOfKind("Paper"))
    mockedApi.schedules.mockResolvedValue([])
    mockedApi.players.mockResolvedValue([{ name: "Alex", uuid: "069a79f4-44e9-4726-a5be-fca90e38aaf5", online: false, whitelisted: false, operator: false, banned: false, inventoryAvailable: true }])
    mockedApi.createSchedule.mockImplementation(async (_id, schedule) => ({
      id: "schedule-1",
      ...schedule,
    }))
  })

  it("submits the visible 60-minute default after selecting Interval", async () => {
    const user = userEvent.setup()
    renderSchedules()

    await user.click(await screen.findByRole("button", { name: "New schedule" }))
    const dialog = screen.getByRole("dialog", { name: "New schedule" })
    expect(within(dialog).getByRole("combobox", { name: "Action for step 1" })).toBeInTheDocument()
    await user.click(within(dialog).getByRole("combobox", { name: "Frequency" }))
    await user.click(await screen.findByRole("option", { name: "Interval" }))

    expect(within(dialog).getByLabelText("Interval in minutes")).toHaveValue(60)
    await user.click(within(dialog).getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(mockedApi.createSchedule).toHaveBeenCalled())
    expect(mockedApi.createSchedule).toHaveBeenCalledWith(
      "server-1",
      expect.objectContaining({ frequency: "Interval", intervalMinutes: 60 }),
    )
  })

  it("locks the submitted form and restores the draft after a save failure", async () => {
    let fail!: (error: Error) => void
    mockedApi.createSchedule.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    const user = userEvent.setup()
    renderSchedules()
    await user.click(await screen.findByRole("button", { name: "New schedule" }))
    const dialog = screen.getByRole("dialog", { name: "New schedule" })
    const name = within(dialog).getByRole("textbox", { name: "Name" })
    await user.clear(name)
    await user.type(name, "Nightly backup")
    await user.click(within(dialog).getByRole("button", { name: "Save schedule" }))
    await waitFor(() => expect(name).toBeDisabled())
    await act(async () => fail(new Error("Save failed")))
    await waitFor(() => expect(name).toBeEnabled())
    expect(name).toHaveValue("Nightly backup")
  })

  it("materializes Daily and Weekly visible time defaults in form state", () => {
    const base: ScheduleWriteDto = {
      name: "Test",
      frequency: "Cron",
      timeZone: "UTC",
      cron: "0 4 * * *",
      actions: [{ action: "Backup" }],
      enabled: true,
    }

    expect(withFrequencyDefaults(base, "Daily").timeOfDay).toBe("04:00")
    expect(withFrequencyDefaults(base, "Weekly").timeOfDay).toBe("04:00")
    expect(withFrequencyDefaults(base, "Interval").intervalMinutes).toBe(60)
  })

  it("schedules inventory-only backups for every saved player", async () => {
    const user = userEvent.setup()
    renderSchedules()
    await user.click(await screen.findByRole("button", { name: "New schedule" }))
    const dialog = screen.getByRole("dialog", { name: "New schedule" })

    await user.click(within(dialog).getByRole("combobox", { name: "Action for step 1" }))
    await user.click(await screen.findByRole("option", { name: "All player inventories" }))
    expect(within(dialog).queryByRole("combobox", { name: /Player for step/ })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(mockedApi.createSchedule).toHaveBeenCalledWith(
      "server-1",
      expect.objectContaining({
        actions: [{ action: "InventoryBackup", command: undefined }],
      }),
    ))
  })
})

describe("Velocity schedules", () => {
  beforeEach(() => {
    mockedApi.server.mockResolvedValue(serverOfKind("Velocity"))
    mockedApi.schedules.mockResolvedValue([])
    mockedApi.createSchedule.mockImplementation(async (_id, schedule) => ({ id: "schedule-1", ...schedule }))
    mockedApi.updateSchedule.mockImplementation(async (_id, id, schedule) => ({ id, ...schedule }))
  })

  it("starts a new proxy schedule without a preselected action and offers no inventory step", async () => {
    const user = userEvent.setup()
    renderSchedules()
    expect(await screen.findByText("Choose which proxy actions to run and when.")).toBeInTheDocument()

    await user.click((await screen.findAllByRole("button", { name: "New schedule" }))[0])
    const dialog = await screen.findByRole("dialog", { name: "New schedule" })
    const step = await within(dialog).findByRole("combobox", { name: "Action for step 1" })
    expect(step).toHaveTextContent("Choose an action")
    await user.click(within(dialog).getByRole("button", { name: "Save schedule" }))
    expect(mockedApi.createSchedule).not.toHaveBeenCalled()

    await user.click(step)
    expect(screen.queryByRole("option", { name: "All player inventories" })).not.toBeInTheDocument()
    await user.click(await screen.findByRole("option", { name: "Command" }))
    await user.type(within(dialog).getByRole("textbox", { name: "Command for step 1" }), "glist all")
    await user.click(within(dialog).getByRole("button", { name: "Add action" }))
    expect(within(dialog).getByRole("combobox", { name: "Action for step 2" })).toHaveTextContent("Choose an action")
    await user.click(within(dialog).getAllByRole("button", { name: "Remove action" })[1])
    await user.click(within(dialog).getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(mockedApi.createSchedule).toHaveBeenCalledWith(
      "server-1",
      expect.objectContaining({ actions: [{ action: "Command", command: "glist all" }] }),
    ))
  })

  it("keeps an existing proxy schedule's inventory step editable", async () => {
    mockedApi.schedules.mockResolvedValue([{
      id: "legacy", name: "Old inventory", frequency: "Daily", timeZone: "UTC", timeOfDay: "04:00",
      actions: [{ action: "Backup" }, { action: "InventoryBackup" }], enabled: true,
    }])
    const user = userEvent.setup()
    renderSchedules()

    await user.click(await screen.findByRole("button", { name: "Manage Old inventory" }))
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }))
    const dialog = await screen.findByRole("dialog", { name: "Edit schedule" })
    expect(within(dialog).getByRole("combobox", { name: "Action for step 2" })).toHaveTextContent("All player inventories")
    await user.click(within(dialog).getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(mockedApi.updateSchedule).toHaveBeenCalledWith(
      "server-1", "legacy",
      expect.objectContaining({ actions: [{ action: "Backup" }, { action: "InventoryBackup" }] }),
    ))
  })
})

describe("panel shutdown settings", () => {
  it("persists the server continuity switch", async () => {
    mockedApi.authStatus.mockResolvedValue({ setupRequired: false, authenticated: true, admin: { username: "admin" } })
    mockedApi.systemInfo.mockResolvedValue({ version: "1.0.0", dataDirectory: "/data", instancesDirectory: "/data/instances", memoryAllocationLimitBytes: 8 * 1024 ** 3 })
    mockedApi.panelSettings.mockResolvedValue({ keepServersRunningOnPanelStop: true })
    mockedApi.savePanelSettings.mockImplementation(async (value) => value)
    const user = userEvent.setup()

    render(<ThemeProvider><QueryClientProvider client={newClient()}><MemoryRouter><PanelSettingsPage /></MemoryRouter></QueryClientProvider></ThemeProvider>)

    const continuity = await screen.findByRole("switch", { name: "Keep servers running when the panel stops" })
    expect(continuity).toBeChecked()
    await user.click(continuity)
    await user.click(screen.getByRole("button", { name: "Save system settings" }))
    await waitFor(() => expect(mockedApi.savePanelSettings.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ keepServersRunningOnPanelStop: false })))
  })
})
