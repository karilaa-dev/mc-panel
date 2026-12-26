import { useServerInterval } from "@/hooks/use-panel-updates"
import { forgetRequest, pendingRequest, rememberRequest } from "@/lib/pending-requests"
import { DraftGuard } from "@/components/draft-guard"
import { useExpiry } from "@/hooks/use-expiry"
import { useCustomJarUpload } from "@/hooks/use-custom-jar-upload"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { useEffect, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import { Banner, Button, Checkbox, Input, Label, Select, Tabs } from "@cloudflare/kumo"
import { AlertTriangleFilledIcon, ArrowsExchangeIcon, CircleCheckFilledIcon, CubeIcon, InfoCircleFilledIcon } from "@/components/icons"
import { api } from "@/lib/api"
import { createClientRequestId } from "@/lib/client-request-id"
import type { ChangeServerSoftwareRequest, JobDto, ServerKind } from "@/lib/contracts"
import { catalogBuilds, catalogLoaderBuilds, catalogVersions, compatibleJavaRuntimes, pickOrFirst, recommendedJavaMajor } from "@/lib/java-version"
import { serverKindLabel } from "@/lib/server-kind"
import { toast } from "@/lib/toast"
import { FileInput, SegmentedControl, SwitchField } from "@/components/controls"
import { ErrorBanner, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { Modal, ModalClose } from "@/components/modal"
import { DetailList, Section } from "@/components/section"

type OfficialKind = "Vanilla" | "Paper" | "Fabric" | "Forge" | "NeoForge" | "Velocity"

export function ServerCoreSettingsSection({ runtimeDirty = false }: { runtimeDirty?: boolean } = {}) {
  const { serverId = "" } = useParams()
  return <ServerCoreSettings key={serverId} serverId={serverId} runtimeDirty={runtimeDirty} />
}

function ServerCoreSettings({ serverId, runtimeDirty }: { serverId: string; runtimeDirty: boolean }) {
  const queryClient = useQueryClient()
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const software = useQuery({
    queryKey: ["software", serverId],
    queryFn: ({ signal }) => api.software(serverId, signal),
  })
  const velocity = (software.data?.kind ?? server.data?.kind) === "Velocity"
  const changeLabel = velocity ? "Velocity version change" : "Server core change"
  const [experimental, setExperimental] = useState(false)
  const catalog = useQuery({
    queryKey: ["catalog", experimental],
    queryFn: ({ signal }) => api.catalog(experimental, signal),
  })
  const java = useQuery({ queryKey: ["java"], queryFn: api.java })
  const [mode, setMode] = useState<"Official" | "CustomJar">("Official")
  const [kind, setKind] = useState<OfficialKind>("Paper")
  const [version, setVersion] = useState("")
  const [javaRuntimeId, setJavaRuntimeId] = useState("")
  const [build, setBuild] = useState("")
  const [loader, setLoader] = useState("")
  const [installer, setInstaller] = useState("")
  const [customSource, setCustomSource] = useState<"upload" | "existing">("upload")
  const jarUpload = useCustomJarUpload()
  const customJar = jarUpload.data
  const { expired, remaining } = useExpiry(customJar?.expiresAt)
  const resetUpload = jarUpload.reset
  const [jarClaim, setJarClaim] = useState<{ token: string; jobId: string }>()
  const [existingJar, setExistingJar] = useState("")
  const [createBackup, setCreateBackup] = useState(true)
  const scope = "software/" + serverId
  const [reviewedId, setReviewedId] = useState<string>()
  const [unconfirmed, setUnconfirmed] = useState(() => pendingRequest(queryClient, scope)?.requestId)
  const [initializedServerId, setInitializedServerId] = useState("")
  const [changeJobId, setChangeJobId] = useState("")
  const changeJob = useQuery({
    queryKey: ["job", changeJobId],
    staleTime: 0,
    queryFn: ({ signal }) => api.job(changeJobId, signal),
    enabled: Boolean(changeJobId),
    refetchInterval: (query) => {
      const state = query.state.data?.state
      return isTerminalJob(state) ? false : 1_000
    },
  })

  useEffect(() => {
    if (!changeJobId || !changeJob.data || !isTerminalJob(changeJob.data.state)) return
    if (changeJob.data.state === "Completed") {
      for (const key of ["servers", "java", "properties", "backups", "files"])
        void queryClient.invalidateQueries({ queryKey: [key] })
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["software", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["runtime", serverId] })
    } else {
      const outcome = changeJob.data.state.toLowerCase()
      toast.error(`${changeLabel} ${outcome}`, { description: changeJob.data.error ?? changeJob.data.message })
    }
  }, [changeJob.data, changeJobId, changeLabel, queryClient, serverId])

  useEffect(() => {
    if (jarClaim && changeJob.data?.state === "Completed" && jarClaim.jobId === changeJob.data.id && jarClaim.token === customJar?.token)
      resetUpload()
  }, [changeJob.data, jarClaim, customJar, resetUpload])

  if (software.data && initializedServerId !== serverId) {
    setInitializedServerId(serverId)
    setMode(software.data.kind === "CustomJar" ? "CustomJar" : "Official")
    if (software.data.kind !== "CustomJar" && software.data.kind !== "Gate") setKind(software.data.kind)
    setVersion(software.data.version)
    setJavaRuntimeId(software.data.javaRuntimeId)
    setBuild(software.data.build ?? "")
    setLoader(software.data.loaderVersion ?? "")
    setInstaller(software.data.installerVersion ?? "")
    if (software.data.jarCandidates.some((candidate) => candidate.path === software.data?.launchTarget))
      setExistingJar(software.data.launchTarget)
  }

  const versions = useMemo(() => catalogVersions(catalog.data, kind), [catalog.data, kind])
  const selectedVersion = mode === "Official" && !versions.includes(version) ? (versions[0] ?? "") : version
  const paperBuilds = catalogBuilds(catalog.data, kind, selectedVersion)
  const selectedBuild = pickOrFirst(paperBuilds, build, (item) => item.id)
  const fabricLoaders = catalog.data?.fabricLoaders ?? []
  const fabricInstallers = catalog.data?.fabricInstallers ?? []
  const loaderBuilds = catalogLoaderBuilds(catalog.data, kind, selectedVersion)
  const selectedLoader = pickOrFirst<{ version: string }>(kind === "Fabric" ? fabricLoaders : loaderBuilds, loader, (item) => item.version)
  const selectedInstaller = pickOrFirst(fabricInstallers, installer, (item) => item.version)
  const targetKind: ServerKind = mode === "CustomJar" ? "CustomJar" : kind
  const requiredJava = recommendedJavaMajor(selectedVersion, targetKind, catalog.data?.velocityJava)
  const compatibleJava = compatibleJavaRuntimes(java.data ?? [], targetKind, requiredJava)
  const selectedJava = pickOrFirst(compatibleJava, javaRuntimeId, (runtime) => runtime.id)
  const awaitingJob = Boolean(changeJobId) && !isTerminalJob(changeJob.data?.state)
  const stopped = server.data?.state === "Stopped"
  const customReady = customSource === "upload" ? Boolean(customJar && !expired) : Boolean(existingJar)
  const targetDetail = mode === "CustomJar" ? (customSource === "upload" ? customJar?.fileName : existingJar)
    : kind === "Paper" || kind === "Velocity" ? `build ${selectedBuild}`
    : kind === "Fabric" ? `loader ${selectedLoader}, installer ${selectedInstaller}`
    : kind === "Forge" || kind === "NeoForge" ? `loader ${selectedLoader}` : undefined
  const selectionsReady = Boolean(selectedVersion && selectedJava) && (mode === "CustomJar" ? customReady
    : kind === "Fabric" ? Boolean(selectedLoader && selectedInstaller)
    : kind === "Forge" || kind === "NeoForge" ? Boolean(selectedLoader) : true)
  const changeIntent: Omit<ChangeServerSoftwareRequest, "clientRequestId"> = {
    kind: targetKind,
    revision: software.data?.revision,
    version: selectedVersion,
    javaRuntimeId: selectedJava,
    includeExperimental: experimental,
    createBackup,
    ...((kind === "Paper" || kind === "Velocity") && mode === "Official" && selectedBuild ? { build: selectedBuild } : {}),
    ...(kind === "Fabric" && mode === "Official" ? { loaderVersion: selectedLoader, installerVersion: selectedInstaller } : {}),
    ...((kind === "Forge" || kind === "NeoForge") && mode === "Official" ? { loaderVersion: selectedLoader } : {}),
    ...(mode === "CustomJar" && customSource === "upload" && customJar ? { customJarImportToken: customJar.token } : {}),
    ...(mode === "CustomJar" && customSource === "existing" ? { existingJarPath: existingJar } : {}),
  }
  const changeIntentKey = JSON.stringify(changeIntent)
  const [requestIdentity, setRequestIdentity] = useState(() => ({ key: changeIntentKey, id: createClientRequestId() }))
  if (requestIdentity.key !== changeIntentKey)
    setRequestIdentity({ key: changeIntentKey, id: createClientRequestId() })

  function accepted(job: JobDto, id: string, upload?: string) {
    forgetRequest(queryClient, scope, id)
    setUnconfirmed(undefined)
    if (upload) setJarClaim({ token: upload, jobId: job.id })
    setRequestIdentity({ key: changeIntentKey, id: createClientRequestId() })
    setChangeJobId(job.id)
    setReviewedId(undefined)
    queryClient.setQueryData(["job", job.id], job)
    toast.message(`${changeLabel} ${job.state.toLowerCase()}`, { description: `Job ${job.id.slice(0, 8)}` })
    void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
  }
  const lookup = useMutation({
    mutationFn: async ({ id }: { id: string; upload?: string }) => {
      const job = await api.jobByRequest(id)
      if (job.serverId !== serverId || job.type !== "ChangeSoftware")
        throw new Error("The receipt does not match this server core change. Check Activity.")
      return job
    },
    onSuccess: (job, { id, upload }) => accepted(job, id, upload),
  })
  const change = useMutation({
    mutationFn: (request: ChangeServerSoftwareRequest & { clientRequestId: string }) => {
      rememberRequest(queryClient, scope, "ChangeSoftware", request.clientRequestId)
      return api.changeSoftware(serverId, request)
    },
    onSuccess: (job, request) => accepted(job, request.clientRequestId, request.customJarImportToken),
    onError: (error, request) => {
      if ("code" in error && error.code === "OUTCOME_UNKNOWN") {
        setUnconfirmed(request.clientRequestId)
        lookup.mutate({ id: request.clientRequestId, upload: request.customJarImportToken })
        return
      }
      if (!unconfirmed) forgetRequest(queryClient, scope, request.clientRequestId)
      if ("code" in error && error.code === "SOFTWARE_CHANGED") void software.refetch()
      toast.error(error.message)
    },
  })

  if (server.isLoading || software.isLoading) return <SectionSkeleton rows={5} />
  if (!server.data || !software.data)
    return (
      <ErrorBanner
        title={velocity ? "Velocity version details unavailable" : "Server core details unavailable"}
        description={software.error instanceof Error ? software.error.message : "Could not load the software settings."}
        onRetry={() => {
          void server.refetch()
          void software.refetch()
        }}
      />
    )

  const javaLabel = (major: number, vendor: string) => `Java ${major} · ${vendor}`
  const dirty =
    !awaitingJob &&
    (targetKind !== software.data.kind ||
      version !== software.data.version ||
      !!customJar ||
      build !== (software.data.build ?? "") ||
      loader !== (software.data.loaderVersion ?? "") ||
      installer !== (software.data.installerVersion ?? "") ||
      javaRuntimeId !== software.data.javaRuntimeId ||
      !createBackup ||
      experimental ||
      (mode === "CustomJar" &&
        customSource === "existing" &&
        !!existingJar &&
        existingJar !== software.data.launchTarget))
  const reviewedChanged = !!reviewedId && reviewedId !== requestIdentity.id
  const retryReady =
    unconfirmed === requestIdentity.id &&
    lookup.variables?.id === unconfirmed &&
    lookup.error &&
    "status" in lookup.error &&
    lookup.error.status === 404
  const locked =
    (!!unconfirmed && !retryReady) ||
    lookup.isPending ||
    !stopped ||
    !selectionsReady ||
    jarUpload.isPending ||
    awaitingJob ||
    runtimeDirty ||
    server.isError ||
    software.isError ||
    java.isError ||
    (mode === "Official" && catalog.isError)
  const recovery = unconfirmed && (
    <div className="grid gap-2 text-sm" role="alert">
      <strong>Server core change unconfirmed</strong>
      <p>
        {lookup.isPending
          ? "Checking the original job…"
          : retryReady
            ? "No receipt yet. Check Activity, then retry the same request if necessary."
            : (lookup.error?.message ?? "Check the original job before starting another change.")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={lookup.isPending || change.isPending}
          onClick={() => lookup.mutate({ id: unconfirmed, upload: change.variables?.customJarImportToken })}
        >
          Look up job
        </Button>
        <Link className="text-kumo-link underline" to={`/activity?view=jobs&server=${serverId}`}>
          Check Activity
        </Link>
        {lookup.isError && (
          <Button
            size="sm"
            variant="ghost"
            disabled={lookup.isPending || change.isPending}
            onClick={() => {
              forgetRequest(queryClient, scope, unconfirmed)
              setUnconfirmed(undefined)
              setReviewedId(undefined)
              lookup.reset()
              change.reset()
              void software.refetch()
            }}
          >
            I checked Activity
          </Button>
        )}
      </div>
    </div>
  )
  return (
    <>
      {dirty && !runtimeDirty && <DraftGuard />}
      {!reviewedId && recovery}
      {changeJob.data && isTerminalJob(changeJob.data.state) && (
        <p role="status" className="text-sm">
          {changeLabel} {changeJob.data.state.toLowerCase()} ·{" "}
          <Link className="text-kumo-link underline" to={`/activity?job=${changeJob.data.id}`}>
            View job
          </Link>
        </p>
      )}
      <QueryFeedback query={software} title="Installed software unavailable" />
      <QueryFeedback query={catalog} title="Catalog unavailable" />
      {runtimeDirty && (
        <p className="text-sm text-kumo-warning">Save or discard runtime edits before changing the software.</p>
      )}
      {awaitingJob &&
        (changeJob.isError ? (
          <ErrorBanner
            title={`${changeLabel} status unavailable`}
            description={changeJob.error.message}
            onRetry={() => void changeJob.refetch()}
          />
        ) : (
          <Banner
            icon={<InfoCircleFilledIcon />}
            title={`${changeLabel} in progress`}
            description={changeJob.data?.message ?? "Waiting for the operation result."}
          />
        ))}
      <Section
        title={velocity ? "Installed proxy software" : "Current server core"}
        description="The active launcher recorded by MC Panel."
      >
        <DetailList
          className="@3xl/section:grid-cols-4"
          items={[
            { label: velocity ? "Proxy" : "Core", value: serverKindLabel(software.data.kind) },
            { label: velocity ? "Version" : "Minecraft", value: software.data.version },
            { label: "Launcher", value: software.data.launchTarget, mono: true },
            {
              label: "Java",
              value:
                java.data?.find((item) => item.id === software.data?.javaRuntimeId)?.version ??
                software.data.javaRuntimeId,
            },
          ]}
        />
      </Section>
      <Section
        title={velocity ? "Change Velocity version" : "Change server core"}
        description={
          velocity
            ? "Velocity builds are downloaded from PaperMC and checked against their SHA-256 checksums."
            : "Official cores are downloaded from verified catalogs. Custom JARs need an executable manifest."
        }
        footer={
          <div className="flex w-full flex-col items-start gap-2 @xl/section:flex-row @xl/section:items-center @xl/section:justify-between @xl/section:gap-4">
            <p className="text-sm text-kumo-subtle">
              {stopped
                ? velocity
                  ? "velocity.toml, plugins, and the forwarding secret stay in place."
                  : "Worlds, properties, plugins, and mods stay in place."
                : velocity
                  ? "Stop the proxy to change its version."
                  : "Stop the server to change its core."}
            </p>
            <Button
              variant="primary"
              icon={ArrowsExchangeIcon}
              disabled={locked}
              onClick={() => {
                change.reset()
                setReviewedId(requestIdentity.id)
              }}
            >
              {velocity ? "Review version change" : "Review server core change"}
            </Button>
          </div>
        }
      >
        {!stopped && (
          <Banner
            variant="alert"
            icon={<AlertTriangleFilledIcon />}
            title={velocity ? "Stop the proxy first" : "Stop the server first"}
            description={
              velocity
                ? "Velocity version changes require a stopped proxy."
                : "Server core changes are disabled until the server is fully stopped."
            }
          />
        )}
        <div className="flex flex-col gap-5">
          {!velocity && (
            <div className="flex flex-col gap-2">
              <Label>Source</Label>
              <SegmentedControl
                aria-label="Source"
                value={mode}
                onValueChange={(values) => values[0] && setMode(values[0])}
                options={[
                  { value: "Official", label: "Official server core" },
                  { value: "CustomJar", label: "Custom JAR" },
                ]}
              />
            </div>
          )}
          {mode === "Official" ? (
            <>
              <SwitchField
                id="software-experimental"
                label="Show experimental choices"
                description="Allow snapshots and unstable loader builds."
                checked={experimental}
                onCheckedChange={setExperimental}
              />
              {!velocity && (
                <div className="flex flex-col gap-2">
                  <Label>Server core</Label>
                  <SegmentedControl
                    aria-label="Server core"
                    value={kind}
                    onValueChange={(values) => values[0] && setKind(values[0])}
                    options={(["Vanilla", "Paper", "Fabric", "Forge", "NeoForge"] as OfficialKind[]).map((item) => ({
                      value: item,
                      label: item,
                    }))}
                  />
                </div>
              )}
              <div className="grid gap-5 @xl/section:grid-cols-2">
                <Choice
                  label={velocity ? "Velocity version" : "Minecraft version"}
                  value={selectedVersion}
                  loading={catalog.isLoading}
                  choices={versions.map((item) => ({ value: item, label: item }))}
                  onChange={setVersion}
                  placeholder="Choose version"
                />
                {(kind === "Paper" || kind === "Velocity") && (
                  <Choice
                    label={`${kind} build`}
                    value={selectedBuild}
                    choices={paperBuilds.map((item) => ({ value: item.id, label: `${item.id} · ${item.channel}` }))}
                    onChange={setBuild}
                  />
                )}
                {kind === "Fabric" && (
                  <>
                    <Choice
                      label="Fabric loader"
                      value={selectedLoader}
                      choices={fabricLoaders.map((item) => ({ value: item.version, label: item.version }))}
                      onChange={setLoader}
                    />
                    <Choice
                      label="Fabric installer"
                      value={selectedInstaller}
                      choices={fabricInstallers.map((item) => ({ value: item.version, label: item.version }))}
                      onChange={setInstaller}
                    />
                  </>
                )}
                {(kind === "Forge" || kind === "NeoForge") && (
                  <Choice
                    label={`${kind} loader`}
                    value={selectedLoader}
                    choices={loaderBuilds.map((item) => ({
                      value: item.version,
                      label: `${item.version} · ${item.channel}`,
                    }))}
                    onChange={setLoader}
                  />
                )}
              </div>
            </>
          ) : (
            <>
              <Input
                label="Minecraft version"
                value={version}
                onChange={(event) => setVersion(event.target.value)}
                placeholder="For example, 1.21.8"
              />
              <Tabs
                variant="segmented"
                value={customSource}
                onValueChange={(value) => setCustomSource(value as "upload" | "existing")}
                tabs={[
                  { value: "upload", label: "Upload new JAR" },
                  { value: "existing", label: "Use existing JAR" },
                ]}
              />
              {customSource === "upload" ? (
                <div className="flex flex-col gap-3">
                  <FileInput
                    label="Executable JAR"
                    accept=".jar,application/java-archive"
                    pending={jarUpload.isPending}
                    fileName={customJar?.fileName}
                    onFile={(file) => jarUpload.mutate(file)}
                    description="The upload token expires after one hour and is consumed by this change."
                  />
                  {customJar && (
                    <Banner
                      icon={<CircleCheckFilledIcon />}
                      title={customJar.fileName}
                      variant={expired ? "alert" : "default"}
                      description={
                        expired
                          ? "Upload expired. Choose the JAR again."
                          : `Ready to activate as custom-server.jar · ${remaining} min left`
                      }
                    />
                  )}
                </div>
              ) : (
                <Choice
                  label="Existing executable JAR"
                  value={existingJar}
                  choices={software.data.jarCandidates.map((item) => ({ value: item.path, label: item.path }))}
                  onChange={setExistingJar}
                  placeholder="Choose a JAR inside this server"
                />
              )}
            </>
          )}
          {!compatibleJava.length && (
            <p role="alert">
              Java {requiredJava}
              {targetKind === "Forge" && requiredJava === 8 ? " exactly" : " or newer"} required.{" "}
              <a href="/java" target="_blank" rel="noreferrer" className="text-kumo-link underline">
                Manage Java
              </a>
            </p>
          )}
          <Choice
            label="Java runtime"
            value={selectedJava}
            choices={compatibleJava.map((item) => ({ value: item.id, label: javaLabel(item.major, item.vendor) }))}
            onChange={setJavaRuntimeId}
            placeholder={`Choose Java ${requiredJava}+`}
          />
          <div className="flex flex-col gap-1 rounded-lg bg-kumo-elevated p-4 ring ring-kumo-hairline">
            <Checkbox
              label={
                velocity
                  ? "Back up the proxy before changing its version"
                  : "Create a backup before changing the server core"
              }
              checked={createBackup}
              onCheckedChange={(checked) => setCreateBackup(checked === true)}
            />
            <p className="pl-6 text-sm text-kumo-subtle">
              Enabled by default. Uses your backup exclusions, and a backup failure cancels the change.
            </p>
          </div>
          <Banner
            variant="secondary"
            icon={<CubeIcon />}
            title={velocity ? "Existing proxy files stay in place" : "Existing server content stays in place"}
            description={
              velocity
                ? "Only server.jar is replaced. Velocity migrates velocity.toml itself on its next start if the new version needs it."
                : "Worlds, properties, plugins, mods, and unused launch files are preserved. A manual change clears the Modrinth pack link."
            }
          />
        </div>
      </Section>
      <Modal
        open={!!reviewedId}
        onOpenChange={(open) => {
          if (!open && !change.isPending && !lookup.isPending) setReviewedId(undefined)
        }}
        dismissible={!change.isPending && !lookup.isPending}
        title={velocity ? "Change Velocity version?" : `Change to ${serverKindLabel(targetKind)}?`}
        description={`${velocity ? "Velocity" : "Minecraft"} ${selectedVersion} · Java ${compatibleJava.find((item) => item.id === selectedJava)?.major ?? requiredJava}${targetDetail ? ` · ${targetDetail}` : ""}`}
        footer={
          <>
            <ModalClose disabled={change.isPending || lookup.isPending} />
            <Button
              variant="primary"
              icon={ArrowsExchangeIcon}
              loading={change.isPending}
              disabled={locked || reviewedChanged}
              onClick={() => change.mutate({ ...changeIntent, clientRequestId: requestIdentity.id })}
            >
              {unconfirmed ? "Retry same request" : velocity ? "Change Velocity version" : "Change server core"}
            </Button>
          </>
        }
      >
        {recovery}
        {reviewedChanged ? (
          <p role="alert" className="text-sm text-kumo-warning">
            The installed software or catalog selection changed. Close this dialog and review the new details.
          </p>
        ) : (
          change.isError &&
          !unconfirmed && <ErrorBanner title="Change unavailable" description={change.error.message} />
        )}
        <DetailList
          items={[
            {
              label: "Installed",
              value: `${serverKindLabel(software.data.kind)} ${software.data.version} · ${software.data.launchTarget}`,
            },
            {
              label: "Selected",
              value: `${serverKindLabel(targetKind)} ${selectedVersion}${targetDetail ? ` · ${targetDetail}` : ""}`,
            },
          ]}
        />
        <Banner
          variant={createBackup ? "default" : "alert"}
          icon={<InfoCircleFilledIcon />}
          title={createBackup ? "Backup required before activation" : "No backup selected"}
          description={
            createBackup
              ? "The backup must complete successfully before any launch files change."
              : "The change starts without creating a new recovery point."
          }
        />
        <p className="text-sm text-kumo-subtle">
          MC Panel stages new launch files outside the instance, rolls activation back on failure, and preserves
          existing instance data.
        </p>
      </Modal>
    </>
  )
}

function Choice({ label, value, choices, onChange, placeholder = "Choose a value", loading }: {
  label: string
  value: string
  choices: Array<{ value: string; label: string }>
  onChange: (value: string) => void
  placeholder?: string
  loading?: boolean
}) {
  return <Select label={label} className="w-full" loading={loading} placeholder={placeholder} items={choices} value={value} onValueChange={(next) => next && onChange(next as string)} />
}
