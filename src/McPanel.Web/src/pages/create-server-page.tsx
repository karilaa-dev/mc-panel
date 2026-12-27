import { useCustomJarUpload } from "@/hooks/use-custom-jar-upload"
import { isTerminalJob, jobPhase } from "@/lib/job-lifecycle"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useForm, useWatch } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate, useParams } from "react-router-dom"
import { z } from "zod"
import { Badge, Banner, Button, Checkbox, Input, LinkButton, Select, cn } from "@cloudflare/kumo"
import {
  AlertTriangleFilledIcon,
  ArrowRightIcon,
  CheckIcon,
  CircleCheckFilledIcon,
  CubeIcon,
  ExternalLinkIcon,
  InfoCircleFilledIcon,
  ShareIcon,
} from "@/components/icons"
import { forgetRequest, pendingRequest, rememberRequest } from "@/lib/pending-requests"
import { ApiError, api } from "@/lib/api"
import { creationConflicts, requestIdentity, suggestedServer } from "@/lib/creation"
import { useExpiredDraft, useRetainFields } from "@/hooks/use-expired-draft"
import { useExpiry, uploadExpired } from "@/hooks/use-expiry"
import { formatBytes } from "@/lib/format"
import {
  catalogBuilds,
  catalogLoaderBuilds,
  catalogVersions,
  compatibleJavaRuntimes,
  pickOrFirst,
  recommendedJavaMajor,
} from "@/lib/java-version"
import { clampMemoryMb, DEFAULT_MEMORY_LIMIT_MB, MEMORY_MIN_MB, memoryLimitMb } from "@/lib/memory-allocation"
import type { ModpackInspectionDto, ServerKind } from "@/lib/contracts"
import { toast } from "@/lib/toast"
import { DraftGuard } from "@/components/draft-guard"
import { ChoiceCards, FileInput, ProgressBar, SwitchField } from "@/components/controls"
import { ErrorBanner, QueryFeedback, Skeleton } from "@/components/feedback"
import { ModpackPicker } from "@/components/modpack-picker"
import { Page } from "@/components/page"
import { DetailList, Section } from "@/components/section"
import { ServerAvatar } from "@/components/server-avatar"
import { StatusBadge } from "@/components/status-badge"

import { gib, kindDescription } from "@/lib/server-display"
import { MemoryField } from "@/components/memory-field"

const createSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Use at least 2 characters.")
    .max(48, "Use at most 48 characters.")
    .regex(/^[a-zA-Z0-9 _-]+$/, "Use letters, numbers, spaces, - or _."),
  port: z
    .number({ error: "Enter a port number." })
    .int()
    .min(1024, "Use port 1024 or higher.")
    .max(65535, "Use port 65535 or lower."),
  // Required for Minecraft servers only; Velocity runs no Mojang software. Checked in submit().
  eulaAccepted: z.boolean(),
})
type CreateFields = z.infer<typeof createSchema>
type ServerCategory = "Regular" | "Proxy"
type InstallSource = "Official" | "CustomJar" | "Modpack"

const categoryOptions = [
  {
    value: "Regular",
    title: "Regular server",
    description: "Runs a Minecraft world players join directly.",
    icon: <CubeIcon size={18} />,
  },
  {
    value: "Proxy",
    title: "Proxy",
    description: "Velocity or Minekube Gate routes players to one or more servers.",
    icon: <ShareIcon size={18} />,
  },
] as const
type ProxySoftware = "Velocity" | "Gate"
const proxyOptions = [
  { value: "Velocity", title: "Velocity", description: "PaperMC’s Java proxy, with plugins and modern forwarding." },
  { value: "Gate", title: "Minekube Gate", description: "A lightweight Go proxy with Lite and Classic modes." },
] as const
const VELOCITY_MEMORY_MB = 512
const VELOCITY_HEAP_GUIDE_URL = "https://docs.papermc.io/velocity/tuning/#allocate-enough-heap"
const sourceOptions = [
  {
    value: "Official",
    title: "Official server core",
    description: "Verified Vanilla, Paper, Fabric, Forge, or NeoForge downloads.",
  },
  { value: "CustomJar", title: "Custom JAR", description: "Upload your own executable server JAR." },
  { value: "Modpack", title: "Modrinth modpack", description: "Install a pack from Modrinth or a local .mrpack file." },
] as const
const coreOptions = [
  { value: "Vanilla", title: "Vanilla", description: "The official Mojang server." },
  { value: "Paper", title: "Paper", description: "Fast and stable, with plugin support." },
  { value: "Fabric", title: "Fabric", description: "Lightweight, modern mod loader." },
  { value: "Forge", title: "Forge", description: "The long-standing mod loader." },
  { value: "NeoForge", title: "NeoForge", description: "Community fork of Forge for current versions." },
] as const

function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <>
      <div className="flex flex-col gap-2 sm:hidden" role="status">
        <ProgressBar
          label={`Step ${current} of ${steps.length} · ${steps[current - 1]}`}
          value={(current / steps.length) * 100}
        />
      </div>
      <ol className="hidden flex-wrap items-center gap-2 p-0.5 pb-1 sm:flex" aria-label="Setup progress">
        {steps.map((label, index) => {
          const number = index + 1
          const done = number < current
          const active = number === current
          return (
            <li key={label} className="flex shrink-0 items-center gap-2" aria-current={active ? "step" : undefined}>
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full text-xs font-semibold tabular-nums ring transition-colors",
                  done && "bg-kumo-brand text-white ring-kumo-brand",
                  active && "bg-kumo-base text-kumo-default ring-2 ring-kumo-brand",
                  !done && !active && "bg-kumo-base text-kumo-subtle ring-kumo-line"
                )}
              >
                {done ? <CheckIcon size={14} stroke={2} /> : number}
              </span>
              <span
                className={cn(
                  "text-sm whitespace-nowrap",
                  active ? "font-medium text-kumo-default" : "text-kumo-subtle"
                )}
              >
                {label}
              </span>
              {number < steps.length && (
                <span
                  aria-hidden="true"
                  className={cn("mx-1 h-px w-6 sm:w-10", done ? "bg-kumo-brand" : "bg-kumo-line")}
                />
              )}
            </li>
          )
        })}
      </ol>
    </>
  )
}

