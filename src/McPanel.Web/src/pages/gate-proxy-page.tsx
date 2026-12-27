import { useLiveUpdates, useServerInterval } from "@/hooks/use-panel-updates"
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react"
import { category, categoryNames, gateIssues, gateMinimum, type GateIssue } from "@/lib/gate-validation"
import { GateResources } from "@/components/gate-resources"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { GateStatus } from "@/components/gate-status"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useParams, useSearchParams } from "react-router-dom"
import { Badge, Banner, Button, Checkbox, Input, InputArea, Label, Select, Tabs } from "@cloudflare/kumo"
import {
  AlertCircleFilledIcon,
  ChevronDownIcon,
  CopyIcon,
  InfoCircleFilledIcon,
  KeyIcon,
  RefreshIcon,
  SparklesIcon,
} from "@/components/icons"
import { useProxySecret } from "@/hooks/use-proxy-secret"
import { api } from "@/lib/api"
import { toast } from "@/lib/toast"
import {
  gateWriteDraft,
  type GateClassicConfigurationDto,
  type GateConfigurationWriteDto,
  type GateForwardingMode,
  type GateMode,
  type GateStatusDto,
  type ServerSummaryDto,
} from "@/lib/contracts"
import { FieldLabel, SegmentedControl, SwitchField } from "@/components/controls"
import { ProxyDraft } from "@/components/proxy-draft"
import { useProxyDraft } from "@/hooks/use-proxy-draft"
import { ErrorBanner, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { GateBackendChecks } from "@/components/gate-backend-checks"
import { ConfirmDialog } from "@/components/modal"
import { MotdEditor } from "@/components/motd-editor"
import { Page } from "@/components/page"
import { Section } from "@/components/section"

type KeysOf<V> = { [K in keyof GateClassicConfigurationDto]-?: GateClassicConfigurationDto[K] extends V ? K : never }[keyof GateClassicConfigurationDto]
type Option = { value: string; label: string }

type ClassicField =
  | { kind: "bool"; key: KeysOf<boolean>; id: string; label: string; description: string }
  | {
      kind: "text"
      key: KeysOf<string | null | undefined>
      id: string
      label: string
      description: string
      placeholder?: string
      nullable?: boolean
    }
  | {
      kind: "number"
      key: KeysOf<number>
      id: string
      label: string
      description: string
      min?: number
      max?: number
      step?: number
    }
  | { kind: "select"; key: KeysOf<string>; label: string; description: string; options: readonly Option[] }
  | { kind: "lines"; key: KeysOf<string[]>; id: string; label: string; description: string; rows: number; hint: string }
  | {
      kind: "textarea"
      key: KeysOf<string>
      id: string
      label: string
      description: string
      rows: number
      mono?: boolean
      hint?: string
    }

const Validation = createContext<{ issues: GateIssue[]; focus?: GateIssue }>({ issues: [] })
const advancedFor = (key: string) => {
  if (key.startsWith("via")) return "Via overrides"
  if (key.startsWith("bedrock")) return "Bedrock overrides"
  if (key === "sessionServerUrl") return "Authentication details"
  if (key.startsWith("compression")) return "Packet compression"
}
const classicTabs = ["players", "status", "compatibility", "network"]
const forwardingKinds: GateForwardingMode[] = ["Velocity", "BungeeGuard", "Legacy", "None"]
const viaModes: readonly Option[] = [{ value: "subprocess", label: "Subprocess" }, { value: "embedded", label: "Embedded" }]
const managedEngines: readonly Option[] = [{ value: "geyserlite", label: "Geyserlite" }, { value: "java", label: "Java Geyser Standalone" }]

const authDetailFields: readonly ClassicField[] = [
  { kind: "text", key: "sessionServerUrl", id: "gate-session-server", label: "Session server URL", description: "Optional absolute HTTP(S) hasJoined endpoint for a Mojang-compatible authentication service. Leave empty to use Gate’s default.", placeholder: "Default Mojang session server", nullable: true },
  { kind: "bool", key: "onlineModeKickExistingPlayers", id: "gate-kick-existing", label: "Kick duplicate existing players", description: "Allow a newly authenticated premium account to replace an existing connection using the same player name." },
  { kind: "bool", key: "shouldPreventClientProxyConnections", id: "gate-prevent-client-proxies", label: "Prevent client proxy connections", description: "Send the connecting player IP to Mojang during authentication for proxy-prevention checks. This can reject users connecting through privacy services." },
]

const playerCommandFields: readonly ClassicField[] = [
  { kind: "bool", key: "bungeePluginChannelEnabled", id: "gate-bungee-channel", label: "Bungee plugin channel", description: "Expose BungeeCord-compatible plugin messaging to backends. Disable this when backend servers are not fully trusted." },
  { kind: "bool", key: "builtinCommands", id: "gate-builtins", label: "Built-in commands", description: "Enable Gate’s built-in proxy commands, including server switching in Classic mode." },
  { kind: "bool", key: "requireBuiltinCommandPermissions", id: "gate-command-permissions", label: "Require command permissions", description: "Require explicit permission checks before players can use Gate’s built-in commands." },
  { kind: "bool", key: "announceProxyCommands", id: "gate-announce-commands", label: "Announce proxy commands", description: "Declare Gate’s proxy commands to Minecraft 1.13+ clients so they appear in command suggestions." },
]

const viaOverridePairs: ReadonlyArray<readonly ClassicField[]> = [
  [
    { kind: "text", key: "viaBind", id: "gate-via-bind", label: "Internal bind", description: "Internal host and port used by ViaLite subprocess mode. Port 0 lets the operating system select an available loopback port.", placeholder: "127.0.0.1:0", nullable: true },
    { kind: "text", key: "viaVersion", id: "gate-via-version", label: "Artifact version", description: "Pin a specific ViaLite artifact version. Leave empty to use the latest compatible version selected by Gate.", placeholder: "Latest compatible", nullable: true },
  ],
  [
    { kind: "text", key: "viaLibraryPath", id: "gate-via-library", label: "Library override", description: "Load ViaLite from this local shared-library path instead of Gate’s managed artifact.", placeholder: "/opt/vialite/libvialite.so", nullable: true },
    { kind: "text", key: "viaBinaryPath", id: "gate-via-binary", label: "Binary override", description: "Run ViaLite from this local executable path instead of Gate’s managed artifact.", placeholder: "/opt/vialite/vialite", nullable: true },
  ],
]

const bedrockCoreFields: readonly ClassicField[] = [
  { kind: "text", key: "bedrockGeyserListenAddress", id: "gate-geyser-listen", label: "Geyser listen address", description: "Host and port where Gate expects the Geyser connection. This must be reachable from the Gate process.", placeholder: "localhost:25567" },
  { kind: "text", key: "bedrockUsernameFormat", id: "gate-bedrock-username", label: "Username format", description: "Template used to distinguish Bedrock player names. It must include %s, which Gate replaces with the original username.", placeholder: "_%s" },
  { kind: "text", key: "bedrockFloodgateKeyPath", id: "gate-floodgate-key", label: "Floodgate key path", description: "Path to this Gate instance’s Floodgate public key, relative to the instance unless an absolute path is supplied.", placeholder: "floodgate.pem" },
]

const geyserliteOverridePairs: ReadonlyArray<readonly ClassicField[]> = [
  [
    { kind: "text", key: "bedrockManagedLibraryPath", id: "gate-geyserlite-library", label: "Geyserlite library override", description: "Load Geyserlite from this local shared-library path instead of Gate’s managed artifact.", placeholder: "Optional shared library", nullable: true },
    { kind: "text", key: "bedrockManagedBinaryPath", id: "gate-geyserlite-binary", label: "Geyserlite binary override", description: "Run Geyserlite from this local executable path instead of Gate’s managed artifact.", placeholder: "Optional executable", nullable: true },
  ],
  [
    { kind: "text", key: "bedrockManagedMirror", id: "gate-geyserlite-mirror", label: "Geyserlite mirror", description: "Optional alternate release mirror used for managed Geyserlite artifacts.", placeholder: "Optional release mirror", nullable: true },
    { kind: "text", key: "bedrockManagedVersion", id: "gate-geyserlite-version", label: "Geyserlite version", description: "Pin a specific Geyserlite artifact version. Leave empty to use Gate’s latest compatible version.", placeholder: "Latest compatible", nullable: true },
  ],
]

const timeoutFields: readonly ClassicField[] = [
  { kind: "text", key: "connectionTimeout", id: "gate-connect-timeout", label: "Connection timeout", description: "Maximum time Gate waits while opening a backend connection. Use a Go-style duration such as 5s or 500ms.", placeholder: "5s" },
  { kind: "text", key: "readTimeout", id: "gate-read-timeout", label: "Read timeout", description: "Maximum idle read time for a network connection before Gate considers it unresponsive. Use a Go-style duration such as 30s.", placeholder: "30s" },
]

const packetRateFields: readonly ClassicField[] = [
  { kind: "text", key: "packetLimiterInterval", id: "gate-packet-window", label: "Packet window", description: "Time window used to measure each player connection’s packet and byte rate.", placeholder: "7s" },
  { kind: "number", key: "packetsPerSecond", id: "gate-packet-rate", label: "Packets per second", description: "Maximum average packets per second per connection. Use zero or a negative value to disable this limiter." },
  { kind: "number", key: "bytesPerSecond", id: "gate-byte-rate", label: "Bytes per second", description: "Maximum average bytes per second per connection. Use zero or a negative value to disable this limiter." },
]

const compressionFields: readonly ClassicField[] = [
  { kind: "number", key: "compressionThreshold", id: "gate-compression-threshold", label: "Compression threshold", description: "Compress Java packets at or above this size in bytes. Use -1 to disable packet compression.", min: -1 },
  { kind: "number", key: "compressionLevel", id: "gate-compression-level", label: "Compression level", description: "Zlib compression level from 0 to 9. Use -1 to let Gate’s compression library choose its default.", min: -1, max: 9 },
]

const diagnosticFields: readonly ClassicField[] = [
  { kind: "bool", key: "debug", id: "gate-debug", label: "Debug logging", description: "Write detailed troubleshooting information to the Gate console. This substantially increases log volume." },
  { kind: "bool", key: "logPingRequests", id: "gate-log-pings", label: "Log ping requests", description: "Write every multiplayer server-list ping to Gate’s log. This can create substantial log volume on public servers." },
  { kind: "textarea", key: "shutdownReason", id: "gate-shutdown-reason", label: "Shutdown reason", description: "Message sent to connected players when this Gate instance shuts down or restarts.", rows: 3 },
]

export function GateProxyPage() {
  const { serverId = "" } = useParams()
  const [params, setParams] = useSearchParams()
  const requested = params.get("tab") ?? "general"
  const tab = classicTabs.includes(requested) || requested === "maintenance" ? requested : "general"
  const setTab = (value: string) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous)
        if (value === "general") next.delete("tab")
        else next.set("tab", value)
        return next
      },
      { replace: true, preventScrollReset: true }
    )
  const live = useLiveUpdates()
  const gate = useQuery({
    queryKey: ["gate", serverId],
    queryFn: ({ signal }) => api.gate(serverId, signal),
    refetchInterval: (query) => live && query.state.data?.runtime.state === "Stopped" ? false : 15_000,
  })
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  if (gate.isLoading || server.isLoading)
    return (
      <Page title="Gate settings" size="narrow">
        <SectionSkeleton rows={4} />
        <SectionSkeleton rows={3} />
      </Page>
    )
  if (!gate.data || !server.data)
    return (
      <Page title="Gate settings" size="narrow">
        <ErrorBanner
          title="Gate unavailable"
          description={gate.error instanceof Error ? gate.error.message : "This Gate server could not be loaded."}
          onRetry={() => { void gate.refetch(); void server.refetch() }}
        />
      </Page>
    )
  return (
    <GateSettings
      key={serverId}
      gate={gate.data}
      server={server.data}
      tab={tab}
      setTab={setTab}
      blocked={gate.isError || server.isError}
    >
      <QueryFeedback query={gate} title="Could not refresh Gate" />
      <QueryFeedback query={server} title="Could not refresh the server" />
    </GateSettings>
  )
}

