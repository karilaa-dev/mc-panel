import { useServerInterval } from "@/hooks/use-panel-updates"
import { canEditServer } from "@/lib/server-lifecycle"
import { useState, type CSSProperties, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import {
  Badge,
  Banner,
  Button,
  CommandPalette,
  Input,
  InputArea,
  InputGroup,
  Label,
  Select,
  Switch,
  Tabs,
  cn,
} from "@cloudflare/kumo"
import { EyeIcon, EyeOffIcon, InfoCircleFilledIcon, PlusIcon, SearchIcon } from "@/components/icons"
import { ApiError, api } from "@/lib/api"
import { compatibleJavaRuntimes, recommendedJavaMajor } from "@/lib/java-version"
import { clampMemoryMb, MEMORY_MIN_MB, MEMORY_STEP_MB, memoryLimitMb } from "@/lib/memory-allocation"
import type {
  RuntimeConfigurationDto,
  ServerPropertiesDto,
  ServerPropertyDefinitionDto,
  ServerPropertyDto,
  ServerState,
  ServerSummaryDto,
} from "@/lib/contracts"
import { toast } from "@/lib/toast"
import { eligibleProperties, retainProperties, useExpiredDraft, useRetainFields } from "@/hooks/use-expired-draft"
import { useRevisionDraft } from "@/hooks/use-revision-draft"
import { DraftGuard } from "@/components/draft-guard"
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes"
import { HintButton, SwitchField } from "@/components/controls"
import { EmptyState, ErrorBanner, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { ConfirmDialog } from "@/components/modal"
import { Page } from "@/components/page"
import { choices, propertyProblem, propertyRange, propertyValues } from "@/lib/property-fields"
import { MotdPreview, PropertyConflict } from "@/components/property-details"
import { DetailList, Section } from "@/components/section"
import { ServerIconEditor } from "@/components/server-icon"
import { ServerCoreSettingsSection } from "@/pages/software-page"

import { gib, serverRam } from "@/lib/server-display"
import { MemoryField } from "@/components/memory-field"

export function ServerIconPage() {
  const { serverId = "" } = useParams()
  const query = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const server = query.data
  if (!server)
    return (
      <Page title="Server icon">
        <QueryFeedback query={query} />
        {query.isLoading && <SectionSkeleton rows={4} />}
      </Page>
    )
  const editable = canEditServer(server.state) && !query.isError && !server.recoveryRequired
  return (
    <Page
      title="Server icon"
      description="Choose the icon shown throughout the panel and advertised to Minecraft clients."
    >
      <QueryFeedback query={query} />
      <Section
        title={server.name}
        description="Uploaded icons are saved to the panel library, so any server can reuse them."
      >
        {!editable && (
          <Banner
            variant="secondary"
            icon={<InfoCircleFilledIcon />}
            title="Icon changes are paused"
            description={`The icon cannot be changed while the server is ${server.state.toLowerCase()}.`}
          />
        )}
        <ServerIconEditor server={server} disabled={!editable} />
      </Section>
    </Page>
  )
}

function humanizePropertyKey(key: string) {
  const text = key
    .replace(/[-_.]+/g, " ")
    .trim()
    .toLowerCase()
  return text ? text[0].toUpperCase() + text.slice(1) : key
}

const propertySections = [
  "General",
  "World",
  "Gameplay",
  "Players & permissions",
  "Network & status",
  "Security",
  "Resource packs",
  "Remote administration",
  "Performance",
  "Other",
] as const
const commonPropertyKeys = new Set([
  "motd",
  "server-port",
  "max-players",
  "gamemode",
  "difficulty",
  "hardcore",
  "pvp",
  "white-list",
  "enforce-whitelist",
  "online-mode",
  "level-name",
  "level-seed",
  "level-type",
  "generate-structures",
  "view-distance",
  "simulation-distance",
  "spawn-protection",
  "allow-flight",
  "enable-command-block",
  "force-gamemode",
])
const propertyTabs = [
  {
    value: "general",
    label: "General",
    title: "Common settings",
    description: "Frequently changed identity, gameplay, world, access, and distance settings.",
  },
  {
    value: "world",
    label: "World & gameplay",
    title: "World and gameplay",
    description: "World generation, spawning, and less frequently changed gameplay rules.",
  },
  {
    value: "players",
    label: "Players",
    title: "Players and permissions",
    description: "Permission levels, idle behavior, and operator broadcasts.",
  },
  {
    value: "network",
    label: "Network",
    title: "Network and security",
    description: "Status responses, connection controls, compression, filtering, and profile security.",
  },
  {
    value: "advanced",
    label: "Advanced",
    title: "Advanced settings",
    description: "Resource packs, remote administration, performance tuning, and uncatalogued entries.",
  },
] as const
type PropertyTab = (typeof propertyTabs)[number]["value"]

function propertyTabFor(entry: Pick<ServerPropertyDto, "key" | "section">): PropertyTab {
  if (commonPropertyKeys.has(entry.key)) return "general"
  if (entry.section === "World" || entry.section === "Gameplay") return "world"
  if (entry.section === "Players & permissions") return "players"
  if (entry.section === "Network & status" || entry.section === "Security") return "network"
  return "advanced"
}

/**
 * Each property is a name column and a value column, so every value starts at the same edge right
 * after its name. Wide cards split the list into two such columns, top to bottom, instead of leaving
 * the right half empty. Rows share one grid, so their dividers line up across both columns.
 */
const propertyList =
  "grid @5xl/properties:grid-flow-col @5xl/properties:grid-cols-2 @5xl/properties:grid-rows-[repeat(var(--property-rows),auto)] @5xl/properties:gap-x-12"
const propertyRow =
  "grid items-center gap-x-6 gap-y-2 border-t border-kumo-hairline py-3.5 @xl/properties:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]"

/** Drops the outer divider and padding at the top and bottom edge of each visible column. */
function propertyRowEdges(index: number, count: number) {
  const rows = Math.ceil(count / 2)
  const last = index === count - 1
  const endsFirstColumn = index === rows - 1
  return cn(
    index === 0 ? "border-t-0 pt-0" : index === rows && "@5xl/properties:border-t-0 @5xl/properties:pt-0",
    last && "pb-0",
    // An odd count leaves the second column a row short, so its last row keeps the padding of its neighbour.
    last && count % 2 === 1 && !endsFirstColumn && "@5xl/properties:pb-3.5",
    !last && endsFirstColumn && "@5xl/properties:pb-0"
  )
}

function supportedRange(ranges: Array<{ from: string; to?: string | null }>) {
  return ranges.map((range) => (range.to ? `${range.from}–${range.to}` : `${range.from} and later`)).join(", ")
}

export function ServerPropertiesPage() {
  const { serverId = "" } = useParams()
  const serverQuery = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const server = serverQuery.data
  const propertiesQuery = useQuery({
    queryKey: ["properties", serverId],
    queryFn: ({ signal }) => api.properties(serverId, signal),
  })
  const { data, isLoading } = propertiesQuery
  const feedback = (
    <>
      <QueryFeedback query={serverQuery} title="Server state unavailable" />
      <QueryFeedback query={propertiesQuery} title="Properties unavailable" />
    </>
  )
  if (!server || !data)
    return (
      <Page title="Server properties">
        {feedback}
        {(isLoading || serverQuery.isLoading) && <SectionSkeleton rows={6} />}
      </Page>
    )
  return (
    <ServerPropertiesEditor
      key={serverId}
      serverId={serverId}
      serverState={server.state}
      initial={data}
      stale={serverQuery.isError || propertiesQuery.isError}
      feedback={feedback}
    />
  )
}

type AvailableGroup = { section: string; definitions: ServerPropertyDefinitionDto[] }

function ServerPropertiesEditor({
  serverId,
  serverState,
  initial,
  stale,
  feedback,
}: {
  serverId: string
  serverState: ServerState
  initial: ServerPropertiesDto
  stale: boolean
  feedback: ReactNode
}) {
  const queryClient = useQueryClient()
  const key = `properties/${serverId}`
  const remembered = useExpiredDraft(key)
  const [restored] = useState(() => eligibleProperties(remembered?.properties, initial.entries))
  const [revision, setRevision] = useState(restored?.revision ?? initial.revision)
  const [baseline, setBaseline] = useState(() => ({ ...propertyValues(initial.entries), ...restored?.base }))
  const [remote, setRemote] = useState<ServerPropertiesDto>()
  const [problem, setProblem] = useState<{ key?: string; message: string }>()
  const [search, setSearch] = useState("")
  const [activeTab, setActiveTab] = useState<PropertyTab>("general")
  const [entries, setEntries] = useState<ServerPropertyDto[]>(() => initial.entries)
  const [values, setValues] = useState<Record<string, string>>(() => ({
    ...propertyValues(initial.entries),
    ...restored?.value,
  }))
  const [revealed, setRevealed] = useState<Set<string>>(() => new Set())
  const [addOpen, setAddOpen] = useState(false)
  const [addSearch, setAddSearch] = useState("")
  const [pendingIncompatible, setPendingIncompatible] = useState<ServerPropertyDefinitionDto>()
  const [acknowledged, setAcknowledged] = useState<Set<string>>(() => new Set())
  const canSave = canEditServer(serverState) && !stale
  const normalizedSearch = search.trim().toLowerCase()
  const filtered = entries.filter((entry) =>
    `${entry.key} ${humanizePropertyKey(entry.key)} ${entry.section}`.toLowerCase().includes(normalizedSearch)
  )
  const tabGroups = propertyTabs.map((tab) => ({
    ...tab,
    entries: filtered.filter((entry) => propertyTabFor(entry) === tab.value),
  }))
  const currentTab = tabGroups.find((tab) => tab.value === activeTab) ?? tabGroups[0]
  const availableGroups: AvailableGroup[] = propertySections
    .map((section) => ({
      section,
      definitions: initial.available.filter(
        (definition) => definition.section === section && !(definition.key in values)
      ),
    }))
    .filter((group) => group.definitions.length)
  const normalizedAddSearch = addSearch.trim().toLowerCase()
  const filteredAvailable = availableGroups
    .map((group) => ({
      ...group,
      definitions: group.definitions.filter((definition) =>
        `${definition.key} ${humanizePropertyKey(definition.key)} ${group.section}`
          .toLowerCase()
          .includes(normalizedAddSearch)
      ),
    }))
    .filter((group) => group.definitions.length)
  const changed = entries.filter((entry) => values[entry.key] !== baseline[entry.key])
  const dirty = changed.length > 0
  useRetainFields(key, dirty ? { properties: retainProperties(changed, revision, baseline, values) } : undefined)
  const invalid = changed.find((entry) => propertyProblem(entry, values[entry.key]))
  const conflict = remote ?? (initial.revision !== revision ? initial : undefined)
  const adopt = (latest: ServerPropertiesDto, merged = propertyValues(latest.entries)) => {
    const base = propertyValues(latest.entries)
    setBaseline(base)
    setValues(merged)
    setEntries([...latest.entries, ...entries.filter((e) => !(e.key in base) && e.key in merged)])
    setRevision(latest.revision)
    setRemote(undefined)
    setRevealed(new Set())
    setProblem(undefined)
    queryClient.setQueryData(["properties", serverId], latest)
  }
  const save = useMutation({
    mutationFn: (submitted: Record<string, string>) =>
      api.saveProperties(serverId, { revision, values: submitted, acknowledgedIncompatibleKeys: [...acknowledged] }),
    onSuccess: (saved, submitted) => {
      // Preserve changes made while the request was in flight, even for the same key.
      const confirmed = propertyValues(saved.entries)
      setRevision(saved.revision)
      setEntries(saved.entries)
      setRemote(undefined)
      setBaseline(confirmed)
      setValues((current) => ({
        ...confirmed,
        ...Object.fromEntries(Object.entries(current).filter(([key, value]) => value !== submitted[key])),
      }))
      setProblem(undefined)
      setAcknowledged(new Set())
      setRevealed(new Set())
      queryClient.setQueryData(["properties", serverId], saved)
      for (const key of ["server", "servers", "gate", "files"]) void queryClient.invalidateQueries({ queryKey: [key] })
      toast.success("Server properties saved")
    },
    onError: async (error) => {
      if (error instanceof ApiError && ["CONFIGURATION_CHANGED", "REVISION_CONFLICT"].includes(error.code ?? "")) {
        try {
          setRemote(await api.properties(serverId))
        } catch {
          setProblem({ message: "Could not check the current revision. Your draft is preserved. Try saving again." })
        }
      } else if (error instanceof ApiError && error.code === "PORT_IN_USE") {
        setSearch("")
        setActiveTab("general")
        setProblem({ key: "server-port", message: error.message })
      } else {
        setProblem({
          message:
            error instanceof ApiError && error.code === "SERVER_BUSY"
              ? "The server is busy. Wait for the active job before saving."
              : error.message,
        })
      }
    },
  })
  // Follow accepted changes from other tabs or a refresh when no local edit is at risk.
  if (!dirty && !save.isPending && revision !== initial.revision && !remote) {
    const next = propertyValues(initial.entries)
    setBaseline(next)
    setValues(next)
    setRevision(initial.revision)
    setEntries(initial.entries)
    setAcknowledged(new Set())
    setRevealed(new Set())
    setProblem(undefined)
  }
  const draft = useUnsavedChanges(dirty)
  const update = (key: string, value: string) => {
    if (problem?.key === key) setProblem(undefined)
    setValues((current) => ({ ...current, [key]: value }))
  }
  const toggleReveal = (key: string) =>
    setRevealed((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const addProperty = (definition: ServerPropertyDefinitionDto, acknowledge = false) => {
    const entry: ServerPropertyDto = { ...definition, value: definition.suggestedValue, catalogued: true }
    setEntries((current) => [...current, entry])
    setValues((current) => ({ ...current, [definition.key]: definition.suggestedValue }))
    setActiveTab(propertyTabFor(entry))
    if (acknowledge) setAcknowledged((current) => new Set(current).add(definition.key))
    setPendingIncompatible(undefined)
    setAddOpen(false)
  }
  const chooseProperty = (definition: ServerPropertyDefinitionDto) => {
    if (definition.compatibility === "Supported") addProperty(definition)
    else {
      setAddOpen(false)
      setPendingIncompatible(definition)
    }
  }
  const changeSearch = (value: string) => {
    setSearch(value)
    const normalized = value.trim().toLowerCase()
    if (!normalized) return
    const firstMatch = entries.find((entry) =>
      `${entry.key} ${humanizePropertyKey(entry.key)} ${entry.section}`.toLowerCase().includes(normalized)
    )
    if (firstMatch) setActiveTab(propertyTabFor(firstMatch))
  }
  const propertyField = (entry: ServerPropertyDto, index: number) => {
    const id = `property-${entry.key}`
    const row = cn(propertyRow, propertyRowEdges(index, currentTab.entries.length))
    const label = humanizePropertyKey(entry.key)
    const isRevealed = revealed.has(entry.key)
    const metaId = `${id}-meta`
    const range = propertyRange(entry)
    const changed = values[entry.key] !== baseline[entry.key]
    const error =
      problem?.key === entry.key ? problem.message : changed ? propertyProblem(entry, values[entry.key]) : undefined
    const options = choices[entry.key]
    const name = (
      <div className="flex min-w-0 flex-col gap-0.5">
        <Label htmlFor={id} className="w-fit">
          {label}
        </Label>
        <span id={metaId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <code className="text-xs [overflow-wrap:anywhere] text-kumo-subtle">{entry.key}</code>
          {entry.compatibility !== "Supported" && entry.catalogued && (
            <Badge variant={entry.compatibility === "UnknownVersion" ? "outline" : "warning"}>
              Supported {supportedRange(entry.supportedRanges)}
            </Badge>
          )}
          {!entry.catalogued && <Badge variant="outline">Uncatalogued</Badge>}
          {changed && <Badge variant="info">Edited</Badge>}
          {range && (
            <span className="text-xs text-kumo-subtle">
              {range[0]}–{range[1]}
            </span>
          )}
          {changed && baseline[entry.key] !== undefined && (
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Undo ${label}`}
              onClick={() => update(entry.key, baseline[entry.key])}
            >
              Undo
            </Button>
          )}
          {!entry.sensitive && entry.suggestedValue != null && entry.suggestedValue !== values[entry.key] && (
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Reset ${label} to default`}
              onClick={() => update(entry.key, entry.suggestedValue!)}
            >
              Reset to default
            </Button>
          )}
        </span>
      </div>
    )
    if (entry.type === "boolean")
      return (
        <div key={entry.key} className={cn(row, "grid-cols-[minmax(0,1fr)_auto]")}>
          {name}
          <Switch
            id={id}
            aria-label={label}
            aria-describedby={metaId}
            className="justify-self-start"
            checked={values[entry.key] === "true"}
            onCheckedChange={(checked) => update(entry.key, String(checked))}
          />
        </div>
      )
    return (
      <div key={entry.key} className={row}>
        {name}
        {entry.sensitive ? (
          <InputGroup>
            <InputGroup.Input
              id={id}
              aria-label={label}
              type={isRevealed ? "text" : "password"}
              value={values[entry.key] ?? ""}
              onChange={(event) => update(entry.key, event.target.value)}
            />
            <InputGroup.Addon align="end">
              <InputGroup.Button
                shape="square"
                className="text-kumo-subtle"
                icon={isRevealed ? EyeOffIcon : EyeIcon}
                aria-label={`${isRevealed ? "Hide" : "Reveal"} ${label}`}
                onClick={() => toggleReveal(entry.key)}
              />
            </InputGroup.Addon>
          </InputGroup>
        ) : options && entry.catalogued && options.includes(values[entry.key]) ? (
          <Select
            id={id}
            aria-label={label}
            items={options.map((value) => ({ value, label: value }))}
            value={values[entry.key]}
            onValueChange={(v) => v && update(entry.key, String(v))}
          />
        ) : (
          <div className="min-w-0">
            <Input
              id={id}
              aria-label={label}
              aria-describedby={error ? `${metaId} ${id}-error` : metaId}
              type={entry.type === "integer" && entry.catalogued ? "number" : "text"}
              min={range?.[0]}
              max={range?.[1]}
              aria-invalid={!!error}
              placeholder={entry.suggestedValue ?? undefined}
              value={values[entry.key] ?? ""}
              onChange={(event) => update(entry.key, event.target.value)}
            />
            {error && (
              <p id={`${id}-error`} className="mt-1 text-sm text-kumo-danger">
                {error}
              </p>
            )}
            {entry.key === "motd" && <MotdPreview value={values[entry.key]} />}
          </div>
        )}
      </div>
    )
  }

  return (
    <Page
      title="Server properties"
      description={`Minecraft ${initial.minecraftVersion} properties, grouped by purpose while preserving file order.`}
      actions={
        <>
          {dirty && (
            <Badge variant="warning" appearance="dot">
              Unsaved changes
            </Badge>
          )}
          <Button
            icon={PlusIcon}
            disabled={!canSave || save.isPending || !availableGroups.length}
            onClick={() => {
              setAddSearch("")
              setAddOpen(true)
            }}
          >
            Add property
          </Button>
          <HintButton
            variant="primary"
            loading={save.isPending}
            disabled={!canSave || !dirty || !!invalid || !!conflict || !!problem?.key}
            hint={
              stale
                ? "Refresh the failed requests before saving."
                : !canSave
                  ? `Properties cannot be saved while the server is ${serverState.toLowerCase()}.`
                  : invalid
                    ? `Review ${invalid.key}.`
                    : !dirty
                      ? "No changes to save."
                      : undefined
            }
            onClick={() => save.mutate(values)}
          >
            Save changes
          </HintButton>
        </>
      }
    >
      {draft.dialog}
      {feedback}
      {restored && dirty && (
        <p role="status" className="text-sm text-kumo-subtle">
          Restored safe property edits after sign-in. Review the values before saving. Secrets and custom text were
          cleared.
        </p>
      )}
      {problem && !problem.key && <ErrorBanner title="Couldn’t save properties" description={problem.message} />}
      {conflict && (
        <PropertyConflict
          key={conflict.revision}
          latest={propertyValues(conflict.entries)}
          entries={entries}
          baseline={baseline}
          draft={values}
          onMerge={(merged) => adopt(conflict, merged)}
          onReload={() => draft.confirmDiscard(() => adopt(conflict))}
        />
      )}
      {dirty && (
        <details className="rounded-lg bg-kumo-base p-3 text-sm ring ring-kumo-line">
          <summary className="cursor-pointer">
            Review {changed.length} {changed.length === 1 ? "change" : "changes"} ·{" "}
            {serverState === "Running" ? "Restart required" : "Applies on next start"}
          </summary>
          <ul className="mt-3 flex flex-col gap-2">
            {changed.map((entry) => (
              <li key={entry.key} className="wrap-anywhere">
                <button
                  type="button"
                  className="cursor-pointer text-kumo-link underline"
                  onClick={() => changeSearch(entry.key)}
                >
                  {entry.key}
                </button>
                {" · "}
                {entry.sensitive ? "Hidden value changed" : `${baseline[entry.key] ?? "(new)"} → ${values[entry.key]}`}
              </li>
            ))}
          </ul>
          <Button
            className="mt-3"
            size="sm"
            disabled={save.isPending}
            onClick={() => draft.confirmDiscard(() => adopt(initial))}
          >
            Discard edits
          </Button>
        </details>
      )}
      <div className="flex flex-col gap-3 @4xl:flex-row @4xl:items-center @4xl:justify-between">
        <Tabs
          variant="segmented"
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as PropertyTab)}
          tabs={tabGroups.map((tab) => ({
            value: tab.value,
            label: (
              <span className="flex items-center gap-1.5">
                {tab.label}
                {normalizedSearch && (
                  <span className="text-xs text-kumo-subtle tabular-nums">{tab.entries.length}</span>
                )}
              </span>
            ),
          }))}
        />
        <InputGroup className="@4xl:max-w-xs">
          <InputGroup.Addon>
            <SearchIcon className="text-kumo-subtle" />
          </InputGroup.Addon>
          <InputGroup.Input
            aria-label="Search server properties"
            placeholder="Search properties"
            value={search}
            onChange={(event) => changeSearch(event.target.value)}
          />
        </InputGroup>
      </div>
      <Section title={currentTab.title} description={currentTab.description}>
        {currentTab.entries.length ? (
          <div className="@container/properties">
            <div
              className={propertyList}
              style={{ "--property-rows": Math.ceil(currentTab.entries.length / 2) } as CSSProperties}
            >
              {currentTab.entries.map(propertyField)}
            </div>
          </div>
        ) : (
          <EmptyState
            inset
            size="sm"
            title={normalizedSearch ? "No matching properties in this tab" : "No properties in this tab"}
            description={
              normalizedSearch
                ? "Try another tab or a different search."
                : "Properties appear here when they are present in server.properties."
            }
          />
        )}
      </Section>
      <CommandPalette.Root<AvailableGroup, ServerPropertyDefinitionDto>
        open={addOpen}
        onOpenChange={setAddOpen}
        items={filteredAvailable}
        value={addSearch}
        onValueChange={setAddSearch}
        filter={() => true}
        itemToStringValue={(group) => group.section}
        getSelectableItems={(groups) => groups.flatMap((group) => group.definitions)}
        onSelect={(definition) => chooseProperty(definition)}
      >
        <CommandPalette.Input
          placeholder={`Add a property for Minecraft ${initial.minecraftVersion}`}
          aria-label="Search available properties"
        />
        <CommandPalette.List>
          <CommandPalette.Results>
            {(group: AvailableGroup) => (
              <CommandPalette.Group key={group.section} items={group.definitions}>
                <CommandPalette.GroupLabel>{group.section}</CommandPalette.GroupLabel>
                <CommandPalette.Items>
                  {(definition: ServerPropertyDefinitionDto) => (
                    <CommandPalette.ResultItem
                      key={definition.key}
                      value={definition}
                      title={humanizePropertyKey(definition.key)}
                      description={`${definition.key}${definition.compatibility === "Supported" ? ` · default ${definition.suggestedValue || "empty"}` : ` · supported ${supportedRange(definition.supportedRanges)}`}`}
                      onClick={() => chooseProperty(definition)}
                    />
                  )}
                </CommandPalette.Items>
              </CommandPalette.Group>
            )}
          </CommandPalette.Results>
          <CommandPalette.Empty>No available property found.</CommandPalette.Empty>
        </CommandPalette.List>
      </CommandPalette.Root>
      <ConfirmDialog
        open={Boolean(pendingIncompatible)}
        onOpenChange={(open) => {
          if (!open) setPendingIncompatible(undefined)
        }}
        title="Add a property outside its supported range?"
        description={
          <>
            <code>{pendingIncompatible?.key}</code> is catalogued for Minecraft{" "}
            {pendingIncompatible ? supportedRange(pendingIncompatible.supportedRanges) : ""}, while this server uses{" "}
            {initial.minecraftVersion}. Minecraft may ignore it or fail to start.
          </>
        }
        confirmLabel="Add anyway"
        onConfirm={() => pendingIncompatible && addProperty(pendingIncompatible, true)}
      />
    </Page>
  )
}

export function RuntimeSettingsPage() {
  const { serverId = "" } = useParams()
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const runtime = useQuery({ queryKey: ["runtime", serverId], queryFn: ({ signal }) => api.runtime(serverId, signal) })
  const java = useQuery({ queryKey: ["java"], queryFn: api.java })
  const system = useQuery({ queryKey: ["system-info"], queryFn: api.systemInfo })
  const calcite = server.data?.kind === "Calcite"
  const queries = calcite ? [server, runtime, system] : [server, runtime, java, system]
  const feedback = (
    <>
      <QueryFeedback query={server} title="Server state unavailable" />
      <QueryFeedback query={runtime} title="Runtime settings unavailable" />
      {!calcite && <QueryFeedback query={java} title="Java registrations unavailable" />}
      <QueryFeedback query={system} title="Host capacity unavailable" />
    </>
  )
  if (!runtime.data || !system.data || !server.data || (!calcite && !java.data))
    return (
      <Page title="Runtime">
        {feedback}
        {queries.some((q) => q.isLoading) && <SectionSkeleton rows={5} />}
      </Page>
    )
  return (
    <RuntimeSettingsEditor
      key={serverId}
      server={server.data}
      initial={runtime.data}
      java={java.data ?? []}
      memoryLimitMb={Math.max(runtime.data.maximumMemoryMb, memoryLimitMb(system.data.memoryAllocationLimitBytes))}
      stale={queries.some((q) => q.isError)}
      feedback={feedback}
    />
  )
}

function RuntimeSettingsEditor({
  server,
  initial,
  java,
  memoryLimitMb,
  stale,
  feedback,
}: {
  server: ServerSummaryDto
  initial: RuntimeConfigurationDto
  java: Awaited<ReturnType<typeof api.java>>
  memoryLimitMb: number
  stale: boolean
  feedback: ReactNode
}) {
  const queryClient = useQueryClient()
  const { id: serverId, state: serverState, kind: serverKind } = server
  const velocity = serverKind === "Velocity"
  const calcite = serverKind === "Calcite"
  const heap = clampMemoryMb(initial.maximumMemoryMb, memoryLimitMb, MEMORY_MIN_MB)
  const normalized = {
    ...initial,
    totalMemoryMb: heap,
    maximumMemoryMb: heap,
    initialMemoryMb: heap,
    useAikarFlags: velocity || calcite ? false : initial.useAikarFlags,
  }
  const key = `runtime/${serverId}`
  const restored = useExpiredDraft(key)?.runtime
  const draft = useRevisionDraft(
    normalized,
    restored ? { base: { ...normalized, ...restored.base }, value: { ...normalized, ...restored.value } } : undefined
  )
  useRetainFields(key, draft.dirty ? { runtime: { base: draft.base, value: draft.value } } : undefined)
  const { value: form, edit: setForm } = draft
  const normalizationNeeded =
    initial.useAikarFlags !== normalized.useAikarFlags ||
    initial.totalMemoryMb !== heap ||
    initial.initialMemoryMb !== heap
  const minimum = server.requiredJavaMajor || recommendedJavaMajor(server.version, server.kind)
  const compatible = compatibleJavaRuntimes(java, serverKind, minimum)
  const validJava = calcite || compatible.some((runtime) => runtime.id === form.javaRuntimeId)
  const preset = form.useAikarFlags ? (initial.presetArguments ?? []) : []
  const launchArgs = calcite ? (initial.launchArguments ?? []) : [
    `-Xms${form.maximumMemoryMb}M`,
    `-Xmx${form.maximumMemoryMb}M`,
    ...preset,
    form.jvmArguments,
    ...(initial.launchArguments ?? []),
  ].filter(Boolean)
  const restartChanges = [
    form.javaRuntimeId !== initial.javaRuntimeId && "Java runtime",
    form.maximumMemoryMb !== initial.maximumMemoryMb && (calcite ? "process memory limit" : "heap"),
    form.jvmArguments !== initial.jvmArguments && "JVM arguments",
    form.useAikarFlags !== initial.useAikarFlags && "preset",
  ].filter(Boolean)
  const [confirmAikar, setConfirmAikar] = useState(false)
  const canSave = canEditServer(serverState) && !stale && !draft.stale && validJava && !server.recoveryRequired
  const memoryValid =
    form.maximumMemoryMb >= MEMORY_MIN_MB &&
    form.maximumMemoryMb <= memoryLimitMb &&
    form.maximumMemoryMb % MEMORY_STEP_MB === 0
  const save = useMutation({
    mutationFn: () => {
      const payload = { ...form }
      delete payload.presetArguments
      delete payload.launchArguments
      return api.saveRuntime(serverId, payload)
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(["runtime", serverId], saved)
      draft.discard()
      for (const key of ["java", "servers", "software"]) void queryClient.invalidateQueries({ queryKey: [key] })
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      toast.success("Runtime settings saved")
    },
    onError: (error) => {
      toast.error(error.message)
      if (error instanceof ApiError && error.code === "CONFIGURATION_CHANGED")
        void queryClient.invalidateQueries({ queryKey: ["runtime", serverId] })
    },
  })
  const update = <K extends keyof RuntimeConfigurationDto>(key: K, value: RuntimeConfigurationDto[K]) =>
    setForm((current) => ({ ...current, [key]: value }))
  const changeMemory = (value: number) => {
    const next = clampMemoryMb(value, memoryLimitMb, MEMORY_MIN_MB)
    setForm((current) => ({ ...current, totalMemoryMb: next, maximumMemoryMb: next, initialMemoryMb: next }))
  }
  const changeAikar = (checked: boolean) => {
    if (checked && serverKind !== "Paper") setConfirmAikar(true)
    else update("useAikarFlags", checked)
  }
  return (
    <Page
      title="Runtime"
      description={
        calcite ? "Server core, process memory limit, and startup behavior." : velocity
          ? "Velocity version, Java, heap, startup behavior and JVM arguments."
          : "Server core, Java, heap size, startup behavior, and JVM arguments."
      }
      actions={
        <>
          {draft.dirty && (
            <Button disabled={save.isPending} onClick={draft.discard}>
              Discard changes
            </Button>
          )}
          <HintButton
            variant="primary"
            loading={save.isPending}
            disabled={!canSave || !memoryValid || !(draft.dirty || normalizationNeeded)}
            hint={
              !canEditServer(serverState)
                ? `Cannot save while the server is ${serverState.toLowerCase()}.`
                : !validJava
                  ? "Choose a compatible runtime."
                  : stale || draft.stale
                    ? "Review the latest settings first."
                    : !draft.dirty && !normalizationNeeded
                      ? "No changes to save."
                      : undefined
            }
            onClick={() => save.mutate()}
          >
            Save runtime settings
          </HintButton>
        </>
      }
    >
      {feedback}
      {draft.dirty && <DraftGuard />}
      {restored && draft.dirty && (
        <p role="status" className="text-sm text-kumo-subtle">
          Restored runtime choices after sign-in. Review these settings before saving.{!calcite && " Unsaved JVM arguments were cleared."}
        </p>
      )}
      {draft.stale && (
        <Banner
          variant="alert"
          title="Runtime changed elsewhere"
          description={
            draft.collisions.length
              ? `Both versions changed ${draft.collisions.join(", ")}. Keeping your changes replaces those fields.`
              : "Your edits can be reapplied to the latest settings."
          }
          action={<Button onClick={draft.reapply}>Keep my changes</Button>}
        />
      )}
      <Section title={calcite ? "Memory" : "Java and memory"}>
        {!calcite && (
          <>
            <Select
              label="Java runtime"
              className="w-full"
              disabled={save.isPending}
              items={compatible.map((runtime) => ({
                value: runtime.id,
                label: `Java ${runtime.major} · ${runtime.vendor}`,
              }))}
              placeholder="Select a compatible runtime"
              value={validJava ? form.javaRuntimeId : ""}
              onValueChange={(value) => value && update("javaRuntimeId", String(value))}
            />
            <div className="text-sm text-kumo-subtle">
              {!validJava && (
                <p role="alert" className="text-kumo-danger">
                  Configured Java is missing, unavailable or incompatible.
                </p>
              )}
              {serverKind} {server.version} requires Java {minimum}
              {serverKind === "Forge" && minimum === 8 ? " exactly" : " or newer"}.{" "}
              <Link to="/java" className="text-kumo-link underline">
                Verify or rescan Java
              </Link>
              {compatible.length !== java.length && (
                <details>
                  <summary className="cursor-pointer">Unavailable choices ({java.length - compatible.length})</summary>
                  {java
                    .filter((r) => !compatible.includes(r))
                    .map((r) => (
                      <p className="wrap-anywhere" key={r.id}>
                        {r.path} · Java {r.major} ·{" "}
                        {r.available === false ? "Executable unavailable" : "Incompatible version"}
                      </p>
                    ))}
                </details>
              )}
            </div>
          </>
        )}
        <MemoryField
          label={calcite ? "Process memory limit" : undefined}
          disabled={save.isPending}
          valueMb={form.maximumMemoryMb}
          limitMb={memoryLimitMb}
          onChange={changeMemory}
          description={calcite ? "This limit covers the entire native process, including plugins." : "Java can use additional memory outside the heap."}
        />
      </Section>
      <Section
        title={calcite ? "Startup" : "Startup and JVM"}
        description={
          velocity ? "How the proxy process starts and recovers." : "How the server process starts and recovers."
        }
      >
        <div className="flex flex-col gap-5">
          {!velocity && !calcite && (
            <SwitchField
              disabled={save.isPending}
              id="aikar-flags"
              label="Use Aikar flags"
              description="Adds PaperMC’s canonical non-memory JVM preset before your custom arguments."
              checked={form.useAikarFlags}
              onCheckedChange={changeAikar}
            />
          )}
          <SwitchField
            disabled={save.isPending}
            id="start-boot"
            label="Start on panel boot"
            description="Servers start one at a time after MC Panel is ready."
            checked={form.startOnBoot}
            onCheckedChange={(checked) => update("startOnBoot", checked)}
          />
          <SwitchField
            disabled={save.isPending}
            id="crash-recovery"
            label="Crash recovery"
            description="Retry unexpected exits up to three times."
            checked={form.crashRecovery}
            onCheckedChange={(checked) => update("crashRecovery", checked)}
          />
          {!calcite && (
            <InputArea
              disabled={save.isPending}
              label="Additional JVM arguments"
              className="font-mono text-sm"
              rows={3}
              maxLength={2048}
              value={form.jvmArguments}
              onChange={(event) => update("jvmArguments", event.target.value)}
              description={
                velocity
                  ? "Custom arguments follow the heap flags. -jar, Xms/Xmx and control characters are rejected."
                  : "Custom arguments follow the Aikar preset. -jar, Xms/Xmx, and control characters are rejected."
              }
            />
          )}
        </div>
      </Section>
      <Section
        title="Next start"
        description={calcite ? "The managed runtime applies the process memory limit on startup." : "Heap limits are separate from total process memory. Native memory and other processes also use host RAM."}
      >
        <DetailList
          className="grid-cols-1 @xl/section:grid-cols-3"
          items={[
            { label: calcite ? "Saved limit" : "Saved heap", value: gib(initial.maximumMemoryMb) },
            { label: calcite ? "Proposed limit" : "Proposed heap", value: gib(form.maximumMemoryMb) },
            { label: "Observed process", value: serverState === "Running" ? serverRam(server) : "Offline" },
          ]}
        />
        {server.restartRequired && (
          <p className="text-sm text-kumo-warning">
            A restart is already pending. The saved configuration can differ from the running process.
          </p>
        )}
        {restartChanges.length > 0 && <p className="text-sm">Applies on next start · {restartChanges.join(", ")}</p>}
        <details>
          <summary className="cursor-pointer">Preview startup arguments</summary>
          <code className="mt-2 block rounded-md bg-kumo-elevated p-3 text-sm wrap-anywhere whitespace-pre-wrap">
            {launchArgs.join(" ")}
          </code>
        </details>
      </Section>
      <div id="software" className="flex scroll-mt-24 flex-col gap-5">
        <ServerCoreSettingsSection runtimeDirty={draft.dirty || save.isPending} />
      </div>
      {!velocity && !calcite && (
        <ConfirmDialog
          open={confirmAikar}
          onOpenChange={setConfirmAikar}
          title={`Enable Aikar flags for ${serverKind}?`}
          description={`The preset is designed for Paper. It can be used with ${serverKind}, but test performance and compatibility before relying on it.`}
          confirmLabel="Enable flags"
          onConfirm={() => update("useAikarFlags", true)}
        />
      )}
    </Page>
  )
}