function FormStack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-5">{children}</div>
}

function ChoiceField({ label, children }: { label: string; children: (labelId: string) => ReactNode }) {
  const labelId = `choice-${label.toLowerCase().replace(/\W+/g, "-")}`
  return (
    <div className="flex flex-col gap-2">
      <span id={labelId} className="text-base font-medium text-kumo-default">
        {label}
      </span>
      {children(labelId)}
    </div>
  )
}

const creationSteps = {
  type: { title: "Server type", description: "Choose what kind of server to create." },
  version: { title: "Version", description: "Select the Minecraft version and loader builds." },
  runtime: { title: "Java and memory", description: "Choose a compatible Java runtime and heap size." },
  confirm: { title: "Name and confirm", description: "Name the server, choose its port, and accept the EULA." },
  gate: { title: "Name and install", description: "Pick a verified Gate release and its listener." },
}
type CreationStep = keyof typeof creationSteps
type CreationPath = "Regular" | "Velocity" | "Gate"
const creationPaths: Record<CreationPath, CreationStep[]> = {
  Regular: ["type", "version", "runtime", "confirm"],
  Velocity: ["type", "version", "runtime", "confirm"],
  Gate: ["type", "gate"],
}
const velocityStepDescriptions: Partial<Record<CreationStep, string>> = {
  version: "Select the Velocity version and build.",
  runtime: "Choose a compatible Java runtime and heap size for the proxy.",
  confirm: "Name the proxy and choose its listener port.",
}