function GateSettings({
  gate,
  server,
  tab,
  setTab,
  children,
  blocked,
}: {
  gate: GateStatusDto
  server: ServerSummaryDto
  tab: string
  setTab: (value: string) => void
  children: ReactNode
  blocked: boolean
}) {
  const queryClient = useQueryClient()
  const peers = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const [focus, requestFocus] = useState<GateIssue>()
  const [showStored, setShowStored] = useState(false)
  const refresh = () => {
    for (const queryKey of [
      ["gate", server.id],
      ["server", server.id],
      ["gate-backend-checks", server.id],
      ["servers"],
    ])
      void queryClient.invalidateQueries({ queryKey })
  }
  const [selectedVersion, setSelectedVersion] = useState("")
  const versions = useQuery({ queryKey: ["gate-versions"], queryFn: api.gateVersions })
  const targetVersion = versions.data?.includes(selectedVersion) ? selectedVersion : (versions.data?.[0] ?? "")
  const state = useProxyDraft(gateWriteDraft(gate, { memoryMb: server.memoryMb }))
  const { draft: form, setDraft: setForm } = state
  const save = useMutation({
    mutationFn: (submitted: GateConfigurationWriteDto) => api.saveGate(server.id, submitted),
    onSuccess: async (value, submitted) => {
      await queryClient.cancelQueries({ queryKey: ["gate", server.id], exact: true })
      state.commit(submitted, gateWriteDraft(value, { memoryMb: submitted.memoryMb ?? server.memoryMb }))
      queryClient.setQueryData(["gate", server.id], value)
      void queryClient.invalidateQueries({ queryKey: ["server", server.id] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      toast.success("Gate settings saved")
    },
    onError: (error) => {
      toast.error(error.message)
      void queryClient.invalidateQueries({ queryKey: ["gate", server.id] })
    },
  })
  const update = useMutation({
    mutationFn: (version: string) => api.updateGate(server.id, true, version),
    onSuccess: () => {
      toast("Gate version change queued")
      refresh()
    },
    onError: (error) => toast.error(error.message),
  })
  const activeConnections = Math.max(gate.runtime.activeConnections, gate.runtime.onlinePlayers)
  const setValue = <K extends keyof GateConfigurationWriteDto>(key: K, value: GateConfigurationWriteDto[K]) =>
    setForm((current) => ({ ...current, [key]: value }))
  const setClassic: SetClassic = (key, value) =>
    setForm((current) => ({ ...current, classic: { ...current.classic, [key]: value } }))
  const applyPhase = gate.configuration.lastApplyError
    ? "failed"
    : gate.configuration.configurationDirty
      ? "pending"
      : "applied"

  const watch = (server.activeAction === "gateupdate" ? server.activeJobId : null) ?? update.data?.id
  const watchedJob = useQuery({
    queryKey: ["job", watch],
    queryFn: ({ signal }) => api.job(watch!, signal),
    enabled: !!watch,
    initialData: watch && watch === update.data?.id ? update.data : undefined,
    refetchInterval: (query) => (isTerminalJob(query.state.data?.state) ? false : 1500),
  })
  const busy = !!server.activeJobId || update.isPending || (!!watch && !isTerminalJob(watchedJob.data?.state))
  const minimumMemoryMb = gateMinimum(form)
  const issues = gateIssues(form, gate, server, peers.data ?? [])
  const changed = [...new Set(state.changes.map(category))].map((name) => categoryNames[name])
  const memoryIssue = issues.find((item) => item.key === "memoryMb")
  const listenerIssue = issues.find((item) => item.key === "listenerPort")
  const lite = form.mode === "Lite"
  const showClassic = !lite || showStored
  const activeTab = !showClassic && classicTabs.includes(tab) ? "general" : tab
  const review = (issue: GateIssue) => {
    if (lite && issue.tab !== "general") setShowStored(true)
    requestFocus({ ...issue })
    setTab(issue.tab)
  }
  useLayoutEffect(() => {
    if (!focus || focus.tab !== activeTab) return
    const field = document.querySelector<HTMLElement>(`[data-gate-field="${focus.key}"]`)
    const input =
      field?.querySelector<HTMLElement>(
        "input:not([disabled]):not([type=hidden]),textarea,[role=switch],[role=combobox]"
      ) ??
      field?.querySelector<HTMLElement>("button:not([disabled]):not([data-base-ui-tooltip-trigger])") ??
      field
    input?.focus()
    input?.scrollIntoView?.({ block: "center" })
  }, [focus, activeTab])
  const tabs = [
    { value: "general", label: "General" },
    ...(showClassic
      ? [
          { value: "players", label: "Players" },
          { value: "status", label: "Server list" },
          { value: "compatibility", label: "Compatibility" },
          { value: "network", label: "Network" },
        ]
      : []),
    { value: "maintenance", label: "Maintenance" },
  ]
  const featureProps: GateFeatureProps = {
    serverId: server.id,
    serverName: server.name,
    gate,
    form,
    setValue,
    setClassic,
    dirty: state.dirty,
  }

  return (
    <Page
      title="Gate settings"
      size="narrow"
      description={`Configure how ${server.name} accepts players, connects to backends, and runs.`}
      actions={
        <>
          {applyPhase === "pending" && (
            <Badge variant="info" icon={<RefreshIcon className="size-3.5!" />}>
              Applying changes
            </Badge>
          )}
          <Button
            variant="primary"
            loading={save.isPending}
            disabled={!state.dirty || save.isPending || !!issues.length || blocked || !!state.conflicts.length || busy}
            onClick={() => save.mutate(form)}
          >
            Save settings
          </Button>
        </>
      }
    >
      {children}
      <ProxyDraft draft={state} allowSamePage />
      <QueryFeedback query={peers} title="Managed port assignments unavailable" />
      {save.isError && <ErrorBanner title="Gate settings were not saved" description={save.error.message} />}
      {!!changed.length && <p className="text-sm text-kumo-subtle">Changed sections · {changed.join(", ")}</p>}
      {(!!watch || activeTab === "maintenance") && (
        <GateStatus
          gate={gate}
          watch={watch}
          job={watchedJob}
          target={watch === update.data?.id ? update.variables : undefined}
          refresh={refresh}
        />
      )}
      {lite && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-kumo-subtle">
          <span>
            {showClassic
              ? "Classic fields are stored but inactive in Lite."
              : "Lite keeps the Classic configuration for later."}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setShowStored(!showStored)
              if (showStored) setTab("general")
            }}
          >
            {showStored ? "Hide stored settings" : "Review stored Classic settings"}
          </Button>
        </div>
      )}
      {Boolean(gate.connectionProblems?.length) && (
        <Banner
          role="alert"
          variant="error"
          icon={<AlertCircleFilledIcon />}
          title="Backend setup prevents joining"
          description={
            <span className="flex flex-col gap-1">
              {gate.connectionProblems?.map((warning) => (
                <span key={warning}>{warning}</span>
              ))}
            </span>
          }
        />
      )}
      {!!issues.length && (
        <div role="alert" className="grid gap-2 rounded-lg border border-kumo-line bg-kumo-base p-4 text-sm">
          <h2 className="font-medium">Review before saving</h2>
          {issues.map((issue, index) => (
            <div key={issue.key + index} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 flex-1 basis-64 text-kumo-danger">
                {categoryNames[issue.tab]} · {issue.message}
              </p>
              <Button size="sm" onClick={() => review(issue)}>
                {issue.key === "memoryMb" ? "Review RAM limit" : index === 0 ? "Review first field" : "Review field"}
              </Button>
            </div>
          ))}
        </div>
      )}
      {applyPhase === "failed" && (
        <Banner
          variant="error"
          icon={<AlertCircleFilledIcon />}
          title="Last apply failed"
          description={gate.configuration.lastApplyError ?? undefined}
        />
      )}
      <Tabs variant="underline" value={activeTab} onValueChange={setTab} tabs={tabs} />
      <Validation value={{ issues, focus }}>
        <div
          role="tabpanel"
          aria-label={tabs.find((item) => item.value === activeTab)?.label}
          className="flex flex-col gap-6"
        >
          {activeTab === "general" && (
            <>
              <Section title="Proxy mode and listener" description="Choose how players connect through Gate.">
                <div className="flex flex-col gap-5">
                  <div className="flex flex-col gap-2">
                    <Label>Proxy mode</Label>
                    <SegmentedControl
                      aria-label="Proxy mode"
                      value={form.mode}
                      onValueChange={(values) => {
                        const next = values[0] as GateMode | undefined
                        if (!next) return
                        setValue("mode", next)
                        setShowStored(false)
                        if (next === "Lite") setTab("general")
                      }}
                      options={[
                        { value: "Lite", label: "Lite" },
                        { value: "Classic", label: "Classic" },
                      ]}
                    />
                    <p className="text-sm text-kumo-subtle">
                      Lite routes players transparently to backends. Classic adds player authentication, server
                      switching, a custom server list, and cross-play.
                    </p>
                  </div>
                  <div data-gate-field="listenerPort" tabIndex={-1}>
                    <Input
                      label="Listener port"
                      aria-invalid={!!listenerIssue}
                      aria-describedby={listenerIssue ? "listener-port-hint" : undefined}
                      type="number"
                      min={1024}
                      max={65535}
                      value={form.listenerPort}
                      disabled={gate.runtime.state !== "Stopped" || server.state !== "Stopped"}
                      onChange={(event) => setValue("listenerPort", Number(event.target.value))}
                      description="The local port Gate listens on. Stop Gate before changing it."
                    />
                    {listenerIssue && (
                      <p id="listener-port-hint" className="mt-1 text-sm text-kumo-danger">
                        {listenerIssue.message}
                      </p>
                    )}
                  </div>
                </div>
              </Section>
              {form.mode === "Lite" && (
                <Banner
                  variant="secondary"
                  icon={<InfoCircleFilledIcon />}
                  title="Player features require Classic mode"
                  description="Players, Server list, Compatibility, and Network settings become available in Classic mode. Their saved values are kept while Lite is active."
                />
              )}
              <Section title="Resources and startup" description="Set Gate's memory budget and when it runs.">
                <div className="flex flex-col gap-5">
                  <div data-gate-field="memoryMb" tabIndex={-1}>
                    <Input
                      label="RAM limit (MiB)"
                      aria-invalid={!!memoryIssue}
                      aria-describedby={memoryIssue ? "gate-memory-hint" : undefined}
                      type="number"
                      min={minimumMemoryMb}
                      max={1_048_576}
                      step={64}
                      value={form.memoryMb ?? ""}
                      disabled={server.state !== "Stopped"}
                      onChange={(event) => setValue("memoryMb", Number(event.target.value))}
                      description={`Total RAM for Gate and its child processes. Minimum for the selected components: ${minimumMemoryMb} MiB. Stop Gate to change this limit.`}
                    />
                    {memoryIssue && (
                      <p id="gate-memory-hint" className="mt-1 text-sm text-kumo-danger">
                        {memoryIssue.message}
                      </p>
                    )}
                  </div>
                  <SwitchField
                    id="gate-start-on-boot"
                    label="Start on boot"
                    tooltip="Start this Gate server automatically when the host boots."
                    checked={Boolean(form.startOnBoot)}
                    onCheckedChange={(value) => setValue("startOnBoot", value)}
                  />
                  <SwitchField
                    id="gate-crash-recovery"
                    label="Crash recovery"
                    tooltip="Restart Gate automatically if it crashes."
                    checked={Boolean(form.crashRecovery)}
                    onCheckedChange={(value) => setValue("crashRecovery", value)}
                  />
                </div>
              </Section>
              <GateResources form={form} gate={gate} />
              <GateBackendChecks
                serverId={server.id}
                form={form}
                dirty={state.dirty}
                blocked={!!state.conflicts.length}
              />
            </>
          )}
          {activeTab === "players" && (
            <div className="flex flex-col gap-6">
              <PlayerSettings {...featureProps} />
            </div>
          )}
          {activeTab === "status" && (
            <div className="flex flex-col gap-6">
              <ServerListSettings {...featureProps} />
            </div>
          )}
          {activeTab === "compatibility" && (
            <div className="flex flex-col gap-6">
              <GateResources form={form} gate={gate} />
              <CompatibilitySettings {...featureProps} />
            </div>
          )}
          {activeTab === "network" && (
            <div className="flex flex-col gap-6">
              <NetworkSettings {...featureProps} />
            </div>
          )}
          {activeTab === "maintenance" && (
            <>
              <Section
                title="Gate version"
                description={`Installed version: ${gate.installation.version ?? server.version}. Choose a stable release to upgrade or downgrade.`}
              >
                <div className="flex flex-col gap-4">
                  {versions.isError ? (
                    <ErrorBanner
                      title="Gate releases unavailable"
                      description={versions.error.message}
                      onRetry={() => void versions.refetch()}
                    />
                  ) : (
                    <Select
                      label="Gate release"
                      className="w-full"
                      loading={versions.isPending}
                      placeholder="Choose a stable release"
                      items={(versions.data ?? []).map((value) => ({ value, label: value }))}
                      value={targetVersion}
                      onValueChange={(value) => value && setSelectedVersion(value as string)}
                      description="The current binary is retained for rollback. Older releases may not support every saved proxy setting or Minecraft version."
                    />
                  )}
                  <ConfirmDialog
                    trigger={
                      <Button
                        className="self-start"
                        icon={RefreshIcon}
                        disabled={
                          !targetVersion ||
                          versions.isError ||
                          targetVersion === gate.installation.version ||
                          busy ||
                          state.dirty ||
                          blocked ||
                          save.isPending
                        }
                      >
                        Change Gate version
                      </Button>
                    }
                    title={`Install Gate ${targetVersion}?`}
                    description={`${gate.runtime.state === "Running" ? "Gate will restart. " : ""}${gate.runtime.controlReady === false ? "Connection count is unavailable. Players may disconnect. " : activeConnections > 0 ? `${activeConnections} active connection(s) will be disconnected. ` : ""}The verified release replaces this instance's binary. Track the result in Activity.`}
                    confirmLabel="Queue version change"
                    onConfirm={() => update.mutate(targetVersion)}
                  />
                  {state.dirty && (
                    <p className="text-sm text-kumo-subtle">Save or discard the draft before changing the binary.</p>
                  )}
                </div>
              </Section>
              <GateBackendChecks
                serverId={server.id}
                form={form}
                dirty={state.dirty}
                blocked={!!state.conflicts.length}
              />
              {showClassic && (
                <Section
                  title="Logs and shutdown"
                  description="Choose what Gate logs and what players see when it stops."
                >
                  <ClassicFields fields={diagnosticFields} classic={form.classic} setClassic={setClassic} />
                </Section>
              )}
            </>
          )}
        </div>
      </Validation>
    </Page>
  )
}

