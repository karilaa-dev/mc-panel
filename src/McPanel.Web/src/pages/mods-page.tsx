import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"
import { Navigate, useParams } from "react-router-dom"
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { Badge, Banner, Button, LinkButton, Table, Tabs, cn } from "@cloudflare/kumo"
import { AlertTriangleFilledIcon, ArrowUpIcon, CubeIcon, FolderIcon, ListCheckIcon, PackageIcon, RefreshIcon, UploadIcon } from "@/components/icons"
import { ApiError, api, isReplacePrompt } from "@/lib/api"
import type { ExtensionReplacementDto, ExtensionUpdateSeenDto, ExtensionUpdatesDto, JobDto, ModFileDto, ModParseStatus, ServerKind, ServerSummaryDto } from "@/lib/contracts"
import {
  applyUpdatesKey, previewUpdateReplacements, trackUpdateJobs, unobservedMessage,
  type UpdateOutcome, type UpdateReplacement, type UpdateTarget,
} from "@/lib/extension-update-jobs"
import { toast } from "@/lib/toast"
import { useBelowWidth } from "@/hooks/use-mobile"
import { useRetained } from "@/hooks/use-retained"
import { usePluginFileInstall } from "@/hooks/use-plugin-file-install"
import { canEditServer } from "@/lib/server-lifecycle"
import { HintButton } from "@/components/controls"
import { EmptyState, ErrorBanner, SectionSkeleton, Skeleton } from "@/components/feedback"
import { ConfirmDialog, Sheet } from "@/components/modal"
import { ModrinthBrowser } from "@/components/modrinth-browser"
import { ExtensionReplaceDialog, ExtensionUpdatesReplaceDialog } from "@/components/extension-replace-dialog"
import { ExtensionIcon } from "@/components/extension-icon"
import { Page } from "@/components/page"
import { DetailList, Section } from "@/components/section"

const moddedKinds = new Set<ServerKind>(["Fabric", "Forge", "NeoForge"])
type ExtensionKind = "mod" | "plugin"

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

function StatusBadge({ status }: { status: ModParseStatus }) {
  if (status === "Invalid") return <Badge variant="error">{status}</Badge>
  if (status === "Parsed") return <Badge variant="success">{status}</Badge>
  return <Badge variant="warning">{status}</Badge>
}

function primaryName(file: ModFileDto) {
  const primary = file.mods[0]
  const name = primary?.name || primary?.id || file.fileName
  return file.mods.length > 1 ? `${name} (+${file.mods.length - 1})` : name
}

function primaryVersion(file: ModFileDto) {
  return file.mods[0]?.version || "—"
}

/** The query the sidebar indicator and the inventory share. */
const extensionUpdatesKey = (serverId: string) => ["extension-updates", serverId] as const

