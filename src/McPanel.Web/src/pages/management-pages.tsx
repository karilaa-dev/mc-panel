import { useEffect, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { Badge, Button, DropdownMenu, Input, Label, Select, Switch, Table, Tabs } from "@cloudflare/kumo"
import { ArrowDownIcon, ArrowUpIcon, CalendarCheckIcon, CoffeeIcon, DeviceDesktopIcon, DotsIcon, HistoryIcon, MoonIcon, PencilIcon, PlayerPlayIcon, PlusIcon, RefreshIcon, SunIcon, TrashIcon } from "@/components/icons"
import { api } from "@/lib/api"
import { formatCount, formatDate } from "@/lib/format"
import { describeSteps, formatScheduled, offsetLabel, timingOnly, type DraftAction } from "@/lib/schedule-view"
import { withFrequencyDefaults } from "@/lib/schedule-defaults"
import { toast } from "@/lib/toast"
import type {
  PanelSettingsDto,
  ScheduleActionDto,
  ScheduleActionType,
  ScheduleDto,
  ScheduleFrequency,
  ScheduleWriteDto,
} from "@/lib/contracts"
import { useRevisionDraft } from "@/hooks/use-revision-draft"
import { DraftGuard } from "@/components/draft-guard"
import { useRetained } from "@/hooks/use-retained"
import { PasswordInput, SegmentedControl, SwitchField } from "@/components/controls"
import { EmptyState, QueryFeedback, SectionSkeleton, Skeleton } from "@/components/feedback"
import { InstanceExports } from "@/components/instance-exports"
import { ConfirmDialog, Modal, ModalClose } from "@/components/modal"
import { Page } from "@/components/page"
import { RecoveryCoverage } from "@/components/recovery-coverage"
import { PanelBackups } from "@/components/panel-backups"
import { DetailList, Section } from "@/components/section"
import { PanelIconExplorer } from "@/components/server-icon"
import { useTheme } from "@/components/theme-provider"

const actionTypes: ScheduleActionType[] = ["Start", "Stop", "Restart", "Backup", "InventoryBackup", "Update", "Command"]
const actionLabel = (action: ScheduleActionType) => action === "InventoryBackup" ? "All player inventories" : action
// A Velocity proxy keeps no world or player data, so it is not offered inventory backups. A step
// saved earlier stays selectable so old schedules can still be edited.
const actionTypesFor = (proxy: boolean, customJar: boolean, current: ScheduleActionType | "") =>
  actionTypes.filter(
    (action) => action === current || !((proxy && action === "InventoryBackup") || (customJar && action === "Update"))
  )

type ScheduleDraft = Omit<ScheduleWriteDto, "actions"> & { actions: DraftAction[] }
const frequencies: ScheduleFrequency[] = ["Once", "Interval", "Daily", "Weekly", "Cron"]
const weekDays = [
  { value: "1", label: "Mon" },
  { value: "2", label: "Tue" },
  { value: "3", label: "Wed" },
  { value: "4", label: "Thu" },
  { value: "5", label: "Fri" },
  { value: "6", label: "Sat" },
  { value: "0", label: "Sun" },
]

function emptySchedule(proxy: boolean): ScheduleDraft {
  return {
    name: "New schedule",
    frequency: "Daily",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    intervalMinutes: 60,
    timeOfDay: "04:00",
    actions: [{ action: proxy ? "" : "Backup" }],
    enabled: true,
  }
}

function toWrite(schedule: ScheduleDto): ScheduleWriteDto {
  return {
    name: schedule.name,
    frequency: schedule.frequency,
    timeZone: schedule.timeZone,
    enabled: schedule.enabled,
    revision: schedule.revision,
    runAt: schedule.runAt?.replace(/(?:Z|[+-]\d{2}:\d{2})$/, ""),
    utcOffsetMinutes: schedule.utcOffsetMinutes,
    intervalMinutes: schedule.intervalMinutes,
    timeOfDay: schedule.timeOfDay,
    daysOfWeek: schedule.daysOfWeek,
    cron: schedule.cron,
    actions: schedule.actions,
  }
}

function describeTrigger(schedule: ScheduleDto) {
  if (schedule.frequency === "Interval") return `Every ${schedule.intervalMinutes ?? 60} min`
  if (schedule.frequency === "Daily") return `Daily at ${schedule.timeOfDay ?? "—"}`
  if (schedule.frequency === "Weekly") {
    const days = (schedule.daysOfWeek ?? []).map((day) => weekDays.find((item) => item.value === String(day))?.label).filter(Boolean).join(", ")
    return `${days || "Weekly"} at ${schedule.timeOfDay ?? "—"}`
  }
  if (schedule.frequency === "Cron") return schedule.cron ? `Cron · ${schedule.cron}` : "Cron"
  return schedule.runAt ? `Once · ${formatScheduled(schedule.runAt, schedule.timeZone)}` : "Once"
}

// Treat all trigger fields as one change. Combining a time from one writer with
// the zone or frequency from another can otherwise move the scheduled instant.
function scheduleParts(value: ScheduleDraft) {
  const { name, enabled, revision, actions, ...trigger } = value
  return { name, enabled, revision, actions, trigger }
}

function ScheduleEditor({
  initial,
  proxy,
  customJar,
  saving,
  onSave,
  onDirty,
  onStale,
}: {
  initial: ScheduleDraft
  proxy: boolean
  customJar: boolean
  saving: boolean
  onSave: (value: ScheduleWriteDto) => void
  onDirty: (dirty: boolean) => void
  onStale: (stale: boolean) => void
}) {
  const draft = useRevisionDraft(scheduleParts(withFrequencyDefaults(initial, initial.frequency)))
  const { trigger, ...fields } = draft.value
  const form = { ...trigger, ...fields }
  const setForm = (change: (value: ScheduleDraft) => ScheduleDraft) =>
    draft.edit((current) => {
      const { trigger, ...fields } = current
      return scheduleParts(change({ ...trigger, ...fields }))
    })
  const timing = timingOnly(form)
  const errors = describeSteps(form.actions, customJar)
  const [attempted, setAttempted] = useState(false)
  useEffect(() => {
    onDirty(draft.dirty)
    onStale(draft.stale)
  }, [draft.dirty, draft.stale, onDirty, onStale])
  const timingReady = Boolean(
    form.timeZone.trim() &&
    (form.frequency !== "Once" || form.runAt) &&
    (form.frequency !== "Cron" || form.cron?.trim()) &&
    (form.frequency !== "Weekly" || form.daysOfWeek?.length)
  )
  const preview = useQuery({
    queryKey: ["schedule-preview", timing],
    enabled: timingReady,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (form.frequency === "Cron" || form.frequency === "Once")
        await new Promise((resolve) => setTimeout(resolve, 180))
      signal.throwIfAborted()
      return api.schedulePreview(timing, signal)
    },
  })
  const update = <K extends keyof ScheduleDraft>(key: K, value: ScheduleDraft[K]) => {
    setForm((current) => ({
      ...current,
      [key]: value,
      ...(key === "runAt" || key === "timeZone" ? { utcOffsetMinutes: undefined } : {}),
    }))
  }
  const updateAction = (index: number, patch: Partial<DraftAction>) => {
    update("actions", form.actions.map((action, current) => current === index ? { ...action, ...patch } : action))
  }
  const moveAction = (index: number, direction: -1 | 1) => {
    const destination = index + direction
    if (destination < 0 || destination >= form.actions.length) return
    const actions = [...form.actions]
    ;[actions[index], actions[destination]] = [actions[destination], actions[index]]
    update("actions", actions)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    setAttempted(true)
    if (
      saving ||
      draft.stale ||
      !form.name.trim() ||
      !form.actions.length ||
      errors.some(Boolean) ||
      !preview.data?.occurrences.length ||
      !timingReady ||
      preview.isError ||
      preview.isFetching
    )
      return
    const actions = form.actions.filter((action): action is ScheduleActionDto => action.action !== "")
    if (actions.length !== form.actions.length) {
      toast.error("Choose an action for every step.")
      return
    }
    onSave({ ...timing, name: form.name.trim(), enabled: form.enabled, actions, revision: form.revision })
  }

  return (
    <form id="schedule-form" aria-busy={saving} onSubmit={submit}>
      <fieldset className="flex min-w-0 flex-col gap-5" disabled={saving}>
        <legend className="sr-only">Schedule settings</legend>
        {draft.stale && (
          <div role="alert" className="grid gap-2 rounded-lg p-3 text-sm ring ring-kumo-warning">
            <strong>Schedule changed elsewhere</strong>
            <p>
              Saved now · {initial.name} · {initial.frequency} · {initial.timeZone} ·{" "}
              {initial.enabled ? "Enabled" : "Paused"}
            </p>
            <p>{initial.actions.map((a) => (a.action ? actionLabel(a.action) : "Unspecified")).join(" → ")}</p>
            <p>
              {draft.collisions.length
                ? `Keeping your edits will replace these changed fields · ${draft.collisions.join(", ")}.`
                : "Reapplying keeps the other changes and updates your draft to the new revision."}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={draft.reapply}>
                Reapply my changes
              </Button>
              <Button type="button" size="sm" onClick={draft.discard}>
                Reload saved schedule
              </Button>
            </div>
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Input
              label="Name"
              maxLength={96}
              value={form.name}
              onChange={(event) => update("name", event.target.value)}
              description="Up to 96 characters."
              aria-invalid={!form.name.trim()}
            />
            {!form.name.trim() && (
              <p role="alert" className="mt-1 text-sm text-kumo-danger">
                Enter a schedule name.
              </p>
            )}
          </div>
          <Select
            label="Frequency"
            className="w-full"
            items={frequencies.map((value) => ({ value, label: value }))}
            value={form.frequency}
            onValueChange={(value) =>
              value && setForm((current) => withFrequencyDefaults(current, value as ScheduleFrequency))
            }
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label="Time zone"
            value={form.timeZone}
            onChange={(event) => update("timeZone", event.target.value)}
            description="An IANA name such as Europe/London or America/New_York."
          />
          {form.frequency === "Once" && (
            <Input
              label="Run at"
              type="datetime-local"
              step="any"
              // Native inputs support milliseconds. Keep the full precision in the draft until edited.
              value={form.runAt?.slice(0, 23) ?? ""}
              onChange={(event) => update("runAt", event.target.value)}
            />
          )}
          {form.frequency === "Interval" && (
            <Input
              label="Interval in minutes"
              type="number"
              min={1}
              max={525600}
              value={form.intervalMinutes ?? ""}
              onChange={(event) => update("intervalMinutes", Number(event.target.value))}
            />
          )}
          {(form.frequency === "Daily" || form.frequency === "Weekly") && (
            <Input
              label="Time of day"
              type="time"
              value={form.timeOfDay ?? ""}
              onChange={(event) => update("timeOfDay", event.target.value)}
            />
          )}
          {form.frequency === "Cron" && (
            <Input
              label="Restricted five-field cron"
              className="font-mono"
              placeholder="0 4 * * *"
              value={form.cron ?? ""}
              onChange={(event) => update("cron", event.target.value)}
              description="Minute, hour, day, month, weekday. Day and weekday must both match. */15 * * * * runs every 15 minutes."
            />
          )}
        </div>
        {form.frequency === "Weekly" && <div className="flex flex-col gap-2">
          <Label>Days</Label>
          <SegmentedControl multiple aria-label="Days" value={(form.daysOfWeek ?? []).map(String)} onValueChange={(values) => update("daysOfWeek", values.map(Number))} options={weekDays} />
        </div>}
        <div aria-live="polite" className="grid gap-2 rounded-lg bg-kumo-elevated p-3 text-sm ring ring-kumo-line">
          {timingReady && (
            <p className="font-medium wrap-anywhere">
              Next {form.frequency === "Once" ? "run" : "three runs"} · {form.timeZone}
            </p>
          )}
          {!timingReady ? (
            <p className={attempted ? "text-kumo-danger" : "text-kumo-subtle"}>
              Choose a valid time zone and complete the trigger to preview it.
            </p>
          ) : preview.isError ? (
            <p role="alert" className="text-kumo-danger">
              {preview.error.message}
            </p>
          ) : preview.isFetching ? (
            <p>Checking times…</p>
          ) : (
            <ol>
              {preview.data?.occurrences.map((instant) => (
                <li key={instant} className="flex flex-wrap justify-between gap-x-3 tabular-nums">
                  <time dateTime={instant}>{formatScheduled(instant, form.timeZone)}</time>
                  {form.timeZone !== "UTC" && (
                    <span className="text-kumo-subtle">{formatScheduled(instant, "UTC")}</span>
                  )}
                </li>
              ))}
            </ol>
          )}
          {timingReady && !!preview.data?.offsetChoices.length && (
            <div className="flex flex-wrap gap-2">
              <p className="basis-full">This hour occurs twice. Choose the offset for this run.</p>
              {preview.data.offsetChoices.map((value, i) => (
                <Button
                  type="button"
                  key={value}
                  size="sm"
                  aria-pressed={form.utcOffsetMinutes === value}
                  variant={form.utcOffsetMinutes === value ? "primary" : "secondary"}
                  onClick={() => update("utcOffsetMinutes", value)}
                >
                  {i === 0 ? "First" : "Second"} · {offsetLabel(value)}
                </Button>
              ))}
            </div>
          )}
          {form.frequency === "Interval" && (
            <span className="text-kumo-subtle">The interval starts when you save.</span>
          )}
          {attempted && preview.isFetching && <span>Wait for the preview, then save.</span>}
        </div>
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-1 text-base font-medium text-kumo-default">Actions, in order</legend>
          <p className="-mt-2 text-sm text-kumo-subtle">
            Each action waits for the previous one and stops on failure. Optional delays run before a step. Commands
            report dispatch only.
          </p>
          {proxy && (
            <p className="text-sm text-kumo-subtle">
              Velocity keeps no player inventories.
              {form.actions.some((a) => a.action === "InventoryBackup") &&
                " Remove the legacy inventory step to avoid a failed run."}
            </p>
          )}
          {customJar && <p className="text-sm text-kumo-subtle">Custom JARs are updated through Software.</p>}
          <ol className="flex flex-col gap-2">
            {form.actions.map((action, index) => (
              <li
                key={`${index}-${action.action}`}
                className="flex flex-col flex-wrap gap-2 rounded-lg bg-kumo-elevated p-3 ring ring-kumo-hairline sm:flex-row sm:items-center"
              >
                <span
                  className="flex size-6 shrink-0 items-center justify-center rounded-full bg-kumo-base text-xs font-semibold text-kumo-subtle tabular-nums ring ring-kumo-line"
                  aria-hidden="true"
                >
                  {index + 1}
                </span>
                <Select
                  aria-label={`Action for step ${index + 1}`}
                  className="w-full sm:w-56"
                  placeholder="Choose an action"
                  items={actionTypesFor(proxy, customJar, action.action).map((value) => ({
                    value,
                    label: actionLabel(value),
                  }))}
                  value={action.action || null}
                  onValueChange={(value) =>
                    value &&
                    updateAction(index, {
                      action: value as ScheduleActionType,
                      command: value === "Command" ? action.command : undefined,
                    })
                  }
                />
                {action.action === "Command" && (
                  <Input
                    aria-label={`Command for step ${index + 1}`}
                    className="font-mono"
                    maxLength={4096}
                    value={action.command ?? ""}
                    placeholder={proxy ? "glist all" : "say Backup complete"}
                    onChange={(event) => updateAction(index, { command: event.target.value.replace(/[\r\n]/g, "") })}
                  />
                )}
                <div className="flex items-center gap-2 text-sm">
                  <span>Delay (s)</span>
                  <Input
                    aria-label={`Delay before step ${index + 1} in seconds`}
                    className="w-20"
                    type="number"
                    min={0}
                    max={3600}
                    value={action.delaySeconds ?? ""}
                    placeholder="0"
                    onChange={(event) =>
                      updateAction(index, {
                        delaySeconds: event.target.value === "" ? undefined : Number(event.target.value),
                      })
                    }
                  />
                </div>
                <div className="flex gap-1 sm:ml-auto">
                  <Button type="button" variant="ghost" size="sm" shape="square" icon={<ArrowUpIcon size={16} />} aria-label="Move up" disabled={index === 0} onClick={() => moveAction(index, -1)} />
                  <Button type="button" variant="ghost" size="sm" shape="square" icon={<ArrowDownIcon size={16} />} aria-label="Move down" disabled={index === form.actions.length - 1} onClick={() => moveAction(index, 1)} />
                  <Button type="button" variant="ghost" size="sm" shape="square" icon={<TrashIcon size={16} />} aria-label="Remove action" disabled={form.actions.length === 1} onClick={() => update("actions", form.actions.filter((_, current) => current !== index))} />
                </div>
                {errors[index] && (attempted || !!action.action) && (
                  <p role="alert" className="text-sm text-kumo-danger sm:basis-full">
                    Step {index + 1} · {errors[index]}
                  </p>
                )}
              </li>
            ))}
          </ol>
          <Button
            type="button"
            className="self-start"
            icon={PlusIcon}
            disabled={form.actions.length >= 20}
            onClick={() => update("actions", [...form.actions, { action: "" }])}
          >
            Add action
          </Button>
          <span className="text-sm text-kumo-subtle">{form.actions.length} of 20 steps</span>
        </fieldset>
        <SwitchField id="schedule-enabled" label="Enabled" description="Disabled schedules stay saved but do not run." checked={form.enabled} onCheckedChange={(value) => update("enabled", value)} />
        <button className="sr-only" type="submit" tabIndex={-1}>Save</button>
      </fieldset>
    </form>
  )
}

type ScheduleEditorDialog = { kind: "edit"; schedule: ScheduleDto | "new" }

export function SchedulesPage() {
  const { serverId = "" } = useParams()
  return <ServerSchedules key={serverId} serverId={serverId} />
}

function ServerSchedules({ serverId }: { serverId: string }) {
  const queryClient = useQueryClient()
  const server = useQuery({ queryKey: ["server", serverId], queryFn: ({ signal }) => api.server(serverId, signal) })
  const proxy = server.data?.kind === "Velocity"
  const [params, setParams] = useSearchParams()
  const linked = params.get("schedule") ?? undefined
  const [early, setEarly] = useState<ScheduleDto>()
  const [discard, setDiscard] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [editorStale, setEditorStale] = useState(false)
  const locked = !!server.data?.recoveryRequired || server.isError || !server.data
  const [dialog, setDialog] = useState<
    { kind: "closed" } | ScheduleEditorDialog |
    { kind: "delete"; schedule: ScheduleDto } | { kind: "history"; id: string }
  >({ kind: "closed" })
  const close = (kind: typeof dialog.kind) =>
    setDialog((current) => current.kind === kind ? { kind: "closed" } : current)
  const editing = dialog.kind === "edit" ? dialog.schedule : undefined
  const deleting = dialog.kind === "delete" ? dialog.schedule : undefined
  const historyId = dialog.kind === "history" ? dialog.id : linked
  const closeHistory = () => {
    close("history")
    if (linked) {
      const next = new URLSearchParams(params)
      next.delete("schedule")
      setParams(next, { replace: true })
    }
  }
  const shownEditing = useRetained(editing)
  const shownDeleting = useRetained(deleting)
  const schedules = useQuery({
    queryKey: ["schedules", serverId],
    queryFn: ({ signal }) => api.schedules(serverId, signal),
    refetchInterval: 15000,
  })
  const shownHistoryId = useRetained(historyId)
  const history = useQuery({
    queryKey: ["schedule-runs", serverId, shownHistoryId],
    queryFn: ({ signal }) => api.scheduleRuns(serverId, shownHistoryId!, signal),
    enabled: Boolean(historyId),
    refetchInterval: 15000,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["schedules", serverId] })
  const run = useMutation({
    mutationFn: (schedule: ScheduleDto) =>
      api.runSchedule(serverId, schedule.id, schedule.nextRunAt, schedule.revision),
    onSuccess: (_, target) => {
      queryClient.setQueryData<ScheduleDto[]>(["schedules", serverId], (prior) =>
        prior?.map((s) => (s.id === target.id ? { ...s, pending: true } : s))
      )
      setEarly(undefined)
      toast.message("Occurrence queued")
      void refresh()
    },
    onError: () => void refresh(),
  })
  const save = useMutation({
    mutationFn: ({ target, value }: { target: ScheduleEditorDialog; value: ScheduleWriteDto }) =>
      target.schedule === "new"
        ? api.createSchedule(serverId, value)
        : api.updateSchedule(serverId, target.schedule.id, value),
    onSuccess: (_, { target }) => {
      setDirty(false)
      toast.success("Schedule saved")
      setDialog((current) => (current === target ? { kind: "closed" } : current))
      void refresh()
    },
    onError: (error) => {
      toast.error(error.message)
      void refresh()
    },
  })
  const toggle = useMutation({
    mutationFn: ({ schedule, enabled }: { schedule: ScheduleDto; enabled: boolean }) =>
      api.toggleSchedule(serverId, schedule.id, enabled, schedule.revision),
    onSuccess: () => void refresh(),
    onError: (error) => toast.error(error.message),
  })
  const remove = useMutation({
    mutationFn: (schedule: ScheduleDto) => api.deleteSchedule(serverId, schedule.id, schedule.revision),
    onSuccess: () => {
      close("delete")
      toast.success("Schedule deleted")
      void refresh()
    },
    onError: (error) => {
      toast.error(error.message)
      void refresh()
    },
  })
  const savingEditor = save.isPending && save.variables.target === dialog
  const blocked = locked || schedules.isError
  const occupied = (s: ScheduleDto) =>
    !!(
      s.isRunning ||
      s.pending ||
      (run.isPending && run.variables.id === s.id) ||
      (toggle.isPending && toggle.variables.schedule.id === s.id)
    )
  const edit = (schedule: ScheduleDto | "new") => {
    save.reset()
    setDirty(false)
    setEditorStale(false)
    setDialog({ kind: "edit", schedule })
  }
  // A new draft waits for the server kind, so a proxy never starts from the Minecraft default step.
  const existing = shownEditing && shownEditing !== "new" ? shownEditing : undefined
  const latest = existing ? schedules.data?.find((row) => row.id === existing.id) : undefined
  const missing = !!editing && !!existing && !latest && schedules.isSuccess
  const source = latest && latest.revision !== existing?.revision ? latest : existing
  const editorValue = server.data && shownEditing ? (source ? toWrite(source) : emptySchedule(proxy)) : undefined
  const staleDelete = deleting && schedules.data?.find((row) => row.id === deleting.id)?.revision !== deleting.revision
  const pauseSave =
    blocked ||
    savingEditor ||
    missing ||
    editorStale ||
    !editorValue ||
    (!!latest && occupied(latest)) ||
    (!!existing && !dirty)
  const historyName = schedules.data?.find((schedule) => schedule.id === shownHistoryId)?.name

  return (
    <Page
      title="Schedules"
      description={proxy ? "Choose which proxy actions to run and when." : "Schedule actions to run in order."}
      actions={
        <Button variant="primary" icon={PlusIcon} disabled={blocked} onClick={() => edit("new")}>
          New schedule
        </Button>
      }
    >
      <QueryFeedback query={server} title="Server state unavailable" />
      {server.data?.recoveryRequired && (
        <p className="text-kumo-danger">Resolve the recovery incident before changing schedules.</p>
      )}
      {toggle.error && (
        <p role="alert" className="text-kumo-danger">
          {toggle.error.message}
        </p>
      )}
      <Section
        title="Schedules"
        description="Overlapping runs are skipped. A backup-only schedule can catch up once after downtime. Times use each schedule’s time zone."
        flush
      >
        <QueryFeedback query={schedules} />
        {schedules.isError && !schedules.data ? null : schedules.isLoading ? (
          <div className="flex flex-col gap-3 p-4">
            {Array.from({ length: 3 }, (_, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        ) : schedules.data?.length ? (
          <Table className="record-table">
            <Table.Header>
              <Table.Row>
                <th scope="col">Name</th>
                <th scope="col">Trigger</th>
                <th scope="col">Steps</th>
                <th scope="col">Next run</th>
                <th scope="col">Last result</th>
                <th scope="col">Enabled</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {schedules.data.map((schedule) => (
                <Table.Row key={schedule.id}>
                  <Table.Cell data-field="title">
                    <div className="flex flex-col gap-0.5">
                      <span className="font-medium">{schedule.name}</span>
                      <span className="text-xs text-kumo-subtle">{schedule.timeZone}</span>
                    </div>
                  </Table.Cell>
                  <Table.Cell data-label="Trigger">{describeTrigger(schedule)}</Table.Cell>
                  <Table.Cell data-label="Steps">
                    <span className="text-sm">
                      {schedule.actions.map((action) => actionLabel(action.action)).join(" → ")}
                    </span>
                  </Table.Cell>
                  <Table.Cell data-label="Next run">
                    <span className="text-sm tabular-nums">
                      {schedule.isRunning
                        ? "Running"
                        : schedule.pending
                          ? "Pending"
                          : schedule.expired
                            ? schedule.lastResult === "Completed"
                              ? "Completed"
                              : "Expired"
                            : schedule.enabled
                              ? formatScheduled(schedule.nextRunAt, schedule.timeZone)
                              : "Paused"}
                    </span>
                  </Table.Cell>
                  <Table.Cell data-label="Last result">
                    <div className="flex flex-col items-start gap-0.5">
                      <span className="text-sm">{schedule.lastResult ?? "Never run"}</span>
                      {schedule.lastRunAt && (
                        <span className="text-xs text-kumo-subtle">{formatDate(schedule.lastRunAt)}</span>
                      )}
                    </div>
                  </Table.Cell>
                  <Table.Cell data-label="Enabled">
                    {schedule.expired ? (
                      <Button size="sm" disabled={blocked} onClick={() => edit({ ...schedule, enabled: true })}>
                        Reschedule
                      </Button>
                    ) : (
                      <Switch
                        aria-label={`Enable ${schedule.name}`}
                        disabled={blocked || occupied(schedule)}
                        checked={schedule.enabled}
                        onCheckedChange={(enabled) => toggle.mutate({ schedule, enabled })}
                      />
                    )}
                  </Table.Cell>
                  <Table.Cell data-field="menu" className="text-right">
                    <DropdownMenu>
                      <DropdownMenu.Trigger
                        render={
                          <Button
                            variant="ghost"
                            size="sm"
                            shape="square"
                            icon={<DotsIcon size={20} stroke={2} />}
                            aria-label={`Manage ${schedule.name}`}
                          />
                        }
                      />
                      <DropdownMenu.Content align="end">
                        <DropdownMenu.Item
                          icon={PlayerPlayIcon}
                          disabled={blocked || !schedule.enabled || !schedule.nextRunAt || occupied(schedule)}
                          onClick={() => {
                            run.reset()
                            setEarly(schedule)
                          }}
                        >
                          Run early
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          icon={PencilIcon}
                          disabled={blocked || occupied(schedule)}
                          onClick={() => edit(schedule)}
                        >
                          Edit
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          icon={HistoryIcon}
                          onClick={() => setDialog({ kind: "history", id: schedule.id })}
                        >
                          History
                        </DropdownMenu.Item>
                        <DropdownMenu.Separator />
                        <DropdownMenu.Item
                          icon={TrashIcon}
                          variant="danger"
                          disabled={blocked || occupied(schedule)}
                          onClick={() => {
                            remove.reset()
                            setDialog({ kind: "delete", schedule })
                          }}
                        >
                          Delete
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu>
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        ) : (
          <EmptyState
            inset
            icon={<CalendarCheckIcon />}
            title="No schedules yet"
            description={
              proxy
                ? "Create a schedule to run a proxy command or automate maintenance."
                : "Automate backups, restarts, updates, or console commands."
            }
            action={
              <Button variant="primary" icon={PlusIcon} disabled={blocked} onClick={() => edit("new")}>
                New schedule
              </Button>
            }
          />
        )}
      </Section>
      <ConfirmDialog
        open={!!early}
        onOpenChange={(open) => {
          if (!open) setEarly(undefined)
        }}
        pending={run.isPending}
        disabled={blocked}
        closeOnConfirm={false}
        title={`Run ${early?.name} early?`}
        description={
          early
            ? `This consumes the occurrence at ${formatScheduled(early.nextRunAt, early.timeZone)} on ${server.data?.name}. ${early.frequency === "Interval" ? "The interval restarts from now." : early.frequency === "Once" ? "The one-time schedule will finish." : "The following occurrence stays on its regular calendar."} The queue is checked every 15 seconds.`
            : undefined
        }
        confirmLabel="Run early and consume"
        onConfirm={() => early && run.mutate(early)}
      >
        <p className="text-sm">{early?.actions.map((a) => actionLabel(a.action)).join(" → ")}</p>
        {run.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {run.error.message}
          </p>
        )}
      </ConfirmDialog>
      <Modal
        open={Boolean(historyId)}
        onOpenChange={(open) => {
          if (!open) closeHistory()
        }}
        title="Schedule history"
        description={historyName ? `Recent runs of ${historyName}.` : "Recent runs and their recorded outcomes."}
        footer={<ModalClose>Close</ModalClose>}
      >
        <QueryFeedback query={history} />
        {history.isLoading ? (
          <SectionSkeleton header={false} rows={3} />
        ) : history.data?.length ? (
          <ul className="flex flex-col divide-y divide-kumo-hairline rounded-lg ring ring-kumo-hairline">
            {history.data.map((item) => (
              <li key={item.id} className="flex flex-col gap-2 px-3 py-3 text-sm">
                <p className="font-medium wrap-anywhere">{item.result}</p>
                <p className="text-kumo-subtle">
                  {item.trigger ?? "Earlier run"} · Started {formatDate(item.startedAt)} ·{" "}
                  {item.finishedAt ? `Finished ${formatDate(item.finishedAt)}` : "In progress"}
                </p>
                {item.scheduledFor && (
                  <p className="text-kumo-subtle">Scheduled for {formatDate(item.scheduledFor)} · browser time</p>
                )}
                {!!item.steps?.length && (
                  <ol className="grid gap-1">
                    {item.steps.map((step, index) => (
                      <li key={index} className="grid gap-1 rounded-md bg-kumo-elevated p-2">
                        <p>
                          {index + 1}. {actionLabel(step.action)} · {step.state}
                          {step.delaySeconds > 0 && ` · ${step.delaySeconds}s delay`}
                        </p>
                        {step.startedAt && (
                          <span className="text-sm text-kumo-subtle">
                            {formatDate(step.startedAt)}
                            {step.finishedAt && ` → ${formatDate(step.finishedAt)}`}
                          </span>
                        )}
                        {step.error && <span className="wrap-anywhere text-kumo-danger">{step.error}</span>}
                      </li>
                    ))}
                  </ol>
                )}
              </li>
            ))}
          </ul>
        ) : (
          !history.isError && (
            <EmptyState
              inset
              size="sm"
              icon={<HistoryIcon />}
              title="No runs yet"
              description="Runs appear here after the schedule executes."
            />
          )
        )}
      </Modal>
      <Modal
        open={Boolean(editing)}
        dismissible={!savingEditor}
        onOpenChange={(open) => {
          if (!open && !savingEditor) {
            if (dirty) setDiscard(true)
            else close("edit")
          }
        }}
        size="xl"
        title={shownEditing === "new" ? "New schedule" : "Edit schedule"}
        description="Choose when this ordered action sequence should run."
        footer={
          <>
            <ModalClose disabled={savingEditor} />
            <Button variant="primary" form="schedule-form" type="submit" disabled={pauseSave} loading={savingEditor}>
              Save schedule
            </Button>
          </>
        }
      >
        {!server.data && <QueryFeedback query={server} title="Could not load server settings" />}
        {server.isPending && <SectionSkeleton header={false} rows={3} />}
        {editing && dirty && <DraftGuard />}
        {missing && (
          <p role="alert" className="text-sm text-kumo-danger">
            This schedule was deleted elsewhere. Review your draft before closing.
          </p>
        )}
        {latest && occupied(latest) && (
          <p role="status" className="text-sm text-kumo-subtle">
            Editing is paused while this schedule runs.
          </p>
        )}
        {editing && save.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {save.error.message}
          </p>
        )}
        {editing && editorValue && (
          <ScheduleEditor
            customJar={server.data?.kind === "CustomJar"}
            onDirty={setDirty}
            onStale={setEditorStale}
            key={shownEditing === "new" ? "new" : shownEditing?.id}
            initial={editorValue}
            proxy={proxy}
            saving={savingEditor}
            onSave={(value) => !pauseSave && dialog.kind === "edit" && save.mutate({ target: dialog, value })}
          />
        )}
      </Modal>
      <ConfirmDialog
        open={discard}
        onOpenChange={setDiscard}
        title="Discard schedule edits?"
        description="Your changes have not been saved."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={() => {
          setDirty(false)
          close("edit")
        }}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => { if (!open) close("delete") }}
        title={`Delete ${shownDeleting?.name ?? "schedule"}?`}
        description="The schedule and its action sequence are permanently removed."
        confirmLabel="Delete"
        tone="danger"
        disabled={blocked || !!staleDelete}
        closeOnConfirm={false}
        pending={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      >
        {staleDelete && (
          <p role="alert" className="text-sm text-kumo-danger">
            This schedule has changed. Close this review and check the latest settings before deleting it.
          </p>
        )}
        {remove.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {remove.error.message}
          </p>
        )}
      </ConfirmDialog>
    </Page>
  )
}

export function JavaPage() {
  const queryClient = useQueryClient()
  const [customPath, setCustomPath] = useState("")
  const runtimes = useQuery({ queryKey: ["java"], queryFn: api.java })
  const roster = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const rescan = useMutation({
    mutationFn: api.javaScanReport,
    onSuccess: (report) => {
      queryClient.setQueryData(["java"], report.runtimes)
      void queryClient.invalidateQueries({ queryKey: ["server"] })
      toast.success("Java scan complete")
    },
    onError: (error) => toast.error(error.message),
  })
  const manage = useMutation({
    mutationFn: ({ id, remove }: { id: string; remove: boolean }) => (remove ? api.removeJava(id) : api.verifyJava(id)),
    onSuccess: (_, action) => toast.success(action.remove ? "Registration removed" : "Java executable verified"),
    onError: (error) => toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["java"] }),
  })
  const needsJava = roster.data?.filter(
    (s) =>
      s.kind !== "Gate" &&
      s.javaRuntimeId &&
      !runtimes.data?.some((runtime) => runtime.id === s.javaRuntimeId && runtime.available !== false)
  )
  const add = useMutation({
    mutationFn: () => api.addJava(customPath.trim()),
    onSuccess: () => { setCustomPath(""); toast.success("Java runtime added"); void queryClient.invalidateQueries({ queryKey: ["java"] }) },
    onError: (error) => toast.error(error.message),
  })

  return (
    <Page title="Java runtimes" description="Detected from JAVA_HOME, PATH, alternatives, /usr/lib/jvm, and common /opt locations." actions={<Button variant="primary" icon={RefreshIcon} loading={rescan.isPending} onClick={() => rescan.mutate()}>Rescan system</Button>}>
      <QueryFeedback query={runtimes} title="Java runtimes unavailable" />
      <QueryFeedback query={roster} title="Couldn’t check server dependencies" />
      {rescan.data && (
        <p role="status">
          {rescan.data.runtimes.filter((r) => r.available !== false).length} verified · {rescan.data.skipped} failed or
          skipped candidates
        </p>
      )}
      {runtimes.data && needsJava && needsJava.length > 0 && (
        <Section title="Servers with missing Java">
          <ul className="flex flex-wrap gap-3">
            {needsJava.map((s) => (
              <li key={s.id}>
                <Link to={`/servers/${s.id}/runtime`} className="text-kumo-link underline">
                  {s.name} · Select Java
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section
        title="Discovered runtimes"
        description="Every executable is canonicalized and probed with Java’s version properties before use."
        flush
      >
        {!runtimes.data && runtimes.isError ? null : runtimes.isLoading ? (
          <div className="flex flex-col gap-3 p-4">
            {Array.from({ length: 2 }, (_, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        ) : runtimes.data?.length ? (
          <Table className="record-table">
            <Table.Header>
              <Table.Row>
                <th scope="col">Java</th>
                <th scope="col">Vendor</th>
                <th scope="col">Architecture</th>
                <th scope="col">Path</th>
                <th scope="col">Health and usage</th>
                <th scope="col">Actions</th>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {runtimes.data.map((runtime) => (
                <Table.Row key={runtime.id}>
                  <Table.Cell data-field="title">
                    <div className="flex flex-col items-start gap-1">
                      <Badge variant="info">Java {runtime.major}</Badge>
                      <span className="text-xs text-kumo-subtle">{runtime.version}</span>
                    </div>
                  </Table.Cell>
                  <Table.Cell data-label="Vendor">{runtime.vendor}</Table.Cell>
                  <Table.Cell data-label="Architecture">{runtime.architecture}</Table.Cell>
                  <Table.Cell
                    data-label="Path"
                    data-field="wide"
                    className="max-w-xs font-mono text-sm wrap-anywhere whitespace-normal"
                    title={runtime.path}
                  >
                    {runtime.path}
                  </Table.Cell>
                  <Table.Cell data-label="Health and usage" className="whitespace-normal">
                    <Badge variant={runtime.available === false ? "error" : "outline"}>
                      {runtime.available === false ? "Unavailable" : runtime.isCustom ? "Manual" : "System"}
                    </Badge>
                    <p>Last verified {runtime.verifiedAt ? formatDate(runtime.verifiedAt) : "unknown"}</p>
                    <details>
                      <summary className="cursor-pointer">
                        {runtime.serverIds
                          ? `Used by ${formatCount(runtime.serverIds.length, "server")}`
                          : "Server usage unknown"}
                      </summary>
                      {runtime.serverIds?.map((id) => (
                        <Link className="block text-kumo-link underline" key={id} to={`/servers/${id}/runtime`}>
                          {roster.data?.find((s) => s.id === id)?.name ?? id.slice(0, 8)}
                        </Link>
                      ))}
                    </details>
                  </Table.Cell>
                  <Table.Cell data-field="actions">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        disabled={manage.isPending || rescan.isPending}
                        onClick={() => manage.mutate({ id: runtime.id, remove: false })}
                      >
                        Verify
                      </Button>
                      {runtime.isCustom && (
                        <ConfirmDialog
                          trigger={
                            <Button
                              size="sm"
                              variant="secondary-destructive"
                              disabled={runtime.serverIds?.length !== 0 || rescan.isPending || manage.isPending}
                            >
                              Remove
                            </Button>
                          }
                          title="Remove manual registration?"
                          description={`${runtime.path} will remain on disk. System scans may discover it again.`}
                          tone="danger"
                          confirmLabel="Remove registration"
                          onConfirm={() => manage.mutate({ id: runtime.id, remove: true })}
                        />
                      )}
                    </div>
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        ) : (
          <EmptyState
            inset
            icon={<CoffeeIcon />}
            title="No Java installation found"
            description="Install Java on the host, then rescan. MC Panel never invokes sudo or installs Java."
          />
        )}
      </Section>
      <Section title="Add a known Java path" description="The path is still resolved, executed, and validated before it is saved.">
        <form className="flex flex-col gap-3 @xl/section:flex-row @xl/section:items-end" onSubmit={(event) => { event.preventDefault(); if (customPath.trim()) add.mutate() }}>
          <div className="flex-1">
            <Input label="Java executable" className="font-mono" placeholder="/opt/jdk-21/bin/java" value={customPath} onChange={(event) => setCustomPath(event.target.value)} description="Only an exact executable path is accepted. Startup never uses a shell." />
          </div>
          <Button type="submit" className="@xl/section:mb-6" loading={add.isPending} disabled={!customPath.trim()}>Validate and add</Button>
        </form>
      </Section>
    </Page>
  )
}

function inheritedAddress(host: string, port: number) {
  if (!host.trim()) return "Unavailable"
  const name = host.trim().replace(/^\[|\]$/g, "")
  return (name.includes(":") ? `[${name}]` : name) + (port === 25565 ? "" : `:${port}`)
}

function PanelSystemSettings({
  value,
  pending,
  onSave,
}: {
  value: PanelSettingsDto
  pending: boolean
  onSave: (value: PanelSettingsDto, done: () => void) => void
}) {
  const roster = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const draft = useRevisionDraft({ ...value, globalServerHost: value.globalServerHost ?? "" })
  const { value: current, edit: setDraft, stale: conflict } = draft
  const globalServerHost = current.globalServerHost
  const dirty =
    globalServerHost.trim() !== (draft.base.globalServerHost ?? "") ||
    current.keepServersRunningOnPanelStop !== draft.base.keepServersRunningOnPanelStop
  const invalid = /[\s/]/.test(globalServerHost.trim()) || globalServerHost.trim().match(/:/g)?.length === 1
  const affected = roster.data?.filter((s) => !s.advertisedAddressOverride) ?? []
  const overrides = roster.data?.filter((s) => s.advertisedAddressOverride) ?? []
  const running = roster.data?.filter((s) => s.state === "Running").length
  return (
    <Section
      title="Server connectivity and continuity"
      description="The default player address and what happens to servers when the panel stops."
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-3">
          {dirty && (
            <>
              <DraftGuard />
              <span className="text-sm text-kumo-subtle">Unsaved changes</span>
              <Button disabled={pending} onClick={draft.discard}>
                Discard draft
              </Button>
            </>
          )}
          <Button
            variant="primary"
            loading={pending}
            disabled={!dirty || conflict || invalid}
            onClick={() => onSave({ ...current, globalServerHost: globalServerHost.trim() || null }, draft.discard)}
          >
            Save system settings
          </Button>
        </div>
      }
    >
      {conflict && (
        <div role="alert" className="flex flex-col items-start gap-2 text-kumo-warning">
          <p>
            Settings changed elsewhere. The current host is {value.globalServerHost || "unset"} and keeping servers
            running is {value.keepServersRunningOnPanelStop ? "on" : "off"}.
          </p>
          <Button onClick={draft.reapply}>Keep my settings</Button>
        </div>
      )}
      <div className="flex flex-col gap-5">
        <Input
          label="Global server address"
          placeholder="play.example.com or 2001:db8::1"
          value={globalServerHost}
          disabled={pending}
          onChange={(event) => setDraft({ ...current, globalServerHost: event.target.value })}
          description="Hostname or IP only. Each server’s real local port is appended, except 25565. Use a server override for a different external port."
          error={invalid ? "Remove the scheme, spaces, path and port." : undefined}
        />
        <QueryFeedback query={roster} title="Cannot preview affected servers" />
        {roster.data && (
          <details open={dirty && !invalid} className="text-sm">
            <summary className="cursor-pointer">
              {affected.length} {affected.length === 1 ? "inherits" : "inherit"} this host · {overrides.length}{" "}
              {overrides.length === 1 ? "has an override" : "have overrides"}
            </summary>
            <ul className="mt-2 flex flex-col gap-2">
              {[...affected, ...overrides].map((s) => (
                <li key={s.id} className="wrap-anywhere">
                  <Link className="text-kumo-link underline" to={`/servers/${s.id}#connection`}>
                    {s.name}
                  </Link>
                  {" · "}
                  {s.resolvedConnectionAddress || "Unavailable"}
                  {s.advertisedAddressOverride
                    ? " · Override unchanged"
                    : invalid
                      ? " · Invalid host"
                      : ` → ${inheritedAddress(globalServerHost, s.port)}`}
                </li>
              ))}
            </ul>
          </details>
        )}
        <SwitchField
          id="keep-servers-running"
          label="Keep servers running when the panel stops"
          checked={current.keepServersRunningOnPanelStop}
          disabled={pending}
          onCheckedChange={(keep) => setDraft({ ...current, keepServersRunningOnPanelStop: keep })}
          description={`${running ?? "Unknown number of"} running servers. ${current.keepServersRunningOnPanelStop ? "The separate runtime keeps them online through panel restarts." : "A panel shutdown requests a graceful stop for running servers."} This does not change start on boot or crash recovery.`}
        />
      </div>
    </Section>
  )
}

function RecoveryGuide({ version }: { version?: string }) {
  return (
    <details className="rounded-xl bg-kumo-base p-4 ring ring-kumo-line">
      <summary className="cursor-pointer font-medium">
        Maintenance and recovery · MC Panel {version ?? "version unavailable"}
      </summary>
      <ol className="mt-3 flex list-decimal flex-col gap-3 pl-5 text-sm text-kumo-subtle">
        <li>
          Check the version above or in System.{" "}
          <a href="/health/live" target="_blank" rel="noreferrer" className="text-kumo-link underline">
            Liveness
          </a>{" "}
          checks the panel process.{" "}
          <a href="/health/ready" target="_blank" rel="noreferrer" className="text-kumo-link underline">
            Readiness
          </a>{" "}
          checks whether the panel can serve requests. Review Activity for runtime incidents. Server continuity depends
          on the setting in System.
        </li>
        <li>
          Keep a panel backup and a separate instance export off the host. Include Gate and its backends together. Treat
          all archives as private. Verify each download against its recorded SHA-256.
        </li>
        <li>
          Test recovery on a clean, isolated host with a compatible release and Java. With the panel stopped, restore
          the bundle into unused data and config directories, then import the instance export. Follow the release’s
          production recovery guide.
        </li>
        <li>
          Review paths and ownership. Verify readiness, Java, worlds, proxy routes and sign-in before enabling start on
          boot, schedules or crash recovery. Create fresh verified copies afterwards.
        </li>
      </ol>
    </details>
  )
}

const settingsTabs = [
  { value: "system", label: "System" },
  { value: "backups", label: "Backups" },
  { value: "appearance", label: "Appearance" },
  { value: "icons", label: "Icons" },
  { value: "account", label: "Account" },
]

export function PanelSettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedTab = settingsTabs.some((tab) => tab.value === searchParams.get("tab"))
    ? searchParams.get("tab")!
    : "system"
  const { theme, setTheme, shortcut, setShortcut } = useTheme()
  const auth = useQuery({ queryKey: ["auth-status"], queryFn: api.authStatus })
  const info = useQuery({ queryKey: ["system-info"], queryFn: api.systemInfo })
  const settings = useQuery({ queryKey: ["panel-settings"], queryFn: api.panelSettings })
  const queryClient = useQueryClient()
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const change = useMutation({
    mutationFn: () => api.changePassword({ currentPassword, newPassword }),
    onSuccess: () => { setCurrentPassword(""); setNewPassword(""); setConfirmPassword(""); toast.success("Password changed") },
    onError: (error) => toast.error(error.message),
  })
  const mismatch = Boolean(confirmPassword && confirmPassword !== newPassword)
  const validPassword = newPassword.length >= 12 && newPassword.length <= 256 && newPassword === confirmPassword
  const saveSettings = useMutation({
    mutationFn: api.savePanelSettings,
    onSuccess: (value) => {
      queryClient.setQueryData(["panel-settings"], value)
      for (const key of ["servers", "server", "gate"]) void queryClient.invalidateQueries({ queryKey: [key] })
      toast.success("Panel system settings saved")
    },
    onError: (error) => {
      toast.error(error.message)
      void settings.refetch()
    },
  })

  return (
    <Page
      title="Panel settings"
      description="System settings, panel backups, appearance, and your administrator account."
    >
      <Tabs
        variant="underline"
        value={selectedTab}
        onValueChange={(value) => setSearchParams({ tab: value })}
        tabs={settingsTabs}
      />
      <div
        role="tabpanel"
        aria-label={settingsTabs.find((tab) => tab.value === selectedTab)?.label}
        className="flex flex-col gap-6"
      >
        {selectedTab === "system" && (
          <>
            <QueryFeedback query={info} title="Host details unavailable" />
            <QueryFeedback query={settings} title="Panel settings unavailable" />
            <Section title="MC Panel" description="Read-only installation details for this host.">
              {info.isLoading ? (
                <Skeleton className="h-24" />
              ) : (
                info.data && (
                  <DetailList
                    items={[
                      { label: "Version", value: info.data.version },
                      {
                        label: "Memory allocation ceiling",
                        value: `${(info.data.memoryAllocationLimitBytes / 1024 ** 3).toFixed(1)} GiB`,
                      },
                      { label: "Data directory", value: info.data.dataDirectory, mono: true },
                      { label: "Instances directory", value: info.data.instancesDirectory, mono: true },
                    ]}
                  />
                )
              )}
            </Section>
            {settings.isLoading ? (
              <SectionSkeleton rows={3} />
            ) : (
              settings.data && (
                <PanelSystemSettings
                  value={settings.data}
                  pending={saveSettings.isPending}
                  onSave={(value, done) => saveSettings.mutate(value, { onSuccess: done })}
                />
              )
            )}
          </>
        )}
        {selectedTab === "backups" && (
          <div className="grid gap-x-4 gap-y-6 @5xl:grid-cols-2">
            <PanelBackups />
            <InstanceExports />
          </div>
        )}
        {selectedTab === "backups" && <RecoveryCoverage />}
        {(selectedTab === "system" || selectedTab === "backups") && <RecoveryGuide version={info.data?.version} />}
        {selectedTab === "appearance" && (
          <Section title="Appearance" description="Stored locally in this browser.">
            <SwitchField
              id="theme-shortcut"
              label="Enable D shortcut"
              description="Press D outside text inputs to switch between light and dark."
              checked={shortcut}
              onCheckedChange={setShortcut}
            />
            <div className="flex flex-col gap-2">
              <Label>Theme</Label>
              <SegmentedControl
                aria-label="Theme"
                value={theme}
                onValueChange={(values) => values[0] && setTheme(values[0])}
                options={[
                  { value: "system", label: "System", icon: <DeviceDesktopIcon size={18} /> },
                  { value: "light", label: "Light", icon: <SunIcon size={18} /> },
                  { value: "dark", label: "Dark", icon: <MoonIcon size={18} /> },
                ]}
              />
            </div>
          </Section>
        )}
        {selectedTab === "icons" && (
          <Section
            title="Icon library"
            description="Upload, review, and remove reusable server icons without opening a server."
          >
            <PanelIconExplorer />
          </Section>
        )}
        {selectedTab === "account" && <QueryFeedback query={auth} title="Account unavailable" />}
        {selectedTab === "account" && (
          <Section
            title={auth.data?.admin?.username ?? "Administrator"}
            description="MC Panel supports a single local administrator."
          >
            <form
              className="flex max-w-md flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                if (validPassword) change.mutate()
              }}
            >
              <PasswordInput
                label="Current password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
              <PasswordInput
                label="New password"
                autoComplete="new-password"
                minLength={12}
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                description="Use 12–256 characters."
                error={newPassword.length > 256 ? "Use at most 256 characters." : undefined}
              />
              <PasswordInput
                label="Confirm new password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                error={mismatch ? "The passwords do not match." : undefined}
              />
              <Button
                type="submit"
                variant="primary"
                className="self-start"
                loading={change.isPending}
                disabled={!currentPassword || !validPassword}
              >
                Change password
              </Button>
            </form>
          </Section>
        )}
      </div>
    </Page>
  )
}