type SetClassic = <K extends keyof GateClassicConfigurationDto>(key: K, value: GateClassicConfigurationDto[K]) => void
type GateFeatureProps = {
  serverId: string
  serverName: string
  dirty: boolean
  gate: GateStatusDto
  form: GateConfigurationWriteDto
  setValue: <K extends keyof GateConfigurationWriteDto>(key: K, value: GateConfigurationWriteDto[K]) => void
  setClassic: SetClassic
}

function PlayerSettings({ serverId, gate, form, setValue, setClassic, dirty }: GateFeatureProps) {
  const { classic } = form
  return (
    <>
      <Section
        title="Forwarding and authentication"
        description="Choose how Gate authenticates players and securely forwards their identity to backends."
      >
        <div className="flex flex-col gap-5">
          <div data-gate-field="classicForwardingMode" className="flex flex-col gap-2">
            <FieldLabel
              label="Forwarding mode"
              help="Velocity is recommended for compatible networks. BungeeGuard uses its own shared secret, Legacy has weaker identity guarantees, and None does not forward Java player identity."
            />
            <SegmentedControl
              aria-label="Forwarding mode"
              value={form.classicForwardingMode}
              onValueChange={(values) => values[0] && setValue("classicForwardingMode", values[0] as GateForwardingMode)}
              options={forwardingKinds.map((kind) => ({ value: kind, label: kind }))}
            />
          </div>
          <SecretControls
            key={form.classicForwardingMode}
            serverId={serverId}
            kind={form.classicForwardingMode === "BungeeGuard" ? "bungeeguard" : "velocity"}
            enabled={form.classicForwardingMode === "Velocity" || form.classicForwardingMode === "BungeeGuard"}
            hasSecret={
              form.classicForwardingMode === "BungeeGuard"
                ? gate.configuration.hasBungeeGuardSecret
                : gate.configuration.hasVelocitySecret
            }
          />
          <ClassicFields
            fields={[
              {
                kind: "bool",
                key: "onlineMode",
                id: "gate-online-mode",
                label: "Online mode",
                description:
                  "Authenticate Java players with Mojang before they enter the proxy. Keep this enabled for public premium servers.",
              },
              {
                kind: "bool",
                key: "forceKeyAuthentication",
                id: "gate-key-auth",
                label: "Force key authentication",
                description: "Enforce the player public-key security standard introduced in Minecraft 1.19.",
              },
            ]}
            classic={classic}
            setClassic={setClassic}
          />
        </div>
      </Section>
      <AdvancedSettings
        title="Authentication details"
        description="Duplicate logins, session services, and client proxy checks."
      >
        <ClassicFields fields={authDetailFields} classic={classic} setClassic={setClassic} />
      </AdvancedSettings>
      <Section
        title="Player commands"
        description="Control server switching, command permissions, and backend plugin messages."
      >
        <ClassicFields fields={playerCommandFields} classic={classic} setClassic={setClassic} />
      </Section>
      <GateBackendChecks serverId={serverId} form={form} dirty={dirty} />
    </>
  )
}