export function CreateServerPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const restored = useExpiredDraft("creation")
  const roster = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const servers = roster.data ?? []
  const suggestion = suggestedServer(servers, "My server")
  const gateSuggestion = suggestedServer(servers, "Gate Proxy")
  const [identify] = useState(requestIdentity)
  const [unknownRequest, setUnknownRequest] = useState(() => pendingRequest(queryClient, "creation")?.requestId ?? "")
  function clearConfirmation(requestId: string) {
    forgetRequest(queryClient, "creation", requestId)
    setUnknownRequest("")
  }
  const review = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!unknownRequest) return
    review.current?.focus({ preventScroll: true })
    review.current?.scrollIntoView({ block: "center" })
  }, [unknownRequest])
  const [startOnBoot, setStartOnBoot] = useState(false)
  const [step, setStep] = useState<CreationStep>("type")
  const [category, setCategory] = useState<ServerCategory>("Regular")
  const [proxySoftware, setProxySoftware] = useState<ProxySoftware>("Velocity")
  const creationPath: CreationPath = category === "Regular" ? "Regular" : proxySoftware
  const velocity = creationPath === "Velocity"
  const [source, setSource] = useState<InstallSource>("Official")
  const [kind, setKind] = useState<ServerKind>("Paper")
  const jarUpload = useCustomJarUpload()
  const customJar = jarUpload.data
  const [packInspection, setPackInspection] = useState<ModpackInspectionDto>()
  const [selectedOptionalFiles, setSelectedOptionalFiles] = useState<string[]>([])
  const [selectedVersion, setSelectedVersion] = useState("")
  const [selectedJavaId, setSelectedJavaId] = useState(restored?.javaRuntimeId ?? "")
  const [selectedBuild, setSelectedBuild] = useState("")
  const [selectedLoader, setSelectedLoader] = useState("")
  const [selectedInstaller, setSelectedInstaller] = useState("")
  const [memoryMb, setMemoryMb] = useState(restored?.memoryMb ?? 4096)
  const [showExperimental, setShowExperimental] = useState(false)
  const [gateVersion, setGateVersion] = useState("")
  const gateVersions = useQuery({
    queryKey: ["gate-versions"],
    queryFn: api.gateVersions,
    enabled: creationPath === "Gate",
  })
  const selectedGateVersion = gateVersions.data?.includes(gateVersion) ? gateVersion : (gateVersions.data?.[0] ?? "")
  const [customGateName, setGateName] = useState(restored?.gateName)
  const [customGatePort, setGatePort] = useState(restored?.gatePort)
  const gateName = customGateName ?? gateSuggestion.name
  const gatePort = customGatePort ?? gateSuggestion.port
  const [gateStartOnBoot, setGateStartOnBoot] = useState(false)
  const [gateSubmitting, setGateSubmitting] = useState(false)
  const catalogQuery = useQuery({
    queryKey: ["catalog", showExperimental],
    queryFn: ({ signal }) => api.catalog(showExperimental, signal),
    enabled: creationPath !== "Gate" && (velocity || source === "Official"),
  })
  const { data: catalog, isLoading: catalogLoading } = catalogQuery
  const javaQuery = useQuery({ queryKey: ["java"], queryFn: api.java, enabled: creationPath !== "Gate" })
  const rescan = useMutation({
    mutationFn: api.rescanJava,
    onSuccess: (runtimes) => {
      queryClient.setQueryData(["java"], runtimes)
      toast.success(`Found ${runtimes.length} Java runtimes`)
    },
    onError: (error) => toast.error(error.message),
  })
  const java = javaQuery.data ?? []
  const system = useQuery({ queryKey: ["system-info"], queryFn: api.systemInfo })
  const systemInfo = system.data
  const serverKind: ServerKind = velocity
    ? "Velocity"
    : source === "Modpack"
      ? (packInspection?.kind ?? "Vanilla")
      : source === "CustomJar"
        ? "CustomJar"
        : kind
  const versions = useMemo(() => catalogVersions(catalog, serverKind), [catalog, serverKind])
  const version = velocity
    ? versions.includes(selectedVersion)
      ? selectedVersion
      : (versions[0] ?? "")
    : source === "Modpack"
      ? (packInspection?.minecraftVersion ?? "")
      : source === "CustomJar"
        ? selectedVersion.trim()
        : versions.includes(selectedVersion)
          ? selectedVersion
          : (versions[0] ?? "")
  const requiredJava = recommendedJavaMajor(version, serverKind, catalog?.velocityJava)
  const compatibleJava = compatibleJavaRuntimes(java, serverKind, requiredJava)
  const javaId = pickOrFirst(compatibleJava, selectedJavaId, (runtime) => runtime.id)
  const selectedRuntime = java.find((runtime) => runtime.id === javaId)
  const visibleBuilds = catalogBuilds(catalog, serverKind, version, showExperimental)
  const build = pickOrFirst(visibleBuilds, selectedBuild, (item) => item.id)
  const fabricLoaders = (catalog?.fabricLoaders ?? []).filter((item) => showExperimental || item.stable)
  const installers = (catalog?.fabricInstallers ?? []).filter((item) => showExperimental || item.stable)
  const visibleLoaderBuilds = catalogLoaderBuilds(catalog, serverKind, version, showExperimental)
  const loaderVersion = pickOrFirst<{ version: string }>(
    serverKind === "Fabric" ? fabricLoaders : visibleLoaderBuilds,
    selectedLoader,
    (item) => item.version
  )
  const installerVersion = pickOrFirst(installers, selectedInstaller, (item) => item.version)
  const hostTotalMemoryLimitMb = systemInfo
    ? systemInfo.memoryAllocationLimitBytes / 1024 ** 2
    : DEFAULT_MEMORY_LIMIT_MB
  const supportedMemoryLimitMb = systemInfo
    ? memoryLimitMb(systemInfo.memoryAllocationLimitBytes)
    : memoryLimitMb(DEFAULT_MEMORY_LIMIT_MB * 1024 ** 2)
  const effectiveMemoryMb = clampMemoryMb(memoryMb, supportedMemoryLimitMb, MEMORY_MIN_MB)
  const memoryCapacityAvailable = supportedMemoryLimitMb >= MEMORY_MIN_MB
  const {
    register,
    handleSubmit,
    control,
    setValue,
    setError,
    formState: { errors, isSubmitting, dirtyFields },
  } = useForm<CreateFields>({
    mode: "onChange",
    resolver: zodResolver(createSchema),
    defaultValues: {
      name: restored?.name ?? suggestion.name,
      port: restored?.port ?? suggestion.port,
      eulaAccepted: false,
    },
  })
  const [eula, name, port] = useWatch({ control, name: ["eulaAccepted", "name", "port"] })
  const isGate = creationPath === "Gate"
  const selectedName = isGate ? gateName : name
  const selectedPort = isGate ? gatePort : port
  const conflicts = creationConflicts(servers, selectedName, selectedPort)
  const invalid = createSchema.safeParse({ name: selectedName, port: selectedPort, eulaAccepted: false })
  const gateErrors = invalid.error?.flatten().fieldErrors
  const blocked = !invalid.success || Boolean(conflicts.name || conflicts.port)
  useEffect(() => {
    if (!dirtyFields.name && !restored?.name) setValue("name", suggestion.name)
    if (!dirtyFields.port && !restored?.port) setValue("port", suggestion.port)
  }, [dirtyFields.name, dirtyFields.port, restored, suggestion.name, suggestion.port, setValue])
  useRetainFields("creation", { name, port, gateName, gatePort, memoryMb, javaRuntimeId: javaId })

  const staged =
    velocity || isGate
      ? undefined
      : source === "CustomJar"
        ? customJar
        : source === "Modpack"
          ? packInspection
          : undefined
  const { expired, remaining } = useExpiry(staged?.expiresAt)
  const check = useQuery({
    queryKey: ["creation-upload-check", source, staged?.expiresAt],
    enabled: step === "confirm" && !!staged && !expired,
    queryFn: async ({ signal }) => (await api.checkImport(source === "Modpack", staged!.token, signal)).expiresAt,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })
  const uploadReady = !staged || (!expired && !check.isError && !check.isFetching && check.isSuccess)
  const catalogNeeded = !isGate && (velocity || source === "Official")
  const staleBuild =
    catalogNeeded &&
    (Boolean(selectedVersion && selectedVersion !== version) ||
      Boolean((serverKind === "Paper" || velocity) && selectedBuild && selectedBuild !== build) ||
      Boolean(
        ["Fabric", "Forge", "NeoForge"].includes(serverKind) && selectedLoader && selectedLoader !== loaderVersion
      ) ||
      Boolean(serverKind === "Fabric" && selectedInstaller && selectedInstaller !== installerVersion))
  const staleJava = !!selectedJavaId && javaId !== selectedJavaId
  const gateStale = !!gateVersion && gateVersion !== selectedGateVersion
  const installations = servers.reduce((sum, s) => sum + s.memoryMb, 0)
  const activeMemory = servers
    .filter((s) => ["Running", "Starting", "Stopping", "BackingUp"].includes(s.state))
    .reduce((sum, s) => sum + s.memoryMb, 0)
  const steps = creationPaths[creationPath]
  const index = steps.indexOf(step)
  const previous = steps[index - 1]
  const next = steps[index + 1]
  const distributionReady = velocity
    ? true
    : source === "Modpack"
      ? Boolean(packInspection)
      : source === "CustomJar"
        ? Boolean(customJar && version)
        : serverKind === "Fabric"
          ? Boolean(loaderVersion && installerVersion)
          : serverKind === "Forge" || serverKind === "NeoForge"
            ? Boolean(loaderVersion)
            : true
  const versionReady = Boolean(
    version && distributionReady && !staleBuild && !expired && (!catalogNeeded || !catalogQuery.isError)
  )
  const runtimeReady = Boolean(
    javaId && !staleJava && !javaQuery.isError && memoryCapacityAvailable && !system.isPending
  )
  const canAdvance = step === "type" || (step === "version" ? versionReady : versionReady && runtimeReady)
  const submitReady = versionReady && runtimeReady && uploadReady && !blocked
  const findJob = useMutation({
    mutationFn: (id: string) => api.jobByRequest(id),
    onSuccess: (job, requestId) => {
      clearConfirmation(requestId)
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      queryClient.setQueryData(["job", job.id], job)
      if (job.serverId) navigate(`/servers/${job.serverId}/creating/${job.id}`)
      else navigate(`/activity?job=${job.id}`)
    },
    onError: () => toast.message("No confirmation yet. Check Activity or look up this job again before starting another installation."),
  })
  async function create<T extends object>(
    type: string,
    body: T,
    send: (value: T & { clientRequestId: string }) => Promise<{ id: string; serverId?: string | null }>
  ) {
    if (unknownRequest && !identify.matches(type, body)) {
      review.current?.focus()
      review.current?.scrollIntoView({ block: "center" })
      toast.error("Review the previous request before starting a different installation.")
      return
    }
    const request = identify(type, body)
    rememberRequest(queryClient, "creation", type, request.clientRequestId)
    try {
      const job = await send(request)
      if (!job.serverId) throw new ApiError("Check the queued installation in Activity.", 0, "OUTCOME_UNKNOWN")
      clearConfirmation(request.clientRequestId)
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      navigate(`/servers/${job.serverId}/creating/${job.id}`)
    } catch (error) {
      if (error instanceof ApiError && (error.code === "OUTCOME_UNKNOWN" || error.code === "REQUEST_ID_CONFLICT")) {
        setUnknownRequest(request.clientRequestId)
        return
      }
      clearConfirmation(request.clientRequestId)
      toast.error(error instanceof Error ? error.message : "Could not create this server.")
    }
  }

  async function submit(values: CreateFields) {
    if (!submitReady || isSubmitting) return
    if (staged && uploadExpired(staged.expiresAt)) {
      setStep("version")
      toast.error("Upload expired. Choose the file again.")
      return
    }
    if (!velocity && !values.eulaAccepted) {
      setError("eulaAccepted", { message: "You must accept the Minecraft EULA." })
      return
    }
    const base = { ...values, eulaAccepted: !velocity, javaRuntimeId: javaId, memoryMb: effectiveMemoryMb, startOnBoot }
    if (!velocity && source === "Modpack" && packInspection)
      return create(
        "pack",
        {
          ...base,
          eulaAccepted: true as const,
          importToken: packInspection.token,
          selectedOptionalFiles: [...selectedOptionalFiles].sort(),
        },
        api.createModpackServer
      )
    return create(
      "server",
      {
        ...base,
        kind: serverKind,
        version,
        includeExperimental: showExperimental,
        ...(serverKind === "CustomJar" && customJar ? { customJarImportToken: customJar.token } : {}),
        ...((serverKind === "Paper" || serverKind === "Velocity") && build ? { build } : {}),
        ...(serverKind === "Fabric" ? { loaderVersion, installerVersion } : {}),
        ...(serverKind === "Forge" || serverKind === "NeoForge" ? { loaderVersion } : {}),
      },
      api.createServer
    )
  }

  async function submitGate() {
    if (blocked || gateStale || !selectedGateVersion || gateSubmitting) return
    setGateSubmitting(true)
    try {
      await create(
        "gate",
        { name: gateName.trim(), port: gatePort, startOnBoot: gateStartOnBoot, version: selectedGateVersion },
        api.createGateServer
      )
    } finally {
      setGateSubmitting(false)
    }
  }

  function advance() {
    if (!next || !canAdvance) return
    if (step === "version" && catalogNeeded) {
      setSelectedVersion(version)
      setSelectedBuild(build)
      setSelectedLoader(loaderVersion)
      setSelectedInstaller(installerVersion)
    }
    if (step === "runtime") setSelectedJavaId(javaId)
    setStep(next)
  }
  function resetBuild() {
    setSelectedVersion("")
    setSelectedBuild("")
    setSelectedLoader("")
    setSelectedInstaller("")
    setSelectedJavaId("")
  }
  const footer = (
    <>
      <Button disabled={!previous || isSubmitting || gateSubmitting} onClick={() => previous && setStep(previous)}>
        Back
      </Button>
      {next ? (
        <Button key="continue" type="button" variant="primary" disabled={!canAdvance} onClick={advance}>
          Continue
          <ArrowRightIcon size={18} />
        </Button>
      ) : isGate ? (
        <Button
          variant="primary"
          loading={gateSubmitting}
          disabled={blocked || gateStale || !selectedGateVersion || gateVersions.isError}
          onClick={() => void submitGate()}
        >
          Create Gate server
        </Button>
      ) : (
        <Button
          variant="primary"
          form="create-form"
          type="submit"
          loading={isSubmitting}
          disabled={!submitReady || (!eula && !velocity)}
        >
          {velocity ? "Create proxy" : "Create server"}
        </Button>
      )}
    </>
  )

  return (
    <Page
      size="narrow"
      title={
        step === "gate" ? "Create Gate Proxy" : velocity && step !== "type" ? "Create Velocity proxy" : "Create server"
      }
      description={
        isGate
          ? "Install a verified Minekube Gate proxy as a managed server."
          : velocity
            ? "Install a verified PaperMC Velocity proxy as a managed server."
            : "Install a verified server core, a custom JAR, or a Modrinth modpack."
      }
    >
      <div className="flex w-full max-w-3xl flex-col gap-5">
        {step !== "type" && !gateSubmitting && !isSubmitting && !findJob.isPending && <DraftGuard />}
        {restored && (
          <p role="status" className="text-sm text-kumo-subtle">
            Server name, port and memory restored. Review your choices and reselect any uploads.
          </p>
        )}
        <Stepper steps={steps.map((id) => creationSteps[id].title)} current={index + 1} />
        {unknownRequest && (
          <div tabIndex={-1} ref={review} role="alert" aria-label="Installation confirmation">
            <Banner
              title="Previous request unconfirmed"
              variant="alert"
              description="Check whether the installation exists before starting another one."
              action={
                <div className="flex flex-wrap gap-2">
                  <Button loading={findJob.isPending} onClick={() => findJob.mutate(unknownRequest)}>
                    Look up job
                  </Button>
                  <LinkButton href="/activity?view=jobs" target="_blank" rel="noopener">
                    Open Activity
                  </LinkButton>
                  <Button disabled={findJob.isPending} onClick={() => clearConfirmation(unknownRequest)}>
                    I checked Activity
                  </Button>
                </div>
              }
            />
          </div>
        )}
        {step !== "type" && <QueryFeedback query={roster} title="Cannot check managed names or ports" />}
        {staged && step !== "type" && (
          <Banner
            variant={expired ? "alert" : "default"}
            title={
              expired
                ? "Upload expired"
                : `Upload expires at ${new Date(staged.expiresAt).toLocaleTimeString()} · ${remaining} min left`
            }
            description={
              expired
                ? "Choose the upload again. The rest of your form is preserved."
                : check.isFetching
                  ? "Checking availability…"
                  : undefined
            }
            action={
              expired || check.isError ? (
                <Button
                  onClick={() => {
                    setStep("version")
                    if (source === "Modpack") setPackInspection(undefined)
                    else jarUpload.reset()
                  }}
                >
                  Choose again
                </Button>
              ) : undefined
            }
          />
        )}
        {step === "confirm" && staged && <QueryFeedback query={check} title="Couldn’t verify the staged upload" />}
        {step !== "type" && staleBuild && (
          <ErrorBanner
            title="Your selected release is no longer listed"
            description="Review the available version, build and loader before continuing."
            onRetry={() => {
              resetBuild()
              setStep("version")
            }}
            retryLabel="Review releases"
          />
        )}
        {step !== "type" && catalogNeeded && versions.length > 0 && (
          <QueryFeedback query={catalogQuery} title="Catalog refresh failed" />
        )}
        {staleJava && (step === "runtime" || step === "confirm") && (
          <ErrorBanner
            title="Selected Java is no longer available"
            onRetry={() => {
              setSelectedJavaId("")
              setStep("runtime")
            }}
            retryLabel="Choose Java"
          />
        )}
        <Section
          title={creationSteps[step].title}
          description={(velocity && velocityStepDescriptions[step]) || creationSteps[step].description}
          footer={<div className="flex w-full items-center justify-between gap-3">{footer}</div>}
        >
          <div>
            {step === "type" && (
              <FormStack>
                <ChoiceField label="Server category">
                  {(labelId) => (
                    <ChoiceCards
                      aria-labelledby={labelId}
                      value={category}
                      options={categoryOptions}
                      onValueChange={(next) => {
                        resetBuild()
                        setCategory(next)
                        if (next === "Regular") {
                          setSource("Official")
                          setMemoryMb(4096)
                        } else if (proxySoftware === "Velocity") setMemoryMb(VELOCITY_MEMORY_MB)
                      }}
                    />
                  )}
                </ChoiceField>
                {category === "Regular" ? (
                  <>
                    <ChoiceField label="Installation source">
                      {(labelId) => (
                        <ChoiceCards
                          aria-labelledby={labelId}
                          className="@2xl/section:grid-cols-3"
                          value={source}
                          options={sourceOptions}
                          onValueChange={(v) => {
                            resetBuild()
                            setSource(v)
                          }}
                        />
                      )}
                    </ChoiceField>
                    {source === "Official" && (
                      <ChoiceField label="Server core">
                        {(labelId) => (
                          <ChoiceCards
                            aria-labelledby={labelId}
                            className="@2xl/section:grid-cols-3"
                            value={kind as (typeof coreOptions)[number]["value"]}
                            options={coreOptions}
                            onValueChange={(v) => {
                              resetBuild()
                              setKind(v)
                            }}
                          />
                        )}
                      </ChoiceField>
                    )}
                  </>
                ) : (
                  <>
                    <ChoiceField label="Proxy software">
                      {(labelId) => (
                        <ChoiceCards
                          aria-labelledby={labelId}
                          value={proxySoftware}
                          options={proxyOptions}
                          onValueChange={(next) => {
                            resetBuild()
                            setProxySoftware(next)
                            setMemoryMb(next === "Velocity" ? VELOCITY_MEMORY_MB : 4096)
                          }}
                        />
                      )}
                    </ChoiceField>
                    <Banner
                      icon={<InfoCircleFilledIcon />}
                      title={proxySoftware === "Velocity" ? "Velocity" : "Minekube Gate"}
                      description={
                        proxySoftware === "Velocity"
                          ? "Velocity installs from PaperMC’s verified downloads and runs on Java. Add backends and player forwarding after it is created."
                          : "Gate uses a separate two-step setup and keeps its files and forwarding secrets private."
                      }
                    />
                  </>
                )}
              </FormStack>
            )}

            {step === "gate" && (
              <FormStack>
                <Select
                  label="Gate version"
                  className="w-full"
                  loading={gateVersions.isPending}
                  placeholder="Choose a stable Gate release"
                  description="The newest stable release is selected by default. Downloads are checked against Minekube's SHA-256 manifest."
                  items={(gateVersions.data ?? []).map((value) => ({ value, label: value }))}
                  value={selectedGateVersion}
                  onValueChange={(value) => value && setGateVersion(value as string)}
                />
                {gateVersions.isError && (
                  <ErrorBanner
                    title="Gate releases unavailable"
                    description={gateVersions.error.message}
                    onRetry={() => void gateVersions.refetch()}
                  />
                )}
                {gateStale && (
                  <ErrorBanner
                    title="Gate release no longer available"
                    onRetry={() => setGateVersion(selectedGateVersion)}
                    retryLabel={`Choose ${selectedGateVersion}`}
                  />
                )}
                <Input
                  label="Server name"
                  error={conflicts.name ?? gateErrors?.name?.[0]}
                  value={gateName}
                  onChange={(event) => setGateName(event.target.value)}
                />
                <Input
                  label="Real local listener port"
                  error={conflicts.port ?? gateErrors?.port?.[0]}
                  type="number"
                  min={1024}
                  max={65535}
                  value={gatePort}
                  onChange={(event) => setGatePort(Number(event.target.value))}
                  description="This locally bound port is conflict-checked. The advertised external address can use a different NAT, SRV, or forwarded port."
                />
                <SwitchField
                  id="gate-start-on-boot"
                  label="Start on boot"
                  description="Start this Gate instance whenever the managed runtime starts."
                  checked={gateStartOnBoot}
                  onCheckedChange={setGateStartOnBoot}
                />
              </FormStack>
            )}

            {step === "version" && !velocity && source === "Modpack" && (
              <ModpackPicker
                inspection={packInspection}
                selectedOptionalFiles={selectedOptionalFiles}
                onChange={(value, optional) => {
                  setPackInspection(value)
                  setSelectedOptionalFiles(optional)
                }}
              />
            )}

            {step === "version" && !velocity && source === "CustomJar" && (
              <FormStack>
                <Input
                  label="Minecraft version"
                  placeholder="For example, 1.21.8"
                  value={selectedVersion}
                  onChange={(event) => {
                    setSelectedJavaId("")
                    setSelectedVersion(event.target.value)
                  }}
                  description="Required for Java compatibility and server metadata."
                />
                <FileInput
                  label="Executable server JAR"
                  accept=".jar,application/java-archive"
                  pending={jarUpload.isPending}
                  fileName={customJar?.fileName}
                  onFile={(file) => jarUpload.mutate(file)}
                  description="A readable ZIP-format JAR with a Main-Class manifest. Uploads expire after one hour and can only be used once."
                />
                {customJar && (
                  <Banner
                    icon={<CircleCheckFilledIcon />}
                    title={customJar.fileName}
                    description="Ready to install as Custom JAR."
                  />
                )}
              </FormStack>
            )}

            {step === "version" && velocity && (
              <FormStack>
                <SwitchField
                  id="experimental"
                  label="Show experimental versions"
                  description="Includes snapshot versions and beta builds."
                  checked={showExperimental}
                  onCheckedChange={setShowExperimental}
                />
                {showExperimental && (
                  <Banner
                    variant="alert"
                    icon={<AlertTriangleFilledIcon />}
                    title="Experimental proxy build"
                    description="Snapshot and beta builds can break plugins or disconnect players. Back up velocity.toml before using them."
                  />
                )}
                {!catalogLoading && !versions.length ? (
                  <ErrorBanner
                    title="Velocity versions unavailable"
                    description="PaperMC’s download service could not be reached. Check the panel’s network connection and retry."
                    onRetry={() => void catalogQuery.refetch()}
                  />
                ) : (
                  <Select
                    label="Velocity version"
                    className="w-full"
                    loading={catalogLoading}
                    placeholder="Choose a version"
                    items={versions.map((item) => ({ value: item, label: item }))}
                    value={version}
                    onValueChange={(value) => {
                      if (value) {
                        resetBuild()
                        setSelectedVersion(value as string)
                      }
                    }}
                  />
                )}
                {visibleBuilds.length > 0 && (
                  <Select
                    label="Velocity build"
                    className="w-full"
                    items={visibleBuilds.map((item) => ({
                      value: item.id,
                      label: `${item.id} · ${item.channel}${item.experimental ? " (experimental)" : ""}`,
                    }))}
                    value={build}
                    onValueChange={(value) => value && setSelectedBuild(value as string)}
                  />
                )}
              </FormStack>
            )}

            {step === "version" && !velocity && source === "Official" && (
              <FormStack>
                <SwitchField
                  id="experimental"
                  label="Show experimental versions"
                  description="Includes snapshots, unstable loader tools, and non-recommended builds."
                  checked={showExperimental}
                  onCheckedChange={setShowExperimental}
                />
                {showExperimental && (
                  <Banner
                    variant="alert"
                    icon={<AlertTriangleFilledIcon />}
                    title="Experimental server core"
                    description="Snapshots and unstable builds can corrupt worlds or break plugins. Back up important data before using them."
                  />
                )}
                {!catalogLoading && !versions.length ? (
                  <ErrorBanner
                    title="Catalog unavailable"
                    description="Check the panel’s network connection and retry."
                    onRetry={() => void catalogQuery.refetch()}
                  />
                ) : (
                  <Select
                    label="Minecraft version"
                    className="w-full"
                    loading={catalogLoading}
                    placeholder="Choose a release"
                    items={versions.map((item) => ({ value: item, label: item }))}
                    value={version}
                    onValueChange={(value) => {
                      if (value) {
                        resetBuild()
                        setSelectedVersion(value as string)
                      }
                    }}
                  />
                )}
                {serverKind === "Paper" && visibleBuilds.length > 0 && (
                  <Select
                    label="Paper build"
                    className="w-full"
                    items={visibleBuilds.map((item) => ({
                      value: item.id,
                      label: `${item.id} · ${item.channel}${item.experimental ? " (experimental)" : ""}`,
                    }))}
                    value={build}
                    onValueChange={(value) => value && setSelectedBuild(value as string)}
                  />
                )}
                {serverKind === "Fabric" && (
                  <div className="grid gap-5 @xl/section:grid-cols-2">
                    <Select
                      label="Fabric loader"
                      className="w-full"
                      placeholder="Choose loader"
                      items={fabricLoaders.map((item) => ({
                        value: item.version,
                        label: `${item.version}${item.stable ? "" : " (unstable)"}`,
                      }))}
                      value={loaderVersion}
                      onValueChange={(value) => value && setSelectedLoader(value as string)}
                    />
                    <Select
                      label="Fabric installer"
                      className="w-full"
                      placeholder="Choose installer"
                      items={installers.map((item) => ({
                        value: item.version,
                        label: `${item.version}${item.stable ? "" : " (unstable)"}`,
                      }))}
                      value={installerVersion}
                      onValueChange={(value) => value && setSelectedInstaller(value as string)}
                    />
                  </div>
                )}
                {(serverKind === "Forge" || serverKind === "NeoForge") && (
                  <Select
                    label={`${serverKind} version`}
                    className="w-full"
                    placeholder={`Choose ${serverKind} version`}
                    items={visibleLoaderBuilds.map((item) => ({
                      value: item.version,
                      label: `${item.version} · ${item.channel}${item.experimental ? " (experimental)" : ""}`,
                    }))}
                    value={loaderVersion}
                    onValueChange={(value) => value && setSelectedLoader(value as string)}
                  />
                )}
              </FormStack>
            )}

            {step === "runtime" && (
              <FormStack>
                {javaQuery.isPending ? (
                  <Skeleton className="h-16" />
                ) : javaQuery.isError ? (
                  <QueryFeedback query={javaQuery} title="Java discovery unavailable" />
                ) : compatibleJava.length ? (
                  <Select
                    label="Java runtime"
                    className="w-full"
                    placeholder="Choose Java"
                    items={compatibleJava.map((item) => ({
                      value: item.id,
                      label: `Java ${item.major} · ${item.vendor}`,
                    }))}
                    value={javaId}
                    onValueChange={(value) => value && setSelectedJavaId(value as string)}
                  />
                ) : (
                  <ErrorBanner
                    title={`Java ${requiredJava}+ is required`}
                    description="Install a compatible Java runtime on the host, then rescan from the Java page."
                  />
                )}
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <p className="basis-full text-kumo-subtle">
                    {serverKind} {version} requires Java {requiredJava}
                    {serverKind === "Forge" && requiredJava === 8 ? " exactly" : " or newer"}.
                  </p>
                  <Button loading={rescan.isPending} onClick={() => rescan.mutate()}>
                    Rescan Java
                  </Button>
                  <a className="text-kumo-link underline" href="/java" target="_blank" rel="noreferrer">
                    Add Java in a new tab
                  </a>
                </div>
                <QueryFeedback query={system} title="Host capacity unknown" />
                {selectedRuntime && (
                  <Banner
                    icon={<CircleCheckFilledIcon />}
                    title="Compatible runtime found"
                    description={
                      <span className="font-mono text-sm [overflow-wrap:anywhere]">
                        {selectedRuntime.path} · Java {selectedRuntime.major}
                      </span>
                    }
                  />
                )}
                {memoryCapacityAvailable ? (
                  <MemoryField
                    valueMb={effectiveMemoryMb}
                    limitMb={supportedMemoryLimitMb}
                    onChange={(value) => setMemoryMb(clampMemoryMb(value, supportedMemoryLimitMb, MEMORY_MIN_MB))}
                    description={
                      <>
                        {systemInfo
                          ? `Java can use additional memory outside the heap. Maximum selectable heap size: ${gib(supportedMemoryLimitMb)}.`
                          : "Host capacity unknown. The slider uses a temporary estimate."}
                        {roster.data && (
                          <span className="mt-1 block">
                            {gib(activeMemory)} assigned to active servers · {gib(installations)} configured across all
                            servers.
                          </span>
                        )}
                        {systemInfo && activeMemory + effectiveMemoryMb > hostTotalMemoryLimitMb && (
                          <span className="block text-kumo-warning">
                            Starting this server now could exceed the host limit.
                          </span>
                        )}
                        {velocity && (
                          <span className="mt-2 block">
                            {gib(VELOCITY_MEMORY_MB)} is the starting heap for a small proxy. Increase it for more
                            players or heavier plugins.{" "}
                            <a
                              className="inline-flex items-center gap-1 font-medium text-kumo-link hover:underline"
                              href={VELOCITY_HEAP_GUIDE_URL}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Velocity heap guidance
                              <ExternalLinkIcon aria-hidden="true" />
                              <span className="sr-only"> (opens in a new tab)</span>
                            </a>
                          </span>
                        )}
                      </>
                    }
                  />
                ) : (
                  <ErrorBanner
                    title="Not enough allocatable host RAM"
                    description={`A server needs at least a 0.5 GiB heap, but the host has ${gib(hostTotalMemoryLimitMb)}.`}
                  />
                )}
              </FormStack>
            )}

            {step === "confirm" && (
              <form
                id="create-form"
                onSubmit={(event) => void handleSubmit(submit)(event)}
                noValidate
                className="flex flex-col gap-5"
              >
                <div className="grid gap-5 @xl/section:grid-cols-[minmax(0,1fr)_10rem]">
                  <Input label="Server name" error={conflicts.name ?? errors.name?.message} {...register("name")} />
                  <Input
                    label={velocity ? "Listener port" : "Game port"}
                    type="number"
                    min={1024}
                    max={65535}
                    error={conflicts.port ?? errors.port?.message}
                    {...register("port", { valueAsNumber: true })}
                  />
                </div>
                <SwitchField
                  id="create-start-on-boot"
                  label="Start on boot"
                  description="Start this server when the managed runtime starts."
                  checked={startOnBoot}
                  onCheckedChange={setStartOnBoot}
                />
                <div className="flex flex-col gap-3 rounded-lg bg-kumo-elevated p-4">
                  <h3 className="font-medium">Review installation</h3>
                  <DetailList
                    className="grid-cols-1 @xl/section:grid-cols-2"
                    items={[
                      {
                        label: "Source",
                        value: velocity
                          ? "PaperMC · Velocity"
                          : source === "Modpack"
                            ? `${packInspection?.name} ${packInspection?.version} · ${packInspection?.source}`
                            : customJar && source === "CustomJar"
                              ? customJar.fileName
                              : `Official · ${kind}`,
                      },
                      {
                        label: "Release",
                        value: [
                          serverKind,
                          version,
                          (velocity || serverKind === "Paper") &&
                            (build ? `build ${build}` : "latest compatible build"),
                        ]
                          .filter(Boolean)
                          .join(" · "),
                      },
                      ...(!velocity && source === "Modpack" && packInspection
                        ? [
                            { label: "Pack loader", value: packInspection.loaderVersion || serverKind },
                            {
                              label: "Optional files",
                              value: `${selectedOptionalFiles.length} · ${formatBytes(packInspection.optionalFiles.filter((f) => selectedOptionalFiles.includes(f.path)).reduce((sum, f) => sum + f.size, 0))}`,
                            },
                          ]
                        : !velocity && ["Fabric", "Forge", "NeoForge"].includes(serverKind)
                          ? [
                              {
                                label: "Loader",
                                value: `${loaderVersion}${serverKind === "Fabric" ? " · installer " + installerVersion : ""}`,
                              },
                            ]
                          : []),
                      {
                        label: "Runtime",
                        value: selectedRuntime
                          ? `Java ${selectedRuntime.major} · ${selectedRuntime.vendor}`
                          : "Unavailable",
                      },
                      { label: "Heap", value: gib(effectiveMemoryMb) },
                    ]}
                  />
                  {catalogNeeded && showExperimental && (
                    <p className="text-sm text-kumo-warning">
                      Experimental versions are enabled. Confirm the release and build.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" onClick={() => setStep("version")}>
                      Edit release
                    </Button>
                    <Button type="button" size="sm" onClick={() => setStep("runtime")}>
                      Edit runtime
                    </Button>
                  </div>
                </div>
                {velocity ? (
                  <Banner
                    icon={<InfoCircleFilledIcon />}
                    title="No EULA required"
                    description="Velocity is open-source proxy software and runs no Minecraft world. Each backend server keeps its own EULA."
                  />
                ) : (
                  <div className="flex flex-col gap-1.5 rounded-lg bg-kumo-elevated p-4 ring ring-kumo-hairline">
                    <Checkbox
                      label="I accept the Minecraft EULA"
                      checked={eula}
                      variant={errors.eulaAccepted ? "error" : "default"}
                      onCheckedChange={(checked) =>
                        setValue("eulaAccepted", checked === true, { shouldValidate: true })
                      }
                    />
                    <p className="pl-6 text-sm text-kumo-subtle">
                      Read the{" "}
                      <a
                        href="https://www.minecraft.net/eula"
                        className="text-kumo-link underline"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Minecraft EULA
                      </a>{" "}
                      before accepting. This writes eula=true for this server.
                    </p>
                    {errors.eulaAccepted && (
                      <p className="pl-6 text-sm text-kumo-danger">{errors.eulaAccepted.message}</p>
                    )}
                  </div>
                )}
              </form>
            )}
          </div>
        </Section>
      </div>
    </Page>
  )
}

export function ServerCreationPage() {
  const { serverId = "", jobId = "" } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const job = useQuery({
    queryKey: ["job", jobId],
    queryFn: ({ signal }) => api.job(jobId, signal),
    enabled: Boolean(jobId),
    refetchInterval: (query) => {
      const state = query.state.data?.state
      return isTerminalJob(state) ? false : 1_000
    },
  })
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    enabled: Boolean(serverId),
    refetchInterval: isTerminalJob(job.data?.state) ? false : 2_000,
  })

  useEffect(() => {
    if (job.data?.state !== "Completed") return
    void queryClient.invalidateQueries({ queryKey: ["servers"] })
    void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
    navigate(`/servers/${serverId}`, { replace: true })
  }, [job.data?.state, navigate, queryClient, serverId])

  const retry = useMutation({
    mutationFn: () => api.retryJob(jobId),
    onSuccess: (next) => {
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      navigate(`/servers/${serverId}/creating/${next.id}`, { replace: true })
    },
    onError: (error) => {
      toast.error(error.message)
      void job.refetch()
    },
  })
  const stopped = jobPhase(job.data?.state) === "unsuccessful"
  const canceled = job.data?.state === "Canceled"
  const progress = job.data?.progress ?? 0
  const message = canceled
    ? "Installation canceled"
    : (job.data?.message ?? (job.isLoading ? "Preparing installation" : "Waiting for an update"))
  const serverName = server.data?.name ?? "your server"

  return (
    <Page
      size="narrow"
      title={`Creating ${serverName}`}
      description={
        stopped
          ? "The installation has ended. Open the server to review its state."
          : "MC Panel is downloading, verifying, and configuring the server. This page updates automatically."
      }
    >
      <div className="w-full max-w-3xl">
        <Section
          title={stopped ? "Installation stopped" : "Installation in progress"}
          description={
            server.data
              ? `${kindDescription(server.data)} · Port ${server.data.port}`
              : `Installation job ${jobId.slice(0, 8)}`
          }
          actions={
            stopped ? (
              <Badge variant="error" appearance="dot">
                {job.data?.state}
              </Badge>
            ) : job.data?.state === "Queued" ? (
              <Badge variant="neutral" appearance="dot">
                Queued
              </Badge>
            ) : (
              <StatusBadge state="Installing" />
            )
          }
          footer={
            <div className="flex w-full flex-wrap items-center justify-between gap-3">
              {!stopped && (
                <p className="text-sm text-kumo-subtle">
                  You can leave this page; installation continues in the background.
                </p>
              )}
              <div className="flex gap-2">
                {job.isError && <Button onClick={() => void job.refetch()}>Retry</Button>}
                {stopped ? (
                  <LinkButton href={`/servers/${serverId}`} variant="primary">
                    Open server
                  </LinkButton>
                ) : (
                  <LinkButton href="/" variant="secondary">
                    View dashboard
                  </LinkButton>
                )}
              </div>
            </div>
          }
        >
          <div className="flex items-center gap-4">
            {server.data ? <ServerAvatar server={server.data} className="size-12" /> : <Skeleton className="size-12" />}
            <div className="min-w-0">
              <p className="font-medium text-kumo-default">{job.data?.state === "Queued" ? "Queued" : message}</p>
              <p className="text-sm text-kumo-subtle">
                {canceled
                  ? "You can return to the server overview."
                  : stopped
                    ? "Review the error below before opening the server."
                    : "Large mod loaders can take a few minutes to finish."}
              </p>
            </div>
          </div>
          <QueryFeedback query={server} title="Server details unavailable" />
          <ProgressBar label="Installation progress" value={progress} tone={stopped ? "danger" : "default"} />
          {stopped && !canceled && (
            <ErrorBanner
              title="Could not create the server"
              description={job.data?.error ?? "The installation failed before it completed."}
            />
          )}
          {stopped && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-kumo-subtle">
                {job.data?.canRetry
                  ? "Retry starts a new job using the original request."
                  : (job.data?.retryUnavailableReason ??
                    (job.data?.type === "InstallModpack" || server.data?.kind === "CustomJar"
                      ? "Choose a fresh upload or pack version before starting over."
                      : "Review the failure before creating another server."))}{" "}
                The server registration may still reserve the name and port. Preserve any existing files before deleting
                a failed registration from its overview.
              </p>
              <div className="flex flex-wrap gap-2">
                {job.data?.canRetry ? (
                  <Button variant="primary" loading={retry.isPending} onClick={() => retry.mutate()}>
                    Retry installation
                  </Button>
                ) : (
                  <LinkButton href="/create">Start over</LinkButton>
                )}
                <LinkButton href={`/activity?job=${jobId}`}>View job</LinkButton>
                {server.data && <LinkButton href={`/servers/${serverId}/console`}>Inspect logs</LinkButton>}
              </div>
            </div>
          )}
          {job.isError && (
            <ErrorBanner
              title="Progress is unavailable"
              description={job.error instanceof Error ? job.error.message : "Could not load the installation job."}
            />
          )}
        </Section>
      </div>
    </Page>
  )
}
