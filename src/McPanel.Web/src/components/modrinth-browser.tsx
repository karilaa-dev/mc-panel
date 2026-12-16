import { isTerminalJob } from "@/lib/job-lifecycle"
import { useMemo, useRef, useState } from "react"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Banner, Button, Checkbox, InputGroup, Label, LayerCard, Loader, Select, cn } from "@cloudflare/kumo"
import { AlertTriangleFilledIcon, ExternalLinkIcon, LayoutGridIcon, MenuIcon, PackageIcon, SearchIcon } from "@/components/icons"
import { api, isReplacePrompt } from "@/lib/api"
import type { ConfirmedExtensionReplacementDto, ExtensionReplacementDto, JobDto, ModrinthDependencyDto, ModrinthProjectDto, ServerSummaryDto } from "@/lib/contracts"
import { installAction, installActionDone, installActionVerb, type InstallAction } from "@/lib/install-action"
import { toast } from "@/lib/toast"
import { useRetained } from "@/hooks/use-retained"
import { ProgressBar, SegmentedControl } from "@/components/controls"
import { EmptyState, ErrorBanner } from "@/components/feedback"
import { Modal, ModalClose } from "@/components/modal"
import { ExtensionReplaceDialog } from "@/components/extension-replace-dialog"
import {
  ModrinthProjectCard, ModrinthProjectCardSkeleton, ModrinthProjectIcon,
  type ModrinthProjectCardView,
} from "@/components/modrinth-project-card"

type CatalogKind = "mod" | "plugin"
/** One install as submitted: the selection it was made for, and any replacements confirmed for it. */
type InstallRequest = {
  chosen: InstallAction
  projectId: string
  versionId: string
  dependencies: string[]
  /** The project's installed copies as the dialog showed them; the job replaces nothing else of the project. */
  projectCopies: ConfirmedExtensionReplacementDto[]
  replace?: ConfirmedExtensionReplacementDto[]
}
type CatalogView = ModrinthProjectCardView

/** A dependency pinned to a version other than every installed copy of its project. */
function isPinnedElsewhere(dependency: ModrinthDependencyDto): boolean {
  return Boolean(dependency.versionId && dependency.installedVersions.length > 0 &&
    !dependency.installedVersions.some((version) => version.versionId === dependency.versionId))
}

const modLoaders = ["fabric", "forge", "neoforge"]
const pluginLoaders = ["paper", "purpur", "spigot", "bukkit"]
const velocityLoaders = ["velocity"]
// Velocity's own version is not a Minecraft version, so its plugin search starts unfiltered.
const anyGameVersion = "any"