function ServerListSettings({ serverName, form, setClassic }: GateFeatureProps) {
  const retained = useRetainedField()
  const { classic } = form
  return (
    <>
      <Section
        title="Server list appearance"
        description="Choose what Java players see in their multiplayer server list."
      >
        <div className="flex flex-col gap-5">
          <div data-gate-field="motd">
            <MotdEditor value={classic.motd} serverName={serverName} onChange={(value) => setClassic("motd", value)} />
          </div>
          <ClassicFields
            className="grid gap-4 @xl/section:grid-cols-2"
            fields={[
              {
                kind: "number",
                key: "showMaxPlayers",
                id: "gate-show-max",
                label: "Displayed maximum players",
                description:
                  "The capacity advertised in the multiplayer list. This is cosmetic and does not enforce a player limit.",
                min: 0,
              },
              {
                kind: "text",
                key: "favicon",
                id: "gate-favicon",
                label: "Favicon path or data URL",
                description:
                  "A 64×64 server-list image, supplied as a local path or PNG data URL. Leave empty to use Gate’s built-in icon.",
                placeholder: "server-icon.png or data:image/png;base64,…",
                nullable: true,
              },
            ]}
            classic={classic}
            setClassic={setClassic}
          />
          <div className="grid gap-4 @xl/section:grid-cols-2">
            <ClassicFieldItem
              field={{
                kind: "bool",
                key: "announceForge",
                id: "gate-announce-forge",
                label: "Announce Forge compatibility",
                description: "Present Gate as Forge/FML-compatible in Java server-list status responses.",
              }}
              classic={classic}
              setClassic={setClassic}
            />
          </div>
        </div>
      </Section>
      <Section
        title="Query service"
        description="Share server status with external lists and monitoring tools over UDP."
      >
        <ClassicFields
          fields={[
            {
              kind: "bool",
              key: "queryEnabled",
              id: "gate-query-enabled",
              label: "Enable GameSpy query",
              description:
                "Answer Minecraft GameSpy 4 status queries over UDP for external server-list and monitoring tools.",
            },
            ...(classic.queryEnabled || retained("queryPort")
              ? ([
                  {
                    kind: "bool",
                    key: "queryShowPlugins",
                    id: "gate-query-plugins",
                    label: "Show plugins in query",
                    description:
                      "Include the proxy’s plugin information in query responses. Disable this to expose less implementation detail.",
                  },
                  {
                    kind: "number",
                    key: "queryPort",
                    id: "gate-query-port",
                    label: "Query UDP port",
                    description:
                      "The local UDP port used by the GameSpy query listener. Ensure the host firewall allows it if external tools need access.",
                    min: 1,
                    max: 65535,
                  },
                ] as const)
              : []),
          ]}
          classic={classic}
          setClassic={setClassic}
        />
      </Section>
    </>
  )
}