function dateTime(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

/** What the panel knows about this file on Modrinth, in words. */
function modrinthSummary(file: ModFileDto) {
  const identity = file.modrinth
  if (!identity) return undefined
  if (identity.status === "Pending") return "Not identified yet"
  if (identity.status === "Unlisted") return "Not found on Modrinth"
  const installed = identity.versionNumber ?? "Unknown version"
  if (identity.update) return `${installed} installed · ${identity.update.versionNumber} available`
  return identity.checkedAt ? `${installed} · up to date` : `${installed} · not checked yet`
}

type UpdateAction = {
  apply: (file: ModFileDto) => void
  /** Files whose update is being applied, one by itself or several from Update all. */
  applying: ReadonlySet<string>
  disabled: boolean
  hint?: string
}

function updateTarget(file: ModFileDto): UpdateTarget | undefined {
  const update = file.modrinth?.update
  const installedVersionId = file.modrinth?.versionId
  if (!update || !installedVersionId) return undefined
  return {
    fileName: file.fileName,
    name: primaryName(file),
    installed: file.modrinth?.versionNumber ?? primaryVersion(file),
    installedVersionId,
    versionId: update.versionId,
    versionNumber: update.versionNumber,
  }
}

const updateRequest = ({ fileName, versionId, installedVersionId, replace }: UpdateTarget) => ({ fileName, versionId, installedVersionId, replace })

/** Files whose outcome is not a success, kept on the page after the toast is gone. */
type UpdateReport = { total: number; updated: number; problems: Extract<UpdateOutcome, { message: string }>[] }
const updateReportKey = (serverId: string, kind: ExtensionKind) => ["extension-update-report", serverId, kind] as const

/**
 * The confirmation's list: each name with its installed and offered versions, in the order the list
 * showed them. It scrolls inside the dialog, so the title and actions stay in view for any length.
 */
function UpdateTargetList({ targets }: { targets: UpdateTarget[] }) {
  // Focusable, so a keyboard can scroll it. Positioned, so its visually hidden text scrolls with it
  // instead of stretching the dialog's own scroll area.
  return <ul aria-label="Updates to apply" tabIndex={0} className="relative flex min-h-0 shrink flex-col divide-y divide-kumo-hairline overflow-y-auto overscroll-contain rounded-lg ring ring-kumo-hairline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand">
    {targets.map((target) => <li key={target.fileName} data-update-target={target.fileName} className="flex min-w-0 flex-col gap-0.5 px-3 py-2">
      <span className="min-w-0 truncate font-medium text-kumo-default" title={target.name}>{target.name}</span>
      <span className="text-sm text-kumo-subtle tabular-nums [overflow-wrap:anywhere]">
        {target.installed}<span aria-hidden="true"> → </span><span className="sr-only"> to </span>{target.versionNumber}
      </span>
    </li>)}
  </ul>
}

function restartNoteFor(queryClient: QueryClient, serverId: string, count: number) {
  return count > 0 && queryClient.getQueryData<ServerSummaryDto>(["server", serverId])?.state === "Running"
    ? `Restart the server to load ${count === 1 ? "it" : "them"}.`
    : undefined
}

// Row selection listens for clicks and Enter/Space; an action inside the row must not also select it.
const keepInside = {
  onClick: (event: MouseEvent) => event.stopPropagation(),
  onKeyDown: (event: KeyboardEvent) => event.stopPropagation(),
}

/**
 * The available version beside the installed one, with the action that applies it. In a row it is
 * one compact button naming the target version, on the installed version's line, so a row with an
 * update is exactly as tall as one without.
 */
function UpdateControl({ file, action, layout = "row" }: { file: ModFileDto; action: UpdateAction; layout?: "row" | "details" }) {
  const update = file.modrinth?.update
  if (!update) return null
  const name = primaryName(file)
  const applying = action.applying.has(file.fileName)
  const label = `Update ${name} to ${update.versionNumber}`
  if (layout === "row") return <span className="flex min-w-0 shrink items-center" {...keepInside}>
    <HintButton
      size="sm"
      variant="secondary"
      icon={ArrowUpIcon}
      loading={applying}
      disabled={action.disabled || action.applying.size > 0}
      hint={action.hint ?? `${update.seen ? "" : "New · "}${update.versionNumber} available`}
      aria-label={label}
      data-update-unseen={update.seen ? undefined : ""}
      onClick={() => action.apply(file)}
      className={cn("max-w-full min-w-0", !update.seen && "ring-kumo-brand/60 text-kumo-link")}
    >
      <span className="min-w-0 truncate">{update.versionNumber}</span>
      {!update.seen && <span className="size-1.5 shrink-0 rounded-full bg-kumo-brand" aria-hidden="true" />}
    </HintButton>
  </span>
  return <span className="flex flex-wrap items-center gap-2" {...keepInside}>
    <HintButton
      size="sm"
      variant="primary"
      icon={ArrowUpIcon}
      loading={applying}
      disabled={action.disabled || action.applying.size > 0}
      hint={action.hint}
      aria-label={label}
      onClick={() => action.apply(file)}
    >Update</HintButton>
  </span>
}

/** The selected file's icon beside its name, at the size dialogs use. */
function DetailsTitle({ serverId, file, kind }: { serverId: string; file: ModFileDto; kind: ExtensionKind }) {
  return <span className="flex min-w-0 items-center gap-3">
    <ExtensionIcon serverId={serverId} file={file} kind={kind} size="md" />
    <span className="min-w-0 [overflow-wrap:anywhere]">{primaryName(file)}</span>
  </span>
}

/** A file name on one line; the full name stays in the title and under Source file. */
function FileNameLine({ fileName }: { fileName: string }) {
  return <span data-file-name className="block min-w-0 truncate" title={fileName}>{fileName}</span>
}

function DetailsContent({ file, kind, action }: { file: ModFileDto; kind: ExtensionKind; action: UpdateAction }) {
  const title = kind === "plugin" ? "Plugin" : "Mod"
  const modrinth = modrinthSummary(file)
  return <div className="flex flex-col gap-5">
    <DetailList items={[
      { label: "Source file", value: file.fileName, mono: true },
      { label: "File size", value: fileSize(file.size) },
      { label: "Metadata", value: file.metadataFormat ?? "Not recognized" },
      { label: "License", value: file.license || "Not specified" },
      ...(modrinth ? [{ label: "Modrinth", value: <span className="flex flex-col items-start gap-2"><span>{modrinth}</span><UpdateControl file={file} action={action} layout="details" /></span> }] : []),
    ]} />
    {file.message && <Banner variant={file.status === "Invalid" ? "error" : "alert"} icon={<AlertTriangleFilledIcon />} title={`${file.status} metadata`} description={file.message} />}
    {file.mods.map((declaration, index) => <section key={`${declaration.id ?? kind}-${index}`} aria-labelledby={`${kind}-declaration-${index}`} className="flex flex-col gap-3 border-t border-kumo-hairline pt-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <h3 id={`${kind}-declaration-${index}`} className="font-semibold text-kumo-default">{declaration.name || declaration.id || `${title} ${index + 1}`}</h3>
        {declaration.version && <Badge variant="outline">{declaration.version}</Badge>}
      </div>
      <DetailList className="@md:grid-cols-1" items={[
        { label: `${title} ID`, value: declaration.id || "Not specified", mono: true },
        { label: "Authors", value: declaration.authors.length ? declaration.authors.join(", ") : "Not specified" },
        { label: "Description", value: <span className="font-normal whitespace-pre-wrap text-kumo-subtle">{declaration.description || "No description provided."}</span> },
      ]} />
    </section>)}
  </div>
}

/** Fixed Plugins page actions: upload a local JAR and reach Files, where a JAR can be copied in with Install plugin. */
function PluginSources({ serverId, canModify, modifyHint }: { serverId: string; canModify: boolean; modifyHint?: string }) {
  const uploadRef = useRef<HTMLInputElement>(null)
  const install = usePluginFileInstall(serverId)
  return <>
    <input
      ref={uploadRef}
      className="sr-only"
      type="file"
      accept=".jar,application/java-archive"
      tabIndex={-1}
      aria-hidden="true"
      data-testid="plugin-jar-input"
      disabled={!canModify}
      onChange={(event) => {
        const file = event.target.files?.[0]
        if (file) install.mutate({ kind: "upload", file })
        event.target.value = ""
      }}
    />
    <LinkButton href={`/servers/${serverId}/files`} variant="secondary" icon={FolderIcon}>Open Files</LinkButton>
    <HintButton variant="primary" icon={UploadIcon} loading={install.isPending} disabled={!canModify || install.isPending} hint={modifyHint} onClick={() => uploadRef.current?.click()}>Upload plugin JAR</HintButton>
    <ExtensionReplaceDialog kind="plugin" replacements={install.pendingReplacement} pending={install.isPending} onConfirm={install.confirmReplacement} onCancel={install.cancelReplacement} />
  </>
}

function ChangesTab({ serverId }: { serverId: string }) {
  const changes = useQuery({ queryKey: ["modpack-changes", serverId], queryFn: () => api.modpackChanges(serverId) })
  if (changes.isLoading) return <SectionSkeleton rows={3} />
  if (changes.isError) return <ErrorBanner title="Could not scan changes" description={changes.error.message} onRetry={() => void changes.refetch()} />
  const data = changes.data!
  return <div className="flex flex-col gap-6">
    <Section
      title={data.modpack ? `${data.modpack.name} ${data.modpack.version}` : "Modpack changes"}
      description={data.message ?? `Compared with the original installation at ${new Date(data.scannedAt).toLocaleString()}.`}
      actions={<Button size="sm" icon={RefreshIcon} loading={changes.isFetching} onClick={() => void changes.refetch()}>Rescan</Button>}
    >
      <div className="flex flex-wrap gap-2"><Badge variant="warning">{data.modified} modified</Badge><Badge variant="error">{data.removed} removed</Badge><Badge variant="info">{data.added} added mods</Badge></div>
    </Section>
    {data.changes.length
      ? <Section title="Changed files" description="Only pack-owned changes and added top-level mod JARs are listed." flush>
        <Table className="record-table">
          <Table.Header><Table.Row><th scope="col">Status</th><th scope="col">Path</th><th scope="col">Original size</th><th scope="col">Current size</th></Table.Row></Table.Header>
          <Table.Body>{data.changes.map((change) => <Table.Row key={`${change.status}-${change.path}`}>
            <Table.Cell data-field="status"><Badge variant={change.status === "Modified" ? "warning" : change.status === "Added" ? "info" : "error"}>{change.status}</Badge></Table.Cell>
            <Table.Cell data-label="Path" data-field="title" className="font-mono text-xs">{change.path}</Table.Cell>
            <Table.Cell data-label="Original size" className="whitespace-nowrap tabular-nums">{change.expectedSize == null ? "—" : fileSize(change.expectedSize)}</Table.Cell>
            <Table.Cell data-label="Current size" className="whitespace-nowrap tabular-nums">{change.currentSize == null ? "—" : fileSize(change.currentSize)}</Table.Cell>
          </Table.Row>)}</Table.Body>
        </Table>
      </Section>
      : !data.message && <EmptyState icon={<PackageIcon />} title="No modpack changes" description="Every tracked file still matches the initial installation." />}
  </div>
}

function ExtensionsPage({ kind }: { kind: ExtensionKind }) {
  const { serverId = "" } = useParams()
  const queryClient = useQueryClient()
  const showDetailsInSheet = useBelowWidth(1024)
  const [tab, setTab] = useState("installed")
  const [selection, setSelection] = useState<{ fileName?: string; inventory?: ModFileDto[] }>({})
  const [sheetOpen, setSheetOpen] = useState(false)
  const server = useQuery({ queryKey: ["server", serverId], queryFn: () => api.server(serverId) })
  const supportsMods = server.data ? moddedKinds.has(server.data.kind) : false
  const supportsPlugins = server.data?.kind === "Paper" || server.data?.kind === "Velocity"
  const supported = kind === "plugin" ? supportsPlugins : supportsMods || Boolean(server.data?.modpack)
  const canBrowse = kind === "plugin" ? supportsPlugins : supportsMods
  const canModify = canEditServer(server.data?.state)
  const modifyHint = canModify ? undefined : server.data
    ? `Plugins cannot be changed while the server is ${server.data.state.toLowerCase()}.`
    : "Plugin changes are unavailable while the server state loads."
  const plural = kind === "plugin" ? "plugins" : "mods"
  const title = kind === "plugin" ? "Plugins" : "Mods"
  const inventory = useQuery({
    queryKey: [plural, serverId],
    queryFn: async () => {
      const files = await (kind === "plugin" ? api.plugins(serverId) : api.mods(serverId))
      // Reading inventory reconciles local additions and removals, including an empty folder.
      void queryClient.invalidateQueries({ queryKey: extensionUpdatesKey(serverId) })
      return files
    },
    enabled: kind === "plugin" ? supportsPlugins : supportsMods,
  })
  if (inventory.data !== selection.inventory) {
    setSelection({
      inventory: inventory.data,
      fileName: inventory.data?.some((file) => file.fileName === selection.fileName) ? selection.fileName : undefined,
    })
  }
  const updates = useQuery({
    queryKey: extensionUpdatesKey(serverId),
    queryFn: () => api.extensionUpdates(serverId),
    enabled: kind === "plugin" ? supportsPlugins : supportsMods,
  })
  const storeUpdates = (summary: ExtensionUpdatesDto) => queryClient.setQueryData(extensionUpdatesKey(serverId), summary)
  // Opening the list reads the updates it shows: the sidebar indicator clears, while each row keeps
  // its "new" mark for this visit because the inventory is not fetched again. Only the displayed
  // file and version pairs are marked, so an update found after this list loaded stays unread.
  const { mutate: markSeen } = useMutation({
    mutationFn: (shown: ExtensionUpdateSeenDto[]) => api.markExtensionUpdatesSeen(serverId, shown),
    onSuccess: storeUpdates,
  })
  const unseenKey = JSON.stringify(inventory.data
    ?.flatMap((file) => file.modrinth?.update && !file.modrinth.update.seen ? [{ fileName: file.fileName, versionId: file.modrinth.update.versionId }] : [])
    ?? [])
  useEffect(() => {
    const shown = JSON.parse(unseenKey) as ExtensionUpdateSeenDto[]
    if (tab === "installed" && shown.length) markSeen(shown)
  }, [tab, unseenKey, markSeen])
  const check = useMutation({
    mutationFn: () => api.checkExtensionUpdates(serverId),
    onSuccess: (summary) => {
      storeUpdates(summary)
      void inventory.refetch()
      toast.success(summary.available
        ? `${summary.available} ${summary.available === 1 ? "update" : "updates"} available`
        : `All ${plural} from Modrinth are up to date`)
    },
    onError: (error) => toast.error(error.message),
  })
  const applyKey = applyUpdatesKey(serverId, kind)
  // Updates in flight for this server's mods or plugins, from any mount of this page: a page left
  // and reopened mid-update keeps them disabled instead of offering them again.
  const applying: ReadonlySet<string> = new Set(useMutationState({
    filters: { mutationKey: applyKey, status: "pending" },
    // A single update's variables are its target list; Update all's carry the list as `targets`.
    select: (mutation) => {
      const variables = mutation.state.variables as UpdateTarget[] | { targets: UpdateTarget[] } | undefined
      return (Array.isArray(variables) ? variables : variables?.targets ?? []).map((target) => target.fileName)
    },
  }).flat())
  const report = useQuery({
    queryKey: updateReportKey(serverId, kind),
    queryFn: () => null as UpdateReport | null,
    enabled: false,
    staleTime: Infinity,
  }).data
  const dismissReport = () => queryClient.setQueryData(updateReportKey(serverId, kind), null)
  const refreshInventory = () => {
    void queryClient.invalidateQueries({ queryKey: [plural, serverId] })
    void queryClient.invalidateQueries({ queryKey: extensionUpdatesKey(serverId) })
  }
  // A large batch refreshes the inventory at most every few seconds while it runs, and once at the end.
  const throttledRefresh = () => {
    let last = 0
    return () => {
      if (Date.now() - last < 5_000) return
      last = Date.now()
      refreshInventory()
    }
  }
  const invalidateServer = () => {
    refreshInventory()
    void queryClient.invalidateQueries({ queryKey: ["files", serverId] })
    void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
    void queryClient.invalidateQueries({ queryKey: ["servers"] })
  }
  // The callbacks can run after this page unmounted, so they read the server from the cache.
  const restartNote = (count: number) => restartNoteFor(queryClient, serverId, count)
  // Single and bulk updates share one mutation key; each handler also checks it synchronously, so
  // two activations in the same tick cannot both start.
  const inFlight = () => queryClient.isMutating({ mutationKey: applyKey }) > 0
  // A single update reports a preview that cannot be read, as it did before batching existed.
  const previewUpdateReplacementsStrict = async (target: UpdateTarget): Promise<UpdateReplacement[]> => {
    const preview = await api.previewExtensionUpdate(serverId, kind, updateRequest(target))
    return preview.replacements?.length ? [{ target, replacements: preview.replacements }] : []
  }
  // An update that would also replace other installed files (another copy of the plugin, or a
  // dependency at another version) waits for the administrator to confirm or cancel. `retry` marks
  // one the queued job found while it ran (an earlier change created it), so confirming retries it.
  type PendingReplacement = { target: UpdateTarget; replacements: ExtensionReplacementDto[]; retry?: boolean }
  const [pendingReplacement, setPendingReplacement] = useState<PendingReplacement>()
  const apply = useMutation({
    mutationKey: applyKey,
    mutationFn: async ([target]: UpdateTarget[]): Promise<UpdateOutcome | PendingReplacement> => {
      if (!target.replace) {
        const [found] = await previewUpdateReplacementsStrict(target)
        if (found) return found
      }
      const job = await api.applyExtensionUpdate(serverId, kind, updateRequest(target))
      const outcome = (await trackUpdateJobs([{ target, job }])).get(target.fileName)!
      if (outcome.status === "failed" && isReplacePrompt(outcome.message)) {
        // The job stopped before changing anything; ask again with what is installed now.
        const [found] = await previewUpdateReplacements(serverId, kind, [target])
        if (found) return { ...found, retry: true }
      }
      return outcome
    },
    onSuccess: (outcome) => {
      if ("replacements" in outcome) {
        setPendingReplacement(outcome)
        return
      }
      const { name, versionNumber } = outcome.target
      if (outcome.status === "completed") toast.success(`${name} updated to ${versionNumber}`, { description: restartNote(1) })
      else if (outcome.status === "unknown") toast.warning(`${name} may still be updating`, { description: outcome.message })
      else toast.error(outcome.message)
    },
    onError: (error) => toast.error(error.message),
    onSettled: invalidateServer,
  })
  // Update all sends the snapshot the confirmation displayed, never what a later refresh found, in
  // one request. The server admits every file before replying and keeps admitting if the browser
  // goes away, then runs the jobs one after another.
  const [confirming, setConfirming] = useState<UpdateTarget[]>()
  const confirmed = useRetained(confirming)
  const bulkPending = useIsMutating({ mutationKey: applyKey, predicate: (mutation) => mutation.options.meta?.bulk === true }) > 0
  // Updates of an Update all that would also replace other installed files wait here, each with
  // its own files. Before queuing (`retry` false) the administrator can replace and update all,
  // update only the others, or cancel and queue nothing. After the batch ran (`retry` true) only
  // the updates whose jobs stopped for an unconfirmed replacement are offered again; `base` is the
  // report they merge into.
  type BulkReplacement = { targets: UpdateTarget[]; entries: UpdateReplacement[]; retry: boolean; base?: UpdateReport }
  const [bulkReplacement, setBulkReplacement] = useState<BulkReplacement>()
  type BulkRequest = { targets: UpdateTarget[]; previewed?: boolean; base?: UpdateReport }
  type BulkResult = { confirm: BulkReplacement } | { report: UpdateReport; retry: UpdateReplacement[] }
  const applyAll = useMutation({
    mutationKey: applyKey,
    meta: { bulk: true },
    mutationFn: async ({ targets, previewed = false, base }: BulkRequest): Promise<BulkResult> => {
      if (!previewed) {
        const entries = await previewUpdateReplacements(serverId, kind, targets)
        if (entries.length) return { confirm: { targets, entries, retry: false } }
      }
      let results
      try {
        ({ results } = await api.applyExtensionUpdates(serverId, kind, targets.map(updateRequest)))
      } catch (error) {
        // Without a reply the snapshot may have been admitted; only a rejection says it was not.
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error
        throw new Error("The panel did not confirm which updates were queued. Check Activity before trying again.", { cause: error })
      }
      const problems: UpdateReport["problems"] = []
      const queued: { target: UpdateTarget; job: JobDto }[] = []
      results.forEach((result, index) => {
        const target = targets[index]
        if (result.job) queued.push({ target, job: result.job })
        else problems.push({ target, status: "failed", message: result.error?.message ?? "The update was not queued." })
      })
      const outcomes = await trackUpdateJobs(queued, { onProgress: throttledRefresh() })
      for (const { target } of queued) {
        const outcome = outcomes.get(target.fileName) ?? { target, status: "unknown" as const, message: unobservedMessage }
        if (outcome.status !== "completed") problems.push(outcome)
      }
      const order = new Map(targets.map((target, index) => [target.fileName, index]))
      problems.sort((a, b) => order.get(a.target.fileName)! - order.get(b.target.fileName)!)
      // A job that stopped for a replacement nobody confirmed changed nothing; offer just those again.
      const conflicted = problems.flatMap((problem) => problem.status === "failed" && isReplacePrompt(problem.message) ? [problem.target] : [])
      const retry = conflicted.length ? await previewUpdateReplacements(serverId, kind, conflicted) : []
      let report: UpdateReport = { total: targets.length, updated: targets.length - problems.length, problems }
      if (base) {
        // A retry reports into the batch it came from.
        const retried = new Set(targets.map((target) => target.fileName))
        report = {
          total: base.total,
          updated: base.updated + report.updated,
          problems: [...base.problems.filter((problem) => !retried.has(problem.target.fileName)), ...problems],
        }
      }
      return { report, retry }
    },
    onSuccess: (outcome) => {
      if ("confirm" in outcome) {
        setBulkReplacement(outcome.confirm)
        return
      }
      const { report: result, retry } = outcome
      if (retry.length) setBulkReplacement({ targets: retry.map((entry) => entry.target), entries: retry, retry: true, base: result })
      const noun = (count: number) => `${count} ${count === 1 ? kind : plural}`
      const restart = restartNote(result.updated)
      if (!result.problems.length) {
        dismissReport()
        toast.success(`${noun(result.updated)} updated`, { description: restart })
        return
      }
      // The toast stays short; each file's reason stays listed on the page until dismissed.
      queryClient.setQueryData(updateReportKey(serverId, kind), result)
      const unconfirmed = unknownSummary(result)
      if (unconfirmed) {
        toast.warning(unconfirmed, { description: ["Check Activity for unconfirmed updates.", restart].filter(Boolean).join(" ") })
        return
      }
      const description = [`${result.problems.length} not updated; see the list on this page.`, restart].filter(Boolean).join(" ")
      if (result.updated) toast.warning(`${result.updated} of ${noun(result.total)} updated`, { description })
      else toast.error(`No ${plural} were updated`, { description })
    },
    onError: (error) => toast.error(error.message),
    onSettled: invalidateServer,
  })
  const busy = applying.size > 0 || apply.isPending || applyAll.isPending
  const modifyBlockedHint = canModify ? undefined : server.data
    ? `${title} cannot be changed while the server is ${server.data.state.toLowerCase()}.`
    : `${title} changes are unavailable while the server state loads.`
  const busyHint = applying.size > 1 ? `${applying.size} updates are being applied.` : "An update is being applied."
  const updateAction: UpdateAction = {
    apply: (file) => {
      const target = updateTarget(file)
      if (!target || inFlight()) return
      if (!canModify) {
        toast.error(modifyBlockedHint ?? `${title} cannot be changed right now.`)
        return
      }
      apply.mutate([target])
    },
    applying,
    disabled: !canModify,
    hint: modifyBlockedHint ?? (busy ? busyHint : undefined),
  }
  const available = inventory.data?.flatMap((file) => updateTarget(file) ?? []) ?? []
  const updateAllHint = modifyBlockedHint
    ?? (busy ? busyHint : available.length ? `${available.length} ${available.length === 1 ? "update" : "updates"} available` : "No updates available")
  function confirmUpdateAll() {
    if (!confirming?.length || inFlight()) return
    // The server may have changed state while the confirmation was open.
    if (!canModify) {
      toast.error(modifyBlockedHint ?? `${title} cannot be changed right now.`)
      return
    }
    applyAll.mutate({ targets: confirming })
  }
  function continueBulk(targets: UpdateTarget[], base?: UpdateReport) {
    setBulkReplacement(undefined)
    if (!targets.length || inFlight()) return
    if (!canModify) {
      toast.error(modifyBlockedHint ?? `${title} cannot be changed right now.`)
      return
    }
    applyAll.mutate({ targets, previewed: true, base })
  }
  const checkedAt = updates.data?.checkedAt
  const updatesLine = updates.data?.pending
    ? ` ${updates.data.pending} ${updates.data.pending === 1 ? "file awaits" : "files await"} Modrinth lookup.`
    : checkedAt ? ` Modrinth updates checked ${dateTime(checkedAt)}.` : ""
  const selectedFile = selection.fileName
  const selected = inventory.data?.find((file) => file.fileName === selectedFile)
  const sheetFile = useRetained(selected)

  if (server.data && !supported) return <Navigate to={`/servers/${serverId}`} replace />

  function select(file: ModFileDto) {
    setSelection({ inventory: inventory.data, fileName: file.fileName })
    if (showDetailsInSheet) setSheetOpen(true)
  }

  const list = inventory.isLoading || server.isLoading
    ? <Section title={`Installed ${plural}`} description={`Reading metadata from the ${plural} directory.`}><SectionRows /></Section>
    : inventory.isError
      ? <ErrorBanner title={`Could not read ${plural}`} description={inventory.error instanceof Error ? inventory.error.message : `The ${kind} inventory is unavailable.`} onRetry={() => void inventory.refetch()} />
      : inventory.data?.length
        ? <Section
          title={`Installed ${plural}`}
          description={`${inventory.data.length} ${kind} ${inventory.data.length === 1 ? "file" : "files"} found. Select one to inspect its metadata.${updatesLine}`}
          actions={<>
            <Button size="sm" variant="ghost" icon={ListCheckIcon} loading={check.isPending} onClick={() => check.mutate()}>Check for updates</Button>
            {/* Always present, so the actions never shift; it is disabled until there is something to apply. */}
            <HintButton
              size="sm"
              variant="secondary"
              icon={ArrowUpIcon}
              loading={bulkPending}
              disabled={!canModify || busy || !available.length}
              hint={updateAllHint}
              onClick={() => setConfirming(available)}
            >Update all</HintButton>
            <Button size="sm" variant="ghost" icon={RefreshIcon} loading={inventory.isFetching && !check.isPending} onClick={() => void inventory.refetch()}>Refresh</Button>
          </>}
          flush
        >
          {/* Fixed column shares let long names, file names and versions truncate instead of widening the table. */}
          <Table className="record-table table-fixed">
            <Table.Header><Table.Row><th scope="col" className="w-[32%]">{kind === "plugin" ? "Plugin" : "Mod"}</th><th scope="col" className="w-[25%]">File name</th><th scope="col" className="w-[29%]">Version</th><th scope="col" className="w-[14%]">File size</th></Table.Row></Table.Header>
            <Table.Body>{inventory.data.map((file) => {
              const active = selectedFile === file.fileName
              return <Table.Row
                key={file.fileName}
                tabIndex={0}
                aria-selected={active}
                variant={active ? "selected" : "default"}
                className="cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-inset"
                onClick={() => select(file)}
                onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(file) } }}
              >
                {/* Every cell holds one line inside a fixed 32px band, so rows keep one height with or without an update. */}
                <Table.Cell data-field="title" className="font-medium">
                  <span data-row-band className="flex h-8 min-w-0 items-center gap-3">
                    <ExtensionIcon serverId={serverId} file={file} kind={kind} />
                    <span className="min-w-0 truncate" title={primaryName(file)}>{primaryName(file)}</span>
                    {file.status !== "Parsed" && <span className="shrink-0"><StatusBadge status={file.status} /></span>}
                  </span>
                </Table.Cell>
                {/* The inner span truncates: in the stacked layout the cell itself wraps, so it cannot. */}
                <Table.Cell data-label="File name" data-field="wide" className="font-mono text-xs text-kumo-subtle" title={file.fileName}><span data-file-name className="block min-w-0 truncate">{file.fileName}</span></Table.Cell>
                <Table.Cell data-label="Version" data-field="wide">
                  <span data-row-band className="flex h-8 min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate" title={primaryVersion(file)}>{primaryVersion(file)}</span>
                    <UpdateControl file={file} action={updateAction} />
                  </span>
                </Table.Cell>
                <Table.Cell data-label="File size" className="whitespace-nowrap tabular-nums">{fileSize(file.size)}</Table.Cell>
              </Table.Row>
            })}</Table.Body>
          </Table>
        </Section>
        : <EmptyState
          icon={<PackageIcon />}
          title={`No ${plural} found`}
          description={kind === "plugin"
            ? "Choose a Modrinth download, upload a JAR, or open Files to install a JAR already on this server."
            : canBrowse ? `Install a ${kind} from Modrinth or place a JAR in this instance’s ${plural} directory.` : "This loader-free modpack does not contain server mods."}
          action={kind === "plugin" && canBrowse ? <Button variant="secondary" onClick={() => setTab("browse")}>Browse Modrinth</Button> : undefined}
        />

  const tabs = [
    { value: "installed", label: <span className="flex items-center gap-1.5">Installed{inventory.data && <span className="text-xs text-kumo-subtle tabular-nums">{inventory.data.length}</span>}</span> },
    ...(canBrowse ? [{ value: "browse", label: "Browse Modrinth" }] : []),
    ...(kind === "mod" ? [{ value: "changes", label: "Changes" }] : []),
  ]

  return <Page
    title={title}
    description={kind === "plugin"
      ? `Installed ${server.data?.kind === "Velocity" ? "Velocity" : "Paper"} plugins. Installing from Files copies the JAR and keeps the original.`
      : "Installed files, compatible Modrinth downloads, and modpack drift."}
    actions={kind === "plugin" && supportsPlugins ? <PluginSources serverId={serverId} canModify={canModify} modifyHint={modifyHint} /> : undefined}
  >
    <Tabs variant="underline" value={tab} onValueChange={setTab} tabs={tabs} />
    <div role="tabpanel">
      {tab === "installed" && <div className={cn("grid min-w-0 items-start gap-6", selected && !showDetailsInSheet && "lg:grid-cols-[minmax(0,3fr)_minmax(16rem,1fr)]")}>
        <div className="flex min-w-0 flex-col gap-4">
          {list}
          {/* Below the list, so it never moves the rows; it stays until dismissed or a later Update all succeeds. */}
          {report && <UpdateReportBanner report={report} kind={kind} onDismiss={dismissReport} />}
        </div>
        {!showDetailsInSheet && selected && <aside className="min-w-0 lg:sticky lg:top-[calc(var(--panel-header-height,3.5rem)+1rem)]" aria-label={`Selected ${kind} details`}>
          <Section title={<DetailsTitle serverId={serverId} file={selected} kind={kind} />} description={<FileNameLine fileName={selected.fileName} />} actions={<StatusBadge status={selected.status} />}>
            <DetailsContent file={selected} kind={kind} action={updateAction} />
          </Section>
        </aside>}
      </div>}
      {tab === "browse" && server.data && canBrowse && <ModrinthBrowser serverId={serverId} server={server.data} kind={kind} />}
      {tab === "changes" && kind === "mod" && <ChangesTab serverId={serverId} />}
    </div>
    <ConfirmDialog
      open={Boolean(confirming)}
      onOpenChange={(open) => { if (!open) setConfirming(undefined) }}
      title={`Update ${confirmed?.length ?? 0} ${confirmed?.length === 1 ? kind : plural}?`}
      description={`Each file below is replaced with the version shown, and required dependencies that are not installed yet are added. Updates found after this list opened are not included.${server.data?.state === "Running" ? " Restart the server afterwards to load them." : ""}`}
      confirmLabel="Update all"
      onConfirm={confirmUpdateAll}
    >
      {confirmed && <UpdateTargetList targets={confirmed} />}
    </ConfirmDialog>
    <ExtensionReplaceDialog
      kind={kind}
      replacements={pendingReplacement?.replacements}
      onConfirm={(replace) => {
        const target = pendingReplacement?.target
        setPendingReplacement(undefined)
        if (!target || inFlight()) return
        if (!canModify) {
          toast.error(modifyBlockedHint ?? `${title} cannot be changed right now.`)
          return
        }
        apply.mutate([{ ...target, replace }])
      }}
      description={pendingReplacement?.retry
        ? "While it ran, the update found another installed file to replace and changed nothing. Replacing retries the update."
        : undefined}
      onCancel={() => setPendingReplacement(undefined)}
    />
    <ExtensionUpdatesReplaceDialog
      kind={kind}
      entries={bulkReplacement?.entries}
      retry={bulkReplacement?.retry}
      others={bulkReplacement && !bulkReplacement.retry ? bulkReplacement.targets.length - bulkReplacement.entries.length : 0}
      onConfirm={(confirmed) => {
        const current = bulkReplacement
        if (!current) return
        // Same snapshot and order; only the updates with files to replace carry a confirmation.
        const byFile = new Map(confirmed.map((entry) => [entry.target.fileName, entry.target]))
        continueBulk(current.targets.map((target) => byFile.get(target.fileName) ?? target), current.base)
      }}
      onSkip={() => {
        const current = bulkReplacement
        if (!current) return
        const conflicted = new Set(current.entries.map((entry) => entry.target.fileName))
        continueBulk(current.targets.filter((target) => !conflicted.has(target.fileName)))
      }}
      onCancel={() => setBulkReplacement(undefined)}
    />
    {showDetailsInSheet && <Sheet side="right" open={sheetOpen && Boolean(selected)} onOpenChange={setSheetOpen} title={sheetFile ? <DetailsTitle serverId={serverId} file={sheetFile} kind={kind} /> : `${title} details`} description={sheetFile && <FileNameLine fileName={sheetFile.fileName} />}>
      {sheetFile && <><div><StatusBadge status={sheetFile.status} /></div><DetailsContent file={sheetFile} kind={kind} action={updateAction} /></>}
    </Sheet>}
  </Page>
}