function label(value: string) {
  if (value === "neoforge") return "NeoForge"
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** Previous/next paging that keeps its buttons mounted (and focused) while the next page loads. */
export function Pager({ offset, pageSize, shown, total, fetching, onChange }: {
  offset: number
  pageSize: number
  shown: number
  total: number
  fetching: boolean
  onChange: (offset: number) => void
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <Button title={fetching ? "Loading results" : "Previous page"} disabled={offset === 0 || fetching} onClick={() => onChange(Math.max(0, offset - pageSize))}>Previous</Button>
      <p className="flex items-center gap-2 text-sm text-kumo-subtle tabular-nums" aria-live="polite">
        {fetching && <Loader size="sm" aria-label="Loading results" />}
        {total ? `${offset + 1}–${Math.min(offset + shown, total)} of ${total.toLocaleString()}` : "No results"}
      </p>
      <Button title={fetching ? "Loading results" : "Next page"} disabled={fetching || offset + pageSize >= total} onClick={() => onChange(offset + pageSize)}>Next</Button>
    </div>
  )
}

export function ModrinthBrowser({ serverId, server, kind }: { serverId: string; server: ServerSummaryDto; kind: CatalogKind }) {
  const queryClient = useQueryClient()
  const resultsRef = useRef<HTMLDivElement>(null)
  const velocity = server.kind === "Velocity"
  const actualLoader = velocity ? "velocity" : kind === "plugin" ? "paper" : server.kind.toLowerCase()
  const loaderOptions = velocity ? velocityLoaders : kind === "plugin" ? pluginLoaders : modLoaders
  const [searchInput, setSearchInput] = useState("")
  const [searchText, setSearchText] = useState("")
  const [gameVersion, setGameVersion] = useState(velocity ? anyGameVersion : server.version)
  const gameVersionFilter = gameVersion === anyGameVersion ? undefined : gameVersion
  const [loader, setLoader] = useState(actualLoader)
  const [view, setView] = useState<CatalogView>("list")
  const [offset, setOffset] = useState(0)
  const [project, setProject] = useState<ModrinthProjectDto>()
  const dialogProject = useRetained(project)
  const [selectedVersionId, setSelectedVersionId] = useState("")
  const [dependencySelection, setDependencySelection] = useState<{ versionId: string; choices: Record<string, boolean> }>({ versionId: "", choices: {} })
  const [activeJob, setActiveJob] = useState<JobDto>()
  const catalog = useQuery({ queryKey: ["catalog", false], queryFn: () => api.catalog(false), staleTime: 300_000 })
  const versionOptions = useMemo(() => {
    const source = catalog.data
      ? kind === "plugin"
        ? catalog.data.paper
        : [...catalog.data.fabric, ...catalog.data.forge, ...catalog.data.neoForge]
      : []
    if (velocity) return [anyGameVersion, ...(catalog.data?.paper ?? [])]
    return [server.version, ...source.filter((value) => value !== server.version)]
      .filter((value, index, values) => values.indexOf(value) === index)
  }, [catalog.data, kind, server.version, velocity])
  const projects = useQuery({
    queryKey: ["modrinth-search", kind, serverId, searchText, gameVersion, loader, offset],
    queryFn: () => api.modrinthSearch(kind, searchText, offset, { serverId, gameVersion: gameVersionFilter, loader, limit: 20 }),
    // Keep showing the current page while the next one loads instead of flashing skeletons.
    placeholderData: keepPreviousData,
  })
  const versions = useQuery({
    queryKey: ["modrinth-versions", kind, dialogProject?.id, serverId, gameVersion, loader],
    queryFn: () => api.modrinthVersions(dialogProject!.id, { serverId, projectType: kind, gameVersion: gameVersionFilter, loader }),
    enabled: Boolean(project),
    staleTime: 0,
  })
  const versionId = versions.data?.some((version) => version.id === selectedVersionId)
    ? selectedVersionId
    : (versions.data?.[0]?.id ?? "")
  const chosenVersion = versions.data?.find((version) => version.id === versionId)
  const installedFiles = chosenVersion?.installedVersions ?? []
  const projectInstalledSummary = installedFiles.map((file) => `${file.versionNumber} (${file.fileName})`).join(", ")
  const installedVersionIds = new Set(installedFiles.map((file) => file.versionId))
  const action = installAction(chosenVersion)
  const required = useMemo(
    () => chosenVersion?.dependencies.filter((dependency) => dependency.type === "required") ?? [],
    [chosenVersion],
  )
  // Missing dependencies are selected by default. One installed at another version than the one this
  // version requires can be selected too (the install then asks to confirm replacing it) but starts
  // unchecked; one already satisfied has nothing to install.
  const { defaultDependencyProjectIds, selectableDependencyProjectIds } = useMemo(() => {
    const ids = (predicate: (dependency: (typeof required)[number]) => boolean) => [
      ...new Set(required.filter(predicate).map((dependency) => dependency.projectId).filter((value): value is string => Boolean(value))),
    ]
    return {
      defaultDependencyProjectIds: ids((dependency) => dependency.installedVersions.length === 0),
      selectableDependencyProjectIds: ids((dependency) => dependency.installedVersions.length === 0 || isPinnedElsewhere(dependency)),
    }
  }, [required])
  const dependencyChoices = dependencySelection.versionId === versionId ? dependencySelection.choices : {}
  const selectedDependencyProjectIds = selectableDependencyProjectIds.filter((projectId) => dependencyChoices[projectId] ?? defaultDependencyProjectIds.includes(projectId))
  // An install that would replace a different installed copy (same plugin ID or file name, or a
  // dependency at another version) waits here for the administrator to confirm or cancel.
  const [pendingReplacement, setPendingReplacement] = useState<{ request: InstallRequest; replacements: ExtensionReplacementDto[] }>()
  const install = useMutation({
    mutationFn: async (request: InstallRequest): Promise<{ replacements: ExtensionReplacementDto[] } | { job: JobDto }> => {
      const { chosen, projectId, versionId: selected, dependencies, projectCopies, replace } = request
      const reinstall = chosen === "reinstall"
      const preview = () => api.previewModrinthInstall(serverId, kind, {
        projectId, versionId: selected, selectedDependencyProjectIds: dependencies, reinstall,
      })
      if (!replace) {
        // Ask first; nothing is replaced unless the prompt is confirmed.
        const found = await preview()
        if (found.replacements?.length) return { replacements: found.replacements }
      }
      let job = kind === "plugin"
        ? await api.installModrinthPlugin(serverId, projectId, selected, dependencies, reinstall, replace, projectCopies)
        : await api.installModrinthMod(serverId, projectId, selected, dependencies, reinstall, replace, projectCopies)
      setActiveJob(job)
      while (!isTerminalJob(job.state)) {
        await new Promise((resolve) => window.setTimeout(resolve, 1_000))
        job = await api.job(job.id)
        setActiveJob(job)
      }
      if (job.state === "Failed" && isReplacePrompt(job.error)) {
        // The job found a replacement nobody confirmed (something changed after the prompt) and
        // changed nothing. Ask again with what is installed now instead of failing.
        setActiveJob(undefined)
        const found = await preview().catch(() => undefined)
        if (found?.replacements?.length) return { replacements: found.replacements }
      }
      if (job.state !== "Completed") throw new Error(job.error ?? `${label(kind)} installation ${job.state.toLowerCase()}`)
      return { job }
    },
    onSuccess: (result, request) => {
      if ("replacements" in result) {
        setPendingReplacement({ request, replacements: result.replacements })
        return
      }
      setPendingReplacement(undefined)
      const { job } = result
      const chosen = request.replace?.length ? "replace" : request.chosen
      const detail = job.message && job.message !== "Completed" ? job.message : undefined
      toast.success(`${label(kind)} ${installActionDone[chosen]}`, { description: [dialogProject?.title, detail].filter(Boolean).join(" · ") || undefined })
      setProject(undefined)
      void queryClient.invalidateQueries({ queryKey: [kind === "plugin" ? "plugins" : "mods", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["extension-updates", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["files", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
    },
    onError: (error) => {
      setPendingReplacement(undefined)
      toast.error(error.message)
      setActiveJob(undefined)
      // The installed copies may have changed since the list loaded; show what is there now.
      void queryClient.invalidateQueries({ queryKey: ["modrinth-versions", kind] })
    },
  })
  const installing = install.isPending || Boolean(activeJob)
  const pageSize = projects.data?.limit ?? 20
  const refreshing = projects.isFetching && projects.isPlaceholderData

  function resetResults() {
    setOffset(0)
    setProject(undefined)
  }

  function submitSearch() {
    resetResults()
    setSearchText(searchInput.trim())
  }

  function changePage(next: number) {
    setOffset(next)
    const top = resultsRef.current?.getBoundingClientRect().top
    if (top !== undefined && top < 64) resultsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" })
  }

  function toggleDependency(projectId: string, checked: boolean) {
    setDependencySelection((current) => ({
      versionId,
      choices: { ...(current.versionId === versionId ? current.choices : {}), [projectId]: checked },
    }))
  }

  return <div className="flex flex-col gap-5">
    <LayerCard data-modrinth-toolbar className="mx-auto w-full p-4 lg:w-2/3">
      <form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); submitSearch() }}>
        <InputGroup aria-label={`Search Modrinth ${kind}s`}>
          <InputGroup.Addon><SearchIcon className="text-kumo-subtle" /></InputGroup.Addon>
          <InputGroup.Input aria-label={`Search Modrinth ${kind}s`} placeholder={`Search Modrinth ${kind}s`} value={searchInput} onChange={(event) => setSearchInput(event.target.value)} />
          <InputGroup.Button type="submit" variant="secondary">Search</InputGroup.Button>
        </InputGroup>
        <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Select
            label="Minecraft version"
            className="w-full"
            loading={catalog.isLoading}
            items={versionOptions.map((value) => ({ value, label: value === anyGameVersion ? "Any version" : value }))}
            value={gameVersion}
            onValueChange={(value) => { if (value) { setGameVersion(value as string); resetResults() } }}
          />
          <Select
            label="Loader"
            className="w-full"
            items={loaderOptions.map((value) => ({ value, label: label(value) }))}
            value={loader}
            onValueChange={(value) => { if (value) { setLoader(value as string); resetResults() } }}
          />
          <div className="flex flex-col gap-2">
            <Label>View</Label>
            <SegmentedControl
              aria-label="Result layout"
              className="flex-nowrap"
              value={view}
              onValueChange={(values) => values[0] && setView(values[0])}
              options={[
                { value: "list", label: <><MenuIcon size={18} /><span className="sr-only">List view</span></> },
                { value: "gallery", label: <><LayoutGridIcon size={18} /><span className="sr-only">Gallery view</span></> },
              ]}
            />
          </div>
        </div>
      </form>
      {loader !== actualLoader && <p className="mt-3 text-sm text-kumo-subtle">This server runs {label(actualLoader)}. Installation still checks compatibility with this server.</p>}
    </LayerCard>
    <div ref={resultsRef} data-modrinth-results className="mx-auto w-full scroll-mt-20 lg:w-2/3" aria-busy={projects.isFetching}>
      {projects.isPending
        ? <div className={cn("grid gap-4", view === "gallery" && "md:grid-cols-2")}>
          {Array.from({ length: view === "gallery" ? 4 : 3 }, (_, index) => <ModrinthProjectCardSkeleton key={index} view={view} />)}
        </div>
        : projects.isError && !projects.data
          ? <ErrorBanner title="Could not search Modrinth" description={projects.error.message} onRetry={() => void projects.refetch()} />
          : projects.data?.projects.length
            ? <div className="flex flex-col gap-4">
              <div className={cn("grid gap-4 transition-opacity duration-150", view === "gallery" && "md:grid-cols-2", refreshing && "pointer-events-none opacity-60")}>
                {projects.data.projects.map((item) => <ModrinthProjectCard key={item.id} project={item} view={view} onSelect={setProject} />)}
              </div>
              <Pager offset={offset} pageSize={pageSize} shown={projects.data.projects.length} total={projects.data.total} fetching={refreshing} onChange={changePage} />
            </div>
            : <EmptyState icon={<PackageIcon />} title={`No compatible ${kind}s found`} description="Try a broader search or another filter." />}
    </div>
    <Modal
      open={Boolean(project)}
      onOpenChange={(open) => { if (!open && !installing) setProject(undefined) }}
      onOpenChangeComplete={(open) => {
        if (open) return
        setActiveJob(undefined)
        setSelectedVersionId("")
        setDependencySelection({ versionId: "", choices: {} })
      }}
      dismissible={!installing}
      icon={dialogProject && <ModrinthProjectIcon project={dialogProject} size="sm" />}
      title={dialogProject?.title ?? `Install ${kind}`}
      description={dialogProject ? `by ${dialogProject.author} · Pick a compatible release, beta, or alpha version.` : undefined}
      footer={<>
        <ModalClose disabled={installing} />
        <Button variant="primary" loading={installing} disabled={!versionId || versions.isFetching || versions.isError} onClick={() => install.mutate({
          chosen: action, projectId: dialogProject!.id, versionId, dependencies: selectedDependencyProjectIds,
          projectCopies: installedFiles.flatMap((copy) => copy.sha512 && chosenVersion?.fileSha512
            ? [{ fileName: copy.fileName, sha512: copy.sha512, incomingSha512: chosenVersion.fileSha512 }]
            : []),
        })}>{`${installActionVerb[action]} ${kind}`}</Button>
      </>}
    >
      {versions.isSuccess && !versions.data.length
        ? <Banner variant="error" icon={<AlertTriangleFilledIcon />} title="No compatible versions" description="This project has no installable version for the selected filters." />
        : versions.isError
          ? <ErrorBanner title="Could not load versions" description={versions.error.message} onRetry={() => void versions.refetch()} />
          : <Select
            label={`${label(kind)} version`}
            className="w-full"
            loading={versions.isPending}
            placeholder="Choose version"
            disabled={installing}
            items={(versions.data ?? []).map((version) => ({
              value: version.id,
              label: `${version.versionNumber} · ${version.versionType}${installedVersionIds.has(version.id) ? " · installed" : ""}`,
            }))}
            value={versionId}
            onValueChange={(value) => value && setSelectedVersionId(value as string)}
          />}
      {installedFiles.length > 0 && <p className="text-sm text-kumo-subtle" role="status">
        {action === "reinstall"
          ? `This version is installed: ${projectInstalledSummary}. Reinstalling downloads it again and replaces the file in place.`
          : action === "update"
            ? `Installed: ${projectInstalledSummary}. This version is newer; updating replaces it in place.`
            : action === "downgrade"
              ? `Installed: ${projectInstalledSummary}. This version is older; downgrading replaces it in place.`
              : `Installed: ${projectInstalledSummary}. Replacing swaps it for this version in place.`}
      </p>}
      {required.length > 0 && <div className="flex flex-col gap-3 rounded-lg bg-kumo-elevated p-4 ring ring-kumo-hairline">
        <div>
          <p className="text-base font-medium text-kumo-default">Select dependencies to install</p>
          <p className="text-sm text-kumo-subtle">Required dependencies are installed with this {kind} unless you clear them.</p>
        </div>
        <ul className="flex flex-col gap-3">
          {required.map((dependency, index) => {
            const name = dependency.projectTitle ?? dependency.fileName ?? dependency.projectId ?? dependency.versionId ?? "Unknown dependency"
            const hasProject = Boolean(dependency.projectId)
            const installed = dependency.installedVersions
            const requestedVersionInstalled = Boolean(dependency.versionId && installed.some((version) => version.versionId === dependency.versionId))
            const installedSummary = installed.map((version) => `${version.versionNumber} (${version.fileName})`).join(", ")
            return <li key={`${dependency.projectId ?? dependency.versionId ?? dependency.fileName ?? "dependency"}-${index}`} className="flex items-start gap-3">
              {hasProject
                ? <Checkbox className="mt-0.5" aria-label={`Install ${name}`} checked={selectedDependencyProjectIds.includes(dependency.projectId!)} disabled={installing || !selectableDependencyProjectIds.includes(dependency.projectId!)} onCheckedChange={(checked) => toggleDependency(dependency.projectId!, checked === true)} />
                : <span className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
              <div className="flex min-w-0 flex-col gap-0.5">
                {dependency.projectUrl
                  ? <a className="flex w-fit items-center gap-1 font-medium text-kumo-link hover:underline" href={dependency.projectUrl} target="_blank" rel="noreferrer">{name}<ExternalLinkIcon size={14} aria-hidden="true" /></a>
                  : <span className="font-medium text-kumo-default">{name}</span>}
                {installed.length > 0 && <p className="text-sm text-kumo-subtle">{requestedVersionInstalled
                  ? `Already installed: ${installedSummary}.`
                  : dependency.versionId
                    ? `A different version is already installed: ${installedSummary}. Select it to replace the installed version with the one this ${kind} requires; you will be asked to confirm.`
                    : `Installed version detected: ${installedSummary}. This dependency is unchecked to prevent a duplicate.`}</p>}
                {!hasProject && <p className="text-sm text-kumo-subtle">This external dependency cannot be installed automatically.</p>}
              </div>
            </li>
          })}
        </ul>
      </div>}
      {activeJob && <ProgressBar label={activeJob.message ?? `Installing ${kind}`} value={activeJob.progress} />}
    </Modal>
    <ExtensionReplaceDialog
      kind={kind}
      replacements={pendingReplacement?.replacements}
      pending={install.isPending}
      onConfirm={(replace) => { if (pendingReplacement) install.mutate({ ...pendingReplacement.request, replace }) }}
      onCancel={() => setPendingReplacement(undefined)}
    />
  </div>
}