function useRetainedField() {
  const { issues, focus } = useContext(Validation)
  return (prefix: string) =>
    Boolean(focus?.key.startsWith(prefix) || issues.some((item) => item.key.startsWith(prefix)))
}

function CompatibilitySettings({ gate, form, setClassic }: GateFeatureProps) {
  const retained = useRetainedField()
  const showBedrock = form.classic.bedrockEnabled || retained("bedrock")
  const javaErrors =
    retained("bedrockManagedJarUrl") || retained("bedrockManagedJava") || retained("bedrockManagedData")
  const nativeErrors =
    retained("bedrockManagedVersion") ||
    retained("bedrockManagedMirror") ||
    retained("bedrockManagedBinary") ||
    retained("bedrockManagedLibrary")
  const { classic } = form
  return (
    <>
      <Section
        title="Java versions"
        description="Let Java clients join backends running a different supported Minecraft version."
      >
        <ClassicFields
          fields={[
            {
              kind: "bool",
              key: "viaEnabled",
              id: "gate-via-enabled",
              label: "Via protocol translation",
              description:
                "Start ViaLite so Java clients and backends on different supported protocol versions can communicate. A Gate restart is required after changing this.",
            },
            ...(classic.viaEnabled
              ? [
                  {
                    kind: "select",
                    key: "viaMode",
                    label: "Via mode",
                    description:
                      "Subprocess is the recommended mode and supports dynamically registered backends. Embedded loads ViaLite into the Gate process.",
                    options: viaModes,
                  } as const,
                ]
              : []),
          ]}
          classic={classic}
          setClassic={setClassic}
        />
      </Section>
      {(classic.viaEnabled || retained("via")) && (
        <AdvancedSettings title="Via overrides" description="Custom artifacts, downloads, and the internal listener.">
          <div className="flex flex-col gap-5">
            {viaOverridePairs.map((pair, index) => (
              <ClassicFields
                key={index}
                className="grid gap-4 @xl/section:grid-cols-2"
                fields={pair}
                classic={classic}
                setClassic={setClassic}
              />
            ))}
            <ClassicFields
              fields={[
                {
                  kind: "text",
                  key: "viaMirror",
                  id: "gate-via-mirror",
                  label: "Artifact mirror",
                  description:
                    "Optional alternate release mirror used to discover and download managed ViaLite artifacts.",
                  placeholder: "Optional release mirror",
                  nullable: true,
                },
                {
                  kind: "bool",
                  key: "viaOffline",
                  id: "gate-via-offline",
                  label: "Via offline mode",
                  description:
                    "Disable ViaLite artifact lookups and downloads. Any configured library or binary must already exist locally.",
                },
              ]}
              classic={classic}
              setClassic={setClassic}
            />
          </div>
        </AdvancedSettings>
      )}
      <Section title="Bedrock cross-play" description="Let Bedrock Edition players join through Geyser and Floodgate.">
        <div className="flex flex-col gap-5">
          <ClassicFields
            fields={[
              {
                kind: "bool",
                key: "bedrockEnabled",
                id: "gate-bedrock-enabled",
                label: "Bedrock cross-play",
                description:
                  "Run or connect Geyser and Floodgate so Bedrock Edition players can join this Classic Java proxy.",
              },
              ...(classic.bedrockEnabled
                ? [
                    {
                      kind: "bool",
                      key: "bedrockManagedEnabled",
                      id: "gate-managed-geyser",
                      label: "Manage Geyser",
                      description:
                        "Let Gate start, stop, and supervise the selected Geyser implementation instead of connecting to one managed separately.",
                    } as const,
                  ]
                : []),
              ...(classic.bedrockEnabled && classic.bedrockManagedEnabled
                ? [
                    {
                      kind: "select",
                      key: "bedrockManagedEngine",
                      label: "Managed engine",
                      description:
                        "Geyserlite is Gate’s native managed integration. Java Geyser Standalone downloads and runs the official standalone JAR.",
                      options: managedEngines,
                    } as const,
                    ...(classic.bedrockManagedEngine === "geyserlite"
                      ? [
                          {
                            kind: "select",
                            key: "bedrockManagedMode",
                            label: "Geyserlite mode",
                            description:
                              "Subprocess isolates Geyserlite in a child process. Embedded loads its library directly into Gate.",
                            options: viaModes,
                          } as const,
                        ]
                      : []),
                  ]
                : []),
            ]}
            classic={classic}
            setClassic={setClassic}
          />
          {showBedrock && (
            <ClassicFields
              className="grid gap-4 @3xl/section:grid-cols-3"
              fields={bedrockCoreFields}
              classic={classic}
              setClassic={setClassic}
            />
          )}
        </div>
      </Section>
      {showBedrock && (
        <AdvancedSettings
          title="Bedrock overrides"
          description="Managed artifacts, Geyser configuration, and backend identity forwarding."
        >
          <div className="flex flex-col gap-5">
            {((classic.bedrockManagedEnabled && classic.bedrockManagedEngine === "java") || javaErrors) && (
              <>
                <ClassicFieldItem
                  field={{
                    kind: "text",
                    key: "bedrockManagedJarUrl",
                    id: "gate-geyser-jar",
                    label: "Geyser Standalone JAR URL",
                    description: "HTTPS address used to download the managed Geyser Standalone JAR.",
                    nullable: true,
                  }}
                  classic={classic}
                  setClassic={setClassic}
                />
                <ClassicFields
                  className="grid gap-4 @xl/section:grid-cols-2"
                  fields={[
                    {
                      kind: "text",
                      key: "bedrockManagedDataDirectory",
                      id: "gate-geyser-data",
                      label: "Geyser data directory",
                      description: "Working data directory for the managed Java Geyser process.",
                      placeholder: ".geyser",
                    },
                    {
                      kind: "text",
                      key: "bedrockManagedJavaPath",
                      id: "gate-geyser-java",
                      label: "Java executable",
                      description:
                        "Java executable used to start Geyser Standalone. A command name uses the runtime PATH; an absolute path pins a specific Java installation.",
                      placeholder: "java",
                    },
                  ]}
                  classic={classic}
                  setClassic={setClassic}
                />
                <ClassicFieldItem
                  field={{
                    kind: "bool",
                    key: "bedrockManagedAutoUpdate",
                    id: "gate-geyser-update",
                    label: "Automatically update Geyser",
                    description: "Allow Gate to replace the managed Geyser Standalone JAR when an update is available.",
                  }}
                  classic={classic}
                  setClassic={setClassic}
                />
              </>
            )}
            {((classic.bedrockManagedEnabled && classic.bedrockManagedEngine === "geyserlite") || nativeErrors) && (
              <>
                {geyserliteOverridePairs.map((pair, index) => (
                  <ClassicFields
                    key={index}
                    className="grid gap-4 @xl/section:grid-cols-2"
                    fields={pair}
                    classic={classic}
                    setClassic={setClassic}
                  />
                ))}
                <ClassicFieldItem
                  field={{
                    kind: "bool",
                    key: "bedrockManagedOffline",
                    id: "gate-geyserlite-offline",
                    label: "Geyserlite offline mode",
                    description:
                      "Disable Geyserlite artifact lookups and downloads. Configured files must already exist locally.",
                  }}
                  classic={classic}
                  setClassic={setClassic}
                />
              </>
            )}
            <ClassicFields
              fields={[
                {
                  kind: "lines",
                  key: "bedrockManagedExtraArguments",
                  id: "gate-geyser-args",
                  label: "Extra managed process arguments",
                  description:
                    "Arguments appended to the managed Geyser process exactly as separate values, without shell interpretation.",
                  rows: 3,
                  hint: "One argument per line.",
                },
                {
                  kind: "textarea",
                  key: "bedrockConfigOverridesJson",
                  id: "gate-geyser-overrides",
                  label: "Geyser config overrides",
                  description:
                    "JSON object merged into Gate’s generated Geyser configuration. Values here override generated defaults and should be used only for options not exposed above.",
                  rows: 7,
                  mono: true,
                  hint: 'For example: {"bedrock":{"port":19132}}',
                },
                {
                  kind: "bool",
                  key: "bedrockBackendFloodgateEnabled",
                  id: "gate-backend-floodgate",
                  label: "Forward Floodgate identity to backends",
                  description:
                    "Forward Floodgate identity to selected backends sharing this Gate instance’s Floodgate key. This requires Velocity or None forwarding.",
                },
              ]}
              classic={classic}
              setClassic={setClassic}
            />
            {classic.bedrockBackendFloodgateEnabled && (
              <div className="flex flex-col gap-2">
                <FieldLabel
                  label="Floodgate-aware backends"
                  help="Only checked backends receive Floodgate identity. Each must be configured with the same Floodgate key."
                />
                <div className="grid gap-2 @xl/section:grid-cols-2">
                  {gate.routes.map((route) => {
                    const checked = classic.bedrockBackendFloodgateServerIds.includes(route.serverId)
                    return (
                      <label key={route.serverId} className="flex cursor-pointer items-start gap-3 rounded-lg p-3 ring ring-kumo-hairline hover:bg-kumo-tint">
                        <Checkbox
                          className="mt-0.5"
                          checked={checked}
                          onCheckedChange={(value) => setClassic("bedrockBackendFloodgateServerIds", value
                            ? [...new Set([...classic.bedrockBackendFloodgateServerIds, route.serverId])]
                            : classic.bedrockBackendFloodgateServerIds.filter((item) => item !== route.serverId))}
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="text-sm font-medium text-kumo-default">{route.serverName}</span>
                          <span className="font-mono text-xs text-kumo-subtle">{route.backendAddress}</span>
                        </span>
                      </label>
                    )
                  })}
                </div>
                {gate.routes.length === 0 && <p className="text-sm text-kumo-subtle">Add backends before enabling backend Floodgate forwarding.</p>}
              </div>
            )}
          </div>
        </AdvancedSettings>
      )}
    </>
  )
}