function unknownSummary(report: UpdateReport) {
  const unknown = report.problems.filter((problem) => problem.status === "unknown").length
  if (!unknown) return undefined
  const failed = report.problems.length - unknown
  return [report.updated && `${report.updated} updated`, failed && `${failed} failed`, `${unknown} unconfirmed`].filter(Boolean).join(", ")
}

function UpdateReportBanner({ report, kind, onDismiss }: { report: UpdateReport; kind: ExtensionKind; onDismiss: () => void }) {
  const plural = kind === "plugin" ? "plugins" : "mods"
  const unknown = unknownSummary(report)
  return <Banner
    variant={report.updated || unknown ? "alert" : "error"}
    icon={<AlertTriangleFilledIcon />}
    title={unknown ?? `${report.problems.length} of ${report.total} ${plural} not updated`}
    description={<div className="flex min-w-0 flex-col gap-2">
      {unknown && <p>Some outcomes could not be confirmed. Check Activity for their results.</p>}
      {/* Bounded and scrollable, keyboard included, however many files the batch held. */}
      <ul aria-label={unknown ? "Update results" : `${plural} not updated`} tabIndex={0} className="relative flex max-h-48 min-w-0 flex-col gap-1 overflow-y-auto overscroll-contain rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand">
        {report.problems.map(({ target, status, message }) => <li key={target.fileName} data-update-problem={target.fileName} className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium">{target.name}</span>{status === "unknown" ? " (outcome unknown)" : ""}: {message}
        </li>)}
      </ul>
    </div>}
    action={<Banner.Action variant="secondary" onClick={onDismiss}>Dismiss</Banner.Action>}
  />
}

function SectionRows() {
  return <div className="flex flex-col gap-3" role="status" aria-label="Loading">{Array.from({ length: 4 }, (_, index) => <div key={index} className="flex items-center gap-3"><CubeIcon className="text-kumo-inactive" /><Skeleton className="h-3 flex-1 rounded" /></div>)}</div>
}

export function ModsPage() {
  return <ExtensionsPage kind="mod" />
}

export function PluginsPage() {
  return <ExtensionsPage kind="plugin" />
}
