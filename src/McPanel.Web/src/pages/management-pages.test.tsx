import { QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { ThemeProvider } from "@/components/theme-provider"
import type { ScheduleWriteDto } from "@/lib/contracts"
import { withFrequencyDefaults } from "@/lib/schedule-defaults"
import { PanelSettingsPage, SchedulesPage } from "@/pages/management-pages"
import { createTestQueryClient as newClient, makeServer, renderRoute } from "@/test-helpers"

vi.mock("@/lib/api", () => ({
  api: {
    server: vi.fn(),
    schedules:vi.fn(),scheduleRuns:vi.fn(),runSchedule:vi.fn(),
    schedulePreview:vi.fn().mockResolvedValue({occurrences:["2028-03-18T17:00:00+00:00"],offsetChoices:[]}),
    createSchedule: vi.fn(),
    updateSchedule: vi.fn(),
    toggleSchedule: vi.fn(),
    deleteSchedule: vi.fn(),
    players: vi.fn(),
    authStatus: vi.fn(),
    systemInfo: vi.fn(),
    panelSettings: vi.fn(), servers:vi.fn().mockResolvedValue([]),
    savePanelSettings: vi.fn(),
  },
}))

const mockedApi = vi.mocked(api)

const serverOfKind = (kind: "Paper" | "Velocity") => makeServer({ kind, version: kind === "Velocity" ? "3.4.0" : "1.21.8" })

const renderSchedules = (client = newClient()) =>
  renderRoute("/servers/server-1/schedules", "/servers/:serverId/schedules", <SchedulesPage />, { client })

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

  it("checks the time zone, resolves repeated hours and sends only the chosen trigger",async()=>{
    const user=userEvent.setup()
    mockedApi.schedulePreview.mockImplementation(async timing=>timing.frequency==="Once"
       ? {offsetChoices:[-420,-480],occurrences:timing.utcOffsetMinutes===-480?["2030-11-03T01:30:00-08:00"]:[]}
       : {offsetChoices:[],occurrences:["2030-11-03T12:00:00Z"]})
    renderSchedules()
    await user.click(await screen.findByRole("button",{name:"New schedule"}))
    const dialog=within(screen.getByRole("dialog",{name:"New schedule"}))
    await user.click(dialog.getByRole("combobox",{name:"Frequency"}))
    await user.click(await screen.findByRole("option",{name:"Once"}))
    fireEvent.change(dialog.getByLabelText("Time zone"),{target:{value:"America/Los_Angeles"}})
    fireEvent.change(dialog.getByLabelText("Run at"),{target:{value:"2030-11-03T01:30"}})
    const later=await dialog.findByRole("button",{name:/Second.*08:00/})
    await user.click(dialog.getByRole("button",{name:"Save schedule"}))
    expect(mockedApi.createSchedule).not.toHaveBeenCalled()
    await user.click(later)
    await waitFor(()=>expect(dialog.getByText(/09:30/)).toBeInTheDocument())
    await user.click(dialog.getByRole("button",{name:"Save schedule"}))
    await waitFor(()=>expect(mockedApi.createSchedule).toHaveBeenCalledWith("server-1",expect.objectContaining({timeZone:"America/Los_Angeles",utcOffsetMinutes:-480,runAt:"2030-11-03T01:30"})))
    expect(mockedApi.schedulePreview.mock.calls.at(-1)?.[0]).not.toHaveProperty("actions")
  })
  it("requires an explicit step, limits custom JAR actions and guards editor drafts",async()=>{
    mockedApi.server.mockResolvedValue(makeServer({kind:"CustomJar"}))
    const user=userEvent.setup()
    renderSchedules()
    await user.click(await screen.findByRole("button",{name:"New schedule"}))
    const dialog=within(screen.getByRole("dialog",{name:"New schedule"}))
    await user.click(dialog.getByRole("button",{name:"Add action"}))
    await user.click(dialog.getByRole("button",{name:"Save schedule"}))
    expect(dialog.getByText(/Step 2 · Choose an action/)).toBeInTheDocument()
    await user.click(dialog.getByRole("combobox",{name:"Action for step 2"}))
    await screen.findByRole("option",{name:"Start"})
    expect(screen.queryByRole("option",{name:/Update/})).not.toBeInTheDocument()
    await user.click(screen.getByRole("option",{name:"Start"}))
    await user.type(dialog.getByRole("spinbutton",{name:/Delay before step 2/}),"15")
    await user.click(dialog.getByRole("button",{name:"Cancel"}))
    await user.click(await screen.findByRole("button",{name:"Keep editing"}))
    expect(dialog.getByRole("spinbutton",{name:/Delay before step 2/})).toHaveValue(15)
    await user.click(dialog.getByRole("button",{name:"Save schedule"}))
    await waitFor(()=>expect(mockedApi.createSchedule).toHaveBeenCalledWith("server-1",expect.objectContaining({actions:[{action:"Backup"},{action:"Start",delaySeconds:15}]})))
  })
  const schedule={id:"schedule-1",name:"Morning",frequency:"Daily" as const,actions:[{action:"Backup" as const}],enabled:true,timeZone:"UTC",nextRunAt:"2032-01-05T05:00:00Z",revision:"r1"}
  it("preserves fractional seconds and the selected offset when renaming a one-time run", async () => {
    const user = userEvent.setup()
    const runAt = "2030-11-03T01:30:45.1234567"
    mockedApi.schedules.mockResolvedValue([{ ...schedule, frequency: "Once", timeZone: "America/Los_Angeles",
      runAt: runAt + "-08:00", utcOffsetMinutes: -480 }])
    mockedApi.schedulePreview.mockResolvedValue({ occurrences: [runAt + "-08:00"], offsetChoices: [-420, -480] })
    renderSchedules()
    await user.click(await screen.findByRole("button", { name: "Manage Morning" }))
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Edit schedule" }))
    await user.type(dialog.getByLabelText("Name"), " backup")
    await dialog.findByRole("button", { name: /Second.*08:00/ })
    expect(dialog.getByLabelText("Run at")).toHaveValue("2030-11-03T01:30:45.123")
    expect(mockedApi.schedulePreview).toHaveBeenCalledWith(expect.objectContaining({ runAt }), expect.anything())
    await user.click(dialog.getByRole("button", { name: "Save schedule" }))
    await waitFor(() => expect(mockedApi.updateSchedule).toHaveBeenCalledWith("server-1", schedule.id,
      expect.objectContaining({ name: "Morning backup", runAt, utcOffsetMinutes: -480 })))
  })

  it("lets an operator edit a schedule that restarts after an offline backup", async () => {
    const user = userEvent.setup()
    mockedApi.schedules.mockResolvedValue([{ ...schedule, actions: [
      { action: "Stop" }, { action: "Backup" }, { action: "Restart" }, { action: "Command", command: "list" },
    ] }])
    renderSchedules()
    await user.click(await screen.findByRole("button", { name: "Manage Morning" }))
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }))
    const dialog = within(await screen.findByRole("dialog", { name: "Edit schedule" }))
    await user.type(dialog.getByLabelText("Name"), " backup")
    await user.click(dialog.getByRole("button", { name: "Save schedule" }))
    await waitFor(() => expect(mockedApi.updateSchedule).toHaveBeenCalledWith("server-1", schedule.id,
      expect.objectContaining({ name: "Morning backup", revision: "r1" })))
  })

  it("holds a schedule draft across a newer revision and reapplies only edited settings",async()=>{
    const user=userEvent.setup()
    const client=newClient()
    mockedApi.schedules.mockResolvedValue([schedule])
    renderSchedules(client)
    await user.click(await screen.findByRole("button",{name:"Manage Morning"}))
    await user.click(await screen.findByRole("menuitem",{name:"Edit"}))
    const dialog=within(await screen.findByRole("dialog",{name:"Edit schedule"}))
    await user.type(dialog.getByLabelText("Name")," backup")
    const latest={...schedule,revision:"r2",timeZone:"Pacific/Auckland",enabled:false}
    mockedApi.schedules.mockResolvedValue([latest])
    await act(async()=>{await client.invalidateQueries({queryKey:["schedules"]})})
    expect(await dialog.findByText("Schedule changed elsewhere")).toBeVisible()
    expect(dialog.getByRole("button",{name:"Save schedule"})).toBeDisabled()
    await user.click(dialog.getByRole("button",{name:"Reapply my changes"}))
    expect(dialog.getByLabelText("Name")).toHaveValue("Morning backup")
    expect(dialog.getByLabelText("Time zone")).toHaveValue("Pacific/Auckland")
    await user.click(dialog.getByRole("button",{name:"Save schedule"}))
    await waitFor(()=>expect(mockedApi.updateSchedule).toHaveBeenCalledWith("server-1",schedule.id,expect.objectContaining({
      name:"Morning backup",enabled:false,revision:"r2",timeZone:"Pacific/Auckland"
    })))
  })
  it("confirms the exact occurrence before queuing it early",async()=>{
    mockedApi.schedules.mockResolvedValue([schedule])
    mockedApi.runSchedule.mockResolvedValue(undefined)
    const user=userEvent.setup()
    renderSchedules()
    await user.click(await screen.findByRole("button",{name:"Manage Morning"}))
    await user.click(await screen.findByText("Run early"))
    expect(mockedApi.runSchedule).not.toHaveBeenCalled()
    expect(screen.getByText(/consumes the occurrence.*05:00/)).toBeInTheDocument()
    await user.click(screen.getByRole("button",{name:"Run early and consume"}))
    await waitFor(()=>expect(mockedApi.runSchedule).toHaveBeenCalledWith("server-1",schedule.id,schedule.nextRunAt,"r1"))
  })
  it("opens an incident link directly on the failing step",async()=>{
    mockedApi.schedules.mockResolvedValue([schedule])
    mockedApi.scheduleRuns.mockResolvedValue([{id:"run",startedAt:"2032-01-05T05:00:00Z",result:"Run failed",steps:[{action:"Backup",state:"Failed",delaySeconds:10,error:"Insufficient space"},{action:"Restart",state:"Skipped",delaySeconds:0}]}])
    renderRoute("/servers/server-1/schedules?schedule=schedule-1","/servers/:serverId/schedules",<SchedulesPage/>)
    expect(await screen.findByText("Insufficient space")).toBeInTheDocument()
    expect(screen.getByText(/Restart · Skipped/)).toBeInTheDocument()
    expect(screen.getByText(/10s delay/)).toBeInTheDocument()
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
    expect(within(dialog).getByRole("button",{name:"Save schedule"})).toBeDisabled()
    await user.type(within(dialog).getByLabelText("Name")," updated")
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