function NetworkSettings({ form, setClassic }: GateFeatureProps) {
  const retained = useRetainedField()
  const { classic } = form
  return (
    <>
      <Section title="Connections and failover" description="Control backend connection timeouts, transfers, and recovery after a disconnect.">
        <div className="flex flex-col gap-5">
          <ClassicFieldItem field={{ kind: "bool", key: "failoverOnUnexpectedServerDisconnect", id: "gate-failover", label: "Fail over after unexpected disconnect", description: "Try the configured default backend when the player’s current backend disconnects unexpectedly." }} classic={classic} setClassic={setClassic} />
          <ClassicFields className="grid gap-4 @xl/section:grid-cols-2" fields={timeoutFields} classic={classic} setClassic={setClassic} />
          <ClassicFieldItem field={{ kind: "bool", key: "acceptTransfers", id: "gate-accept-transfers", label: "Accept transfer packets", description: "Allow Minecraft 1.20.5+ clients to be transferred to this Gate instance by another server." }} classic={classic} setClassic={setClassic} />
        </div>
      </Section>
      <Section title="Traffic limits" description="Limit connections, logins, and packet traffic.">
        <div className="flex flex-col gap-5">
          <div className="grid gap-4 @3xl/section:grid-cols-2">
            <QuotaFields
              prefix="connections"
              title="Connection quota"
              description="Rate-limit new TCP connections per IP block before login begins."
              classic={classic}
              setClassic={setClassic}
            />
            <QuotaFields
              prefix="logins"
              title="Login quota"
              description="Rate-limit completed login attempts per IP block to reduce automated abuse."
              classic={classic}
              setClassic={setClassic}
            />
          </div>
          <ClassicFields
            className="grid gap-4 @3xl/section:grid-cols-3"
            fields={packetRateFields}
            classic={classic}
            setClassic={setClassic}
          />
        </div>
      </Section>
      <Section
        title="PROXY protocol"
        description="Preserve client addresses through trusted load balancers or send PROXY headers to backends."
      >
        <ClassicFields
          fields={[
            {
              kind: "bool",
              key: "proxyProtocol",
              id: "gate-proxy-protocol",
              label: "Accept PROXY protocol",
              description:
                "Require a valid PROXY header on incoming player connections. Enable only when all traffic reaches Gate through a compatible trusted proxy.",
            },
            {
              kind: "bool",
              key: "proxyProtocolBackend",
              id: "gate-proxy-backend",
              label: "Send PROXY protocol to backends",
              description:
                "Prepend a PROXY header when Gate opens a backend connection. Every selected backend must support it.",
            },
            ...(classic.proxyProtocol || retained("proxyProtocolTrustedProxies")
              ? [
                  {
                    kind: "lines",
                    key: "proxyProtocolTrustedProxies",
                    id: "gate-trusted-proxies",
                    label: "Trusted upstreams",
                    description:
                      "IP addresses or CIDR blocks allowed to assert a client address. Never trust all public addresses unless direct access to Gate is blocked.",
                    rows: 6,
                    hint: "One IP address or CIDR block per line.",
                  } as const,
                ]
              : []),
          ]}
          classic={classic}
          setClassic={setClassic}
        />
      </Section>
      <AdvancedSettings title="Packet compression" description="Tune compression to balance CPU use and bandwidth.">
        <ClassicFields
          className="grid gap-4 @xl/section:grid-cols-2"
          fields={compressionFields}
          classic={classic}
          setClassic={setClassic}
        />
      </AdvancedSettings>
    </>
  )
}

function AdvancedSettings({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children: ReactNode
}) {
  const { focus } = useContext(Validation)
  const [selection, choose] = useState<{ open: boolean; at?: GateIssue }>({ open: false })
  const open = (focus && focus !== selection.at && advancedFor(focus.key) === title) || selection.open
  return (
    <Section
      title={title}
      description={description}
      actions={
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} ${title.toLowerCase()}`}
          onClick={() => choose({ open: !open, at: focus })}
        >
          <ChevronDownIcon size={16} className={open ? "rotate-180 transition-transform" : "transition-transform"} />
          {open ? "Hide options" : "Show options"}
        </Button>
      }
      contentClassName={open ? undefined : "hidden"}
    >
      {open && children}
    </Section>
  )
}

function ClassicFields({
  fields,
  classic,
  setClassic,
  className = "flex flex-col gap-5",
}: {
  fields: readonly ClassicField[]
  classic: GateClassicConfigurationDto
  setClassic: SetClassic
  className?: string
}) {
  return (
    <div className={className}>
      {fields.map((field) => (
        <ClassicFieldItem key={field.key} field={field} classic={classic} setClassic={setClassic} />
      ))}
    </div>
  )
}

type ClassicItemProps = { field: ClassicField; classic: GateClassicConfigurationDto; setClassic: SetClassic }
function ClassicFieldItem(props: ClassicItemProps) {
  const issue = useContext(Validation).issues.find((item) => item.key === props.field.key)
  const hint = issue ? `gate-problem-${issue.key}` : undefined
  return (
    <div className="min-w-0" data-gate-field={props.field.key} tabIndex={-1}>
      <ClassicControl {...props} hint={hint} />
      {issue && (
        <p id={hint} className="mt-1 text-sm text-kumo-danger">
          {issue.message}
        </p>
      )}
    </div>
  )
}

function ClassicControl({ field, classic, setClassic, hint }: ClassicItemProps & { hint?: string }) {
  const validity = { "aria-invalid": !!hint, "aria-describedby": hint }
  switch (field.kind) {
    case "bool":
      return (
        <SwitchField
          id={field.id}
          label={field.label}
          tooltip={field.description}
          checked={classic[field.key]}
          onCheckedChange={(value) => setClassic(field.key, value)}
        />
      )
    case "text":
      return (
        <div className="flex flex-col gap-2">
          <FieldLabel htmlFor={field.id} label={field.label} help={field.description} />
          <Input
            {...validity}
            id={field.id}
            aria-label={field.label}
            value={classic[field.key] ?? ""}
            placeholder={field.placeholder}
            onChange={(event) =>
              setClassic(field.key, (field.nullable ? event.target.value || null : event.target.value) as never)
            }
          />
        </div>
      )
    case "number":
      return (
        <div className="flex flex-col gap-2">
          <FieldLabel htmlFor={field.id} label={field.label} help={field.description} />
          <Input
            {...validity}
            id={field.id}
            aria-label={field.label}
            type="number"
            value={classic[field.key]}
            min={field.min}
            max={field.max}
            step={field.step}
            onChange={(event) => setClassic(field.key, Number(event.target.value))}
          />
        </div>
      )
    case "select":
      return (
        <div className="flex flex-col gap-2">
          <FieldLabel label={field.label} help={field.description} />
          <Select aria-label={field.label} className="w-full" items={field.options.map((option) => ({ ...option }))} value={classic[field.key]} onValueChange={(nextValue) => nextValue && setClassic(field.key, nextValue as string)} />
        </div>
      )
    case "lines":
      return (
        <div className="flex flex-col gap-2">
          <FieldLabel htmlFor={field.id} label={field.label} help={field.description} />
          <InputArea
            {...validity}
            id={field.id}
            className="font-mono text-sm"
            rows={field.rows}
            value={classic[field.key].join("\n")}
            onChange={(event) => setClassic(field.key, event.target.value.split(/\r?\n/))}
          />
          <p className="text-sm text-kumo-subtle">{field.hint}</p>
        </div>
      )
    case "textarea":
      return (
        <div className="flex flex-col gap-2">
          <FieldLabel htmlFor={field.id} label={field.label} help={field.description} />
          <InputArea
            {...validity}
            id={field.id}
            className={field.mono ? "font-mono text-sm" : undefined}
            rows={field.rows}
            value={classic[field.key]}
            onChange={(event) => setClassic(field.key, event.target.value)}
          />
          {field.hint && <p className="text-sm text-kumo-subtle">{field.hint}</p>}
        </div>
      )
  }
}

function QuotaFields({ prefix, title, description, classic, setClassic }: {
  prefix: "connections" | "logins"; title: string; description: string; classic: GateClassicConfigurationDto; setClassic: SetClassic
}) {
  const enabledKey = `${prefix}QuotaEnabled` as const
  return (
    <fieldset className="flex flex-col gap-4 rounded-lg p-4 ring ring-kumo-hairline">
      <legend className="px-1 text-base font-semibold text-kumo-default">{title}</legend>
      <div className="flex flex-col gap-4">
        <ClassicFieldItem field={{ kind: "bool", key: enabledKey, id: `gate-${prefix}-quota`, label: "Enabled", description }} classic={classic} setClassic={setClassic} />
        {classic[enabledKey] && (
          <ClassicFields className="grid gap-4 @3xl/section:grid-cols-3" fields={[
            { kind: "number", key: `${prefix}QuotaOps`, id: `gate-${prefix}-ops`, label: "Operations / second", description: "Sustained number of operations permitted per second for each tracked IP block.", min: 0.0001, step: 0.1 },
            { kind: "number", key: `${prefix}QuotaBurst`, id: `gate-${prefix}-burst`, label: "Burst", description: "Short burst capacity allowed above the sustained rate before requests are limited.", min: 1 },
            { kind: "number", key: `${prefix}QuotaMaxEntries`, id: `gate-${prefix}-entries`, label: "Cached IP blocks", description: "Maximum number of IP blocks retained in the limiter cache.", min: 1 },
          ]} classic={classic} setClassic={setClassic} />
        )}
      </div>
    </fieldset>
  )
}

function SecretControls({
  serverId,
  kind,
  enabled,
  hasSecret,
}: {
  serverId: string
  kind: "velocity" | "bungeeguard"
  enabled: boolean
  hasSecret: boolean
}) {
  const { secret, copy, changed, pending, show, generate } = useProxySecret(serverId, kind)
  const label = kind === "velocity" ? "Velocity" : "BungeeGuard"
  if (!enabled) return null
  const secretPresent = hasSecret || changed || Boolean(secret)
  return (
    <div data-secret className="flex flex-col gap-3 rounded-lg bg-kumo-elevated p-4 ring ring-kumo-hairline">
      <FieldLabel
        label={`${label} secret`}
        help={`Shared secret used to prove player identity to ${label}-configured backends. Keep it private and update every affected backend after rotating it.`}
      />
      <p className="-mt-1 text-sm text-kumo-subtle">
        {secretPresent
          ? "A secret is configured. Reveal it to copy into compatible backends, or generate a replacement."
          : "Generate a secret before starting Gate with this forwarding mode."}
      </p>
      {secretPresent && (
        <Input
          aria-label={`${label} secret value`}
          className="font-mono"
          type={secret ? "text" : "password"}
          readOnly
          value={secret ?? "Secret is hidden"}
        />
      )}
      {secret && <p className="text-sm text-kumo-subtle">Hidden after copying, leaving this tab or 30 seconds.</p>}
      {changed && (
        <p role="status" className="text-sm">
          Update this value on every affected backend. Recheck settings and restart the affected backends, then verify
          Gate.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {secretPresent && (
          <Button icon={KeyIcon} loading={pending} onClick={show}>
            {secret ? "Hide" : "Reveal"}
          </Button>
        )}
        {secretPresent && (
          <Button icon={CopyIcon} disabled={!secret || pending} onClick={(event) => void copy(event.currentTarget)}>
            Copy
          </Button>
        )}
        {secretPresent ? (
          <ConfirmDialog
            trigger={
              <Button icon={SparklesIcon} disabled={pending}>
                Generate new secret
              </Button>
            }
            title={`Replace the existing ${label} secret?`}
            description="Connections fail until every affected backend is updated to use the newly generated secret."
            confirmLabel="Generate new secret"
            tone="danger"
            onConfirm={() => generate(true)}
          />
        ) : (
          <Button icon={SparklesIcon} loading={pending} onClick={() => generate(false)}>
            Generate secret
          </Button>
        )}
      </div>
    </div>
  )
}
