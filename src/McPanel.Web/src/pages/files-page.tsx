import { useServerInterval } from "@/hooks/use-panel-updates"
import { canEditServer } from "@/lib/server-lifecycle"
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useNavigationType, useParams, useSearchParams } from "react-router-dom"
import { Badge, Banner, Button, DropdownMenu, Input, LinkButton, Select, Table } from "@cloudflare/kumo"
import {
  ArrowBackUpIcon,
  ArrowsLeftRightIcon,
  ChevronRightIcon,
  DotsIcon,
  DownloadIcon,
  FileIcon,
  FilePlusIcon,
  FileZipIcon,
  FolderFilledIcon,
  FolderIcon,
  FolderPlusIcon,
  HomeIcon,
  InfoCircleFilledIcon,
  InfoCircleIcon,
  PackageIcon,
  PencilIcon,
  PhotoIcon,
  RefreshIcon,
  TrashIcon,
  UploadIcon,
} from "@/components/icons"
import { api } from "@/lib/api"
import {
  criticalExclusions,
  backupExclusionPathError,
  exclusionState,
  MAX_BACKUP_EXCLUSIONS,
  removeExcludedPath,
  toggleExcludedPath,
} from "@/lib/backup-exclusions"
import { formatBytes, formatCount, formatDate } from "@/lib/format"
import { imageFileType } from "@/lib/image-file"
import { toast } from "@/lib/toast"
import type { FileEntryDto } from "@/lib/contracts"
import { useRetained } from "@/hooks/use-retained"
import { HintButton, SwitchField } from "@/components/controls"
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes"
import { usePluginFileInstall } from "@/hooks/use-plugin-file-install"
import { useBackupSettings, useSaveBackupSettings } from "@/hooks/use-save-backup-settings"
import { ExtensionReplaceDialog } from "@/components/extension-replace-dialog"
import { EmptyState, QueryFeedback, Skeleton } from "@/components/feedback"
import { FileExtract, UploadQueue } from "@/components/file-transfers"
import { lineEnding } from "@/lib/line-ending"
import { FileConflict, type TextSnapshot } from "@/components/file-conflict"
import { FileImagePreview } from "@/components/file-image-preview"
import { ConfirmDialog, Modal, ModalClose } from "@/components/modal"
import { Page } from "@/components/page"
import { DetailList, Section } from "@/components/section"

const CodeEditor = lazy(() => import("@/components/code-editor").then((module) => ({ default: module.CodeEditor })))

type FileOperation = { type: "create-file" | "create-folder" } | { type: "move"; entry: FileEntryDto }

type FileDraft = { path: string; content: string; baseline: TextSnapshot; latest?: TextSnapshot }
const binaryFile =
  /\.(?:jar|zip|mca|dat|class|bin|gz|tar|exe|dll|so|db|lock|mcpack|mrpack|nbt|sqlite|sqlite3|ogg|mp3|mp4|woff2?)$/i
const isManaged = (entry: FileEntryDto) =>
  entry.managedBy === "properties" || (entry.managedBy === undefined && entry.path === "server.properties")
const canEditText = (entry: FileEntryDto) =>
  !entry.isDirectory &&
  !isManaged(entry) &&
  entry.canEditText !== false &&
  !binaryFile.test(entry.name) &&
  !imageFileType(entry.path)
type FileDialog =
  | { kind: "browsing" }
  | { kind: "opening"; path: string; controller: AbortController; folder: string }
  | { kind: "readFailed"; path: string; message: string }
  | { kind: "editing"; draft: FileDraft }
  | { kind: "operation"; operation: FileOperation; value: string }
  | { kind: "preview"; path: string }
  | { kind: "properties"; entry: FileEntryDto }
  | { kind: "delete"; entry: FileEntryDto }
  | { kind: "extract"; entry: FileEntryDto }
  | { kind: "upload"; files: File[] }

export function FilesPage() {
  const { serverId = "" } = useParams()
  return <ServerFiles key={serverId} serverId={serverId} />
}

function ServerFiles({ serverId }: { serverId: string }) {
  const queryClient = useQueryClient()
  const uploadRef = useRef<HTMLInputElement>(null)
  const [params, setParams] = useSearchParams()
  const navigation = useNavigationType()
  const lastFolder = useRef(new Map<string, string>())
  const operationInput = useRef<HTMLInputElement>(null)
  const path = params.get("folder") ?? ""
  const filter = params.get("filter") ?? ""
  const order = params.get("sort") ?? "name"
  const updateListing = (key: string, value: string) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    if (key !== "page") next.delete("page")
    setParams(next, { replace: true })
  }
  const [dialog, setDialog] = useState<FileDialog>({ kind: "browsing" })
  useEffect(() => {
    if (dialog.kind === "opening") return () => dialog.controller.abort()
  }, [dialog])
  if (dialog.kind === "opening" && dialog.folder !== path) setDialog({ kind: "browsing" })
  const [exclusionError, setExclusionError] = useState<string>()
  const operation = dialog.kind === "operation" ? dialog.operation : undefined
  const operationValue = dialog.kind === "operation" ? dialog.value : ""
  const editing = dialog.kind === "editing" ? dialog.draft : undefined
  const propertiesEntry = dialog.kind === "properties" ? dialog.entry : undefined
  const deleting = dialog.kind === "delete" ? dialog.entry : undefined
  const extracting = dialog.kind === "extract" ? dialog.entry : undefined
  const uploads = dialog.kind === "upload" ? dialog.files : undefined
  const shownOperation = useRetained(operation)
  const shownEditing = useRetained(editing)
  const shownProperties = useRetained(propertiesEntry)
  const deletion = useQuery({
    queryKey: ["delete-preview", serverId, deleting?.path],
    queryFn: ({ signal }) => api.previewDelete(serverId, deleting!.path, signal),
    enabled: !!deleting,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: Infinity,
  })
  const shownDeleting = useRetained(deletion.data ?? deleting)
  const draft = useUnsavedChanges(
    Boolean(
      uploads || (operation && operationValue.trim()) || (editing && editing.content !== editing.baseline.content)
    )
  )

  const close = (kind: FileDialog["kind"]) =>
    setDialog((current) => (current.kind === kind ? { kind: "browsing" } : current))
  const browse = (directory: string) => {
    setDialog({ kind: "browsing" })
    if (directory.startsWith(path ? path + "/" : "") && directory !== path) lastFolder.current.set(path, directory)
    setParams(directory ? { folder: directory } : {})
  }
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const queryKey = ["files", serverId, path]
  const files = useQuery({ queryKey, queryFn: ({ signal }) => api.files(serverId, path, signal) })
  const matches = (files.data ?? []).filter((entry) => entry.name.toLowerCase().includes(filter.toLowerCase().trim()))
  matches.sort(
    (a, b) =>
      Number(b.isDirectory) - Number(a.isDirectory) ||
      (order === "size"
        ? b.size - a.size
        : order === "date"
          ? Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt)
          : a.name.localeCompare(b.name, undefined, { numeric: true }))
  )
  const pages = Math.max(1, Math.ceil(matches.length / 75))
  const page = Math.max(1, Math.min(pages, Math.floor(Number(params.get("page")) || 1)))
  const rows = matches.slice((page - 1) * 75, page * 75)
  useEffect(() => {
    if (navigation !== "POP" || !files.data) return
    const child = lastFolder.current.get(path)
    if (!child) return
    const target = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-file-path]")).find(
      (button) => button.dataset.filePath === child
    )
    if (target) {
      target.focus()
      lastFolder.current.delete(path)
    }
  }, [navigation, files.data, path])
  const isGate = server.data?.kind === "Gate"
  const supportsBackups = Boolean(server.data && server.data.kind !== "Gate")
  const { query: backupSettings, excludedPaths } = useBackupSettings(serverId, supportsBackups)
  const { mutation: saveExclusions, saving: savingExclusions } = useSaveBackupSettings(serverId, {
    onError: (error) => toast.error(error.message),
  })
  const canModify =
    canEditServer(server.data?.state) && !server.isError && !files.isError && !server.data?.recoveryRequired
  const modifyHint =
    server.isError || files.isError
      ? "Refresh the server state and directory before making changes."
      : server.data?.recoveryRequired
        ? "Resolve the recovery incident before changing files."
        : server.isLoading
          ? "File changes are unavailable while the server state loads."
          : canModify
            ? undefined
            : `Files cannot be changed while the server is ${server.data?.state.toLowerCase() ?? "unavailable"}.`
  const refresh = () => queryClient.invalidateQueries({ queryKey })
  const refreshRelated = () => {
    for (const key of [
      "files",
      "server",
      "mods",
      "plugins",
      "properties",
      "backups",
      "software",
      "velocity",
      "gate",
      "backup-settings",
    ])
      void queryClient.invalidateQueries({ queryKey: [key, serverId] })
    void queryClient.invalidateQueries({ queryKey: ["servers"] })
  }
  const mutate = useMutation({
    mutationFn: async (action: () => Promise<unknown>) => action(),
    onSuccess: () => {
      toast.success("File operation completed")
      refreshRelated()
    },
    onError: (error) => toast.error(error.message),
  })
  const segments = path.split("/").filter(Boolean)
  const join = (name: string) => [path, name].filter(Boolean).join("/")
  const supportsPlugins = server.data?.kind === "Paper" || server.data?.kind === "Velocity"
  const pluginInstall = usePluginFileInstall(serverId)
  // A JAR directly inside plugins/ is already where the loader reads it.
  const canInstallPlugin = (entry: FileEntryDto) =>
    supportsPlugins && !entry.isDirectory && entry.name.toLowerCase().endsWith(".jar") && path !== "plugins"
  const currentFolderExclusion =
    supportsBackups && path ? exclusionState(excludedPaths, path, true) : { kind: "none" as const }
  const currentFolderAncestor =
    currentFolderExclusion.kind === "direct"
      ? path
      : currentFolderExclusion.kind === "inherited"
        ? currentFolderExclusion.ancestor
        : undefined

  function openProperties(entry: FileEntryDto) {
    setExclusionError(undefined)
    if (!savingExclusions) saveExclusions.reset()
    setDialog({ kind: "properties", entry })
  }

  function updateExclusions(nextPaths: string[], message: string) {
    if (savingExclusions) return
    if (nextPaths.length > MAX_BACKUP_EXCLUSIONS) {
      setExclusionError(`You can exclude at most ${MAX_BACKUP_EXCLUSIONS} paths.`)
      return
    }
    setExclusionError(undefined)
    saveExclusions.reset()
    saveExclusions.mutate({ paths: nextPaths, message, revision: backupSettings.data?.revision })
  }

  async function openEditor(entry: Pick<FileEntryDto, "path">) {
    mutate.reset()
    const request = { kind: "opening", path: entry.path, controller: new AbortController(), folder: path } as const
    setDialog(request)
    try {
      const result = await api.readFile(serverId, entry.path, request.controller.signal)
      if (request.controller.signal.aborted) return
      setDialog((current) =>
        current === request
          ? {
              kind: "editing",
              draft: { path: entry.path, content: result.content, baseline: result },
            }
          : current
      )
    } catch (error) {
      if (request.controller.signal.aborted) return
      const message = error instanceof Error ? error.message : "This file cannot be edited as text."
      setDialog((current) => (current === request ? { kind: "readFailed", path: entry.path, message } : current))
    }
  }

  async function saveDraft(submitted: FileDraft) {
    let revision = submitted.baseline.revision
    const showConflict = (latest: TextSnapshot) =>
      setDialog((current) =>
        current.kind === "editing" && current.draft.baseline === submitted.baseline
          ? { ...current, draft: { ...current.draft, latest } }
          : current
      )
    if (revision === undefined) {
      const saved = await api.readFile(serverId, submitted.path)
      if (saved.content !== submitted.baseline.content) {
        showConflict(saved)
        throw new Error("This file changed since your last save. Your draft is preserved.")
      }
      revision = saved.revision
    }
    try {
      await api.saveFile(serverId, submitted.path, submitted.content, revision)
    } catch (error) {
      if ((error as { code?: string }).code === "FILE_REVISION_CONFLICT") {
        const latest = await api.readFile(serverId, submitted.path)
        showConflict(latest)
      }
      throw error
    }
    setDialog((current) => {
      if (current.kind !== "editing" || current.draft.baseline !== submitted.baseline) return current
      if (current.draft.content === submitted.content) return { kind: "browsing" }
      return { kind: "editing", draft: { ...current.draft, baseline: { content: submitted.content } } }
    })
  }

  function openEntry(entry: FileEntryDto) {
    if (entry.isDirectory) browse(entry.path)
    else if (imageFileType(entry.path)) setDialog({ kind: "preview", path: entry.path })
    else if (/\.zip$/i.test(entry.name)) setDialog({ kind: "extract", entry })
    else if (!canEditText(entry)) openProperties(entry)
    else void openEditor(entry)
  }

  function submitOperation(event: FormEvent) {
    event.preventDefault()
    const value = operationValue.trim()
    if (!operation || !value || mutate.isPending || !canModify) return
    const perform =
      operation.type === "move"
        ? () => api.moveFile(serverId, operation.entry.path, value)
        : () => api.createFile(serverId, join(value), operation.type === "create-folder")
    mutate.mutate(perform, {
      onSuccess: () => close("operation"),
      onError: () => requestAnimationFrame(() => operationInput.current?.focus()),
    })
  }

  const breadcrumb = (
    <nav className="-ml-2 flex min-w-0 flex-wrap items-center gap-0.5 text-sm" aria-label="File path">
      <Button
        size="sm"
        variant="ghost"
        icon={HomeIcon}
        onClick={() => browse("")}
        aria-current={segments.length ? undefined : "location"}
      >
        Root
      </Button>
      {segments.map((segment, index) => (
        <span key={`${segment}-${index}`} className="flex min-w-0 items-center gap-0.5">
          <ChevronRightIcon size={14} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
          <Button
            size="sm"
            variant="ghost"
            className="max-w-48"
            onClick={() => browse(segments.slice(0, index + 1).join("/"))}
            aria-current={index === segments.length - 1 ? "location" : undefined}
          >
            <span className="truncate">{segment}</span>
          </Button>
        </span>
      ))}
    </nav>
  )

  return (
    <Page
      title="Files"
      description={
        isGate
          ? "Manage this Gate instance’s files. Forwarding secrets remain protected."
          : server.data?.kind === "Velocity"
            ? "Manage this proxy’s files, including velocity.toml. The forwarding secret stays protected."
            : "Manage files inside this server’s confined directory."
      }
      actions={
        <>
          <input
            ref={uploadRef}
            className="sr-only"
            type="file"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            disabled={!canModify}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              if (files.length) setDialog({ kind: "upload", files })
              event.target.value = ""
            }}
          />
          <HintButton
            icon={UploadIcon}
            disabled={!canModify}
            hint={modifyHint}
            onClick={() => uploadRef.current?.click()}
          >
            Upload
          </HintButton>
          <HintButton
            icon={FolderPlusIcon}
            disabled={!canModify}
            hint={modifyHint}
            onClick={() => {
              mutate.reset()
              setDialog({ kind: "operation", operation: { type: "create-folder" }, value: "" })
            }}
          >
            New folder
          </HintButton>
          <HintButton
            variant="primary"
            icon={FilePlusIcon}
            disabled={!canModify}
            hint={modifyHint}
            onClick={() => {
              mutate.reset()
              setDialog({ kind: "operation", operation: { type: "create-file" }, value: "" })
            }}
          >
            New file
          </HintButton>
        </>
      }
    >
      <QueryFeedback query={server} title="Server state unavailable" />
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-[1_1_14rem]">
          <Input
            type="search"
            aria-label="Filter files"
            placeholder="Find in this folder"
            value={filter}
            onChange={(e) => updateListing("filter", e.target.value)}
          />
        </div>
        <Select
          aria-label="Sort files"
          className="min-w-40"
          value={order}
          items={[
            { value: "name", label: "Name" },
            { value: "size", label: "Largest first" },
            { value: "date", label: "Newest first" },
          ]}
          onValueChange={(v) => v && updateListing("sort", String(v))}
        />
        {files.data && <p className="text-sm text-kumo-subtle">{formatCount(matches.length, "item")}</p>}
      </div>
      {dialog.kind === "opening" && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 wrap-anywhere">Opening {dialog.path}…</span>
          <Button size="sm" onClick={() => close("opening")}>
            Cancel opening
          </Button>
        </div>
      )}
      {dialog.kind === "readFailed" && (
        <Banner
          variant="error"
          role="alert"
          title={`Could not open ${dialog.path}`}
          description={dialog.message}
          action={
            <Button size="sm" onClick={() => void openEditor(dialog)}>
              Retry opening
            </Button>
          }
        />
      )}
      {modifyHint && !server.isLoading && (
        <Banner
          variant="secondary"
          icon={<InfoCircleFilledIcon />}
          title="File changes are paused"
          description={modifyHint}
        />
      )}
      <Section
        title={breadcrumb}
        description={
          isGate
            ? "Gate configuration, versions, rollback data, and logs are available here. The keys directory is intentionally hidden."
            : server.data?.kind === "Velocity"
              ? "Edit velocity.toml here for settings the Backends page does not manage. forwarding.secret is hidden; reveal it from Backends."
              : "Archives are extracted with traversal, symlink, size, and entry-count checks."
        }
        actions={
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={RefreshIcon}
            aria-label="Refresh files"
            loading={files.isFetching && !files.isLoading}
            onClick={() => void refresh()}
          />
        }
        flush
      >
        {currentFolderAncestor && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-hairline bg-kumo-elevated px-4 py-2.5 text-sm">
            <p className="min-w-0 text-pretty text-kumo-subtle">
              This folder is excluded from backups via{" "}
              <code className="font-mono text-xs [overflow-wrap:anywhere] text-kumo-default">
                {currentFolderAncestor}
              </code>
              .
            </p>
            <Button
              size="xs"
              variant="secondary"
              disabled={savingExclusions}
              loading={saveExclusions.isPending}
              onClick={() =>
                updateExclusions(
                  removeExcludedPath(excludedPaths, currentFolderAncestor),
                  `Included ${currentFolderAncestor} in backups`
                )
              }
            >
              Include {currentFolderAncestor}
            </Button>
          </div>
        )}
        <QueryFeedback query={files} />
        {files.isLoading ? (
          <div className="flex flex-col gap-3 p-4">
            {Array.from({ length: 5 }, (_, index) => (
              <Skeleton key={index} className="h-8" />
            ))}
          </div>
        ) : files.isError && !files.data ? null : (
          <div className="max-h-[65vh] overflow-auto">
            <Table className="record-table file-list">
              <Table.Header className="sticky top-0 z-1">
                <Table.Row>
                  <th scope="col">Name</th>
                  <th scope="col" className="w-[15%]">
                    Size
                  </th>
                  <th scope="col" className="w-[32%]">
                    Modified
                  </th>
                  <th scope="col" className="w-14">
                    <span className="sr-only">Actions</span>
                  </th>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {segments.length > 0 && (
                  <Table.Row>
                    <Table.Cell data-field="wide" colSpan={4}>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="-ml-2"
                        icon={ArrowBackUpIcon}
                        onClick={() => browse(segments.slice(0, -1).join("/"))}
                      >
                        Parent folder
                      </Button>
                    </Table.Cell>
                  </Table.Row>
                )}
                {rows.map((entry) => {
                  const image = imageFileType(entry.path)
                  const EntryIcon = entry.isDirectory ? FolderFilledIcon : image ? PhotoIcon : FileIcon
                  const itemExclusion = supportsBackups
                    ? exclusionState(excludedPaths, entry.path, entry.isDirectory)
                    : { kind: "none" as const }
                  return (
                    <Table.Row key={entry.path}>
                      <Table.Cell data-field="title">
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <button
                            type="button"
                            className="-ml-2 flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-kumo-default hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none"
                            data-file-path={entry.path}
                            onClick={() => openEntry(entry)}
                          >
                            <EntryIcon
                              size={18}
                              className={
                                entry.isDirectory ? "shrink-0 text-(--color-kumo-brand)" : "shrink-0 text-kumo-subtle"
                              }
                              aria-hidden="true"
                            />
                            <span className="truncate" title={entry.name}>
                              {entry.name}
                            </span>
                          </button>
                          {(itemExclusion.kind === "direct" || itemExclusion.kind === "inherited") && (
                            <Badge variant="outline">
                              <span
                                title={
                                  itemExclusion.kind === "inherited"
                                    ? `Excluded from backups via ${itemExclusion.ancestor}`
                                    : "Excluded from backups"
                                }
                              >
                                Excluded from backups
                              </span>
                            </Badge>
                          )}
                          {itemExclusion.kind === "partial" && (
                            <Badge variant="outline">
                              <span title="Some items inside this folder are excluded from backups">
                                {itemExclusion.nested.length} excluded
                              </span>
                            </Badge>
                          )}
                        </div>
                      </Table.Cell>
                      <Table.Cell data-label="Size" className="whitespace-nowrap text-kumo-subtle tabular-nums">
                        {entry.isDirectory ? "—" : formatBytes(entry.size)}
                      </Table.Cell>
                      <Table.Cell data-label="Modified" className="whitespace-nowrap text-kumo-subtle">
                        {formatDate(entry.modifiedAt)}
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
                                aria-label={`Actions for ${entry.name}`}
                              />
                            }
                          />
                          <DropdownMenu.Content align="end">
                            {entry.isDirectory && (
                              <DropdownMenu.Item icon={FolderIcon} onClick={() => browse(entry.path)}>
                                Open folder
                              </DropdownMenu.Item>
                            )}
                            {image && !entry.isDirectory && (
                              <DropdownMenu.Item
                                icon={PhotoIcon}
                                onClick={() => setDialog({ kind: "preview", path: entry.path })}
                              >
                                Preview image
                              </DropdownMenu.Item>
                            )}
                            {canEditText(entry) && (
                              <DropdownMenu.Item icon={PencilIcon} onClick={() => void openEditor(entry)}>
                                Open as text
                              </DropdownMenu.Item>
                            )}
                            {isManaged(entry) && (
                              <DropdownMenu.LinkItem href={`/servers/${serverId}/properties`}>
                                Edit in Properties
                              </DropdownMenu.LinkItem>
                            )}
                            {!entry.isDirectory && (
                              <DropdownMenu.LinkItem
                                icon={DownloadIcon}
                                href={api.fileDownloadUrl(serverId, entry.path)}
                              >
                                Download
                              </DropdownMenu.LinkItem>
                            )}
                            {canInstallPlugin(entry) && (
                              <DropdownMenu.Item
                                icon={PackageIcon}
                                disabled={!canModify || pluginInstall.isPending}
                                onClick={() => pluginInstall.mutate({ kind: "files", path: entry.path })}
                              >
                                Install plugin (copy to plugins)
                              </DropdownMenu.Item>
                            )}
                            {!entry.isDirectory && entry.name.toLowerCase().endsWith(".zip") && (
                              <DropdownMenu.Item
                                icon={FileZipIcon}
                                disabled={!canModify}
                                onClick={() => setDialog({ kind: "extract", entry })}
                              >
                                Preview extraction
                              </DropdownMenu.Item>
                            )}
                            <DropdownMenu.Item
                              icon={ArrowsLeftRightIcon}
                              disabled={!canModify || isManaged(entry)}
                              onClick={() => {
                                mutate.reset()
                                setDialog({ kind: "operation", operation: { type: "move", entry }, value: entry.path })
                              }}
                            >
                              Move or rename
                            </DropdownMenu.Item>
                            <DropdownMenu.Item icon={InfoCircleIcon} onClick={() => openProperties(entry)}>
                              Properties
                            </DropdownMenu.Item>
                            <DropdownMenu.Separator />
                            <DropdownMenu.Item
                              icon={TrashIcon}
                              variant="danger"
                              disabled={!canModify || isManaged(entry)}
                              onClick={() => {
                                mutate.reset()
                                setDialog({ kind: "delete", entry })
                              }}
                            >
                              Delete
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu>
                      </Table.Cell>
                    </Table.Row>
                  )
                })}
              </Table.Body>
            </Table>
            {files.data && files.data.length > 0 && !matches.length && (
              <EmptyState
                inset
                title="No matching files"
                action={<Button onClick={() => updateListing("filter", "")}>Clear filter</Button>}
              />
            )}
            {!files.data?.length && (
              <EmptyState
                inset
                size="sm"
                icon={<FolderIcon />}
                title="This folder is empty"
                description="Upload a file or create a folder to get started."
              />
            )}
          </div>
        )}
      </Section>

      {pages > 1 && (
        <nav className="flex flex-wrap items-center justify-end gap-3" aria-label="File pages">
          <Button disabled={page === 1} onClick={() => updateListing("page", String(page - 1))}>
            Previous
          </Button>
          <span>
            Page {page} of {pages}
          </span>
          <Button disabled={page === pages} onClick={() => updateListing("page", String(page + 1))}>
            Next
          </Button>
        </nav>
      )}
      <FileExtract
        key={extracting?.path ?? "empty"}
        id={serverId}
        entry={extracting}
        folder={path}
        readOnly={!canModify}
        onClose={() => close("extract")}
        onDone={(directory) => {
          refreshRelated()
          browse(directory)
          toast.success("Files extracted")
        }}
      />
      <UploadQueue
        key={uploads ? "queue" : "none"}
        id={serverId}
        folder={path}
        files={uploads ?? []}
        existing={files.data ?? []}
        refresh={refreshRelated}
        readOnly={!canModify}
        onClose={() => close("upload")}
      />
      <Modal
        open={Boolean(propertiesEntry)}
        onOpenChange={(open) => {
          if (!open && !saveExclusions.isPending) close("properties")
        }}
        dismissible={!saveExclusions.isPending}
        size="lg"
        title={shownProperties?.name ?? "Properties"}
        description={shownProperties?.isDirectory ? "Folder properties" : "File properties"}
        footer={<ModalClose disabled={saveExclusions.isPending}>Close</ModalClose>}
      >
        {shownProperties &&
          (() => {
            const itemExclusion = supportsBackups
              ? exclusionState(excludedPaths, shownProperties.path, shownProperties.isDirectory)
              : { kind: "none" as const }
            const checked = itemExclusion.kind === "direct" || itemExclusion.kind === "inherited"
            const inherited = itemExclusion.kind === "inherited"
            const pathError = backupExclusionPathError(shownProperties.path)
            const saveError = exclusionError ?? saveExclusions.error?.message
            return (
              <div className="flex flex-col gap-5">
                <DetailList
                  className="sm:grid-cols-2"
                  items={[
                    { label: "Path", value: shownProperties.path, mono: true },
                    { label: "Type", value: shownProperties.isDirectory ? "Folder" : "File" },
                    ...(!shownProperties.isDirectory
                      ? [{ label: "Size", value: formatBytes(shownProperties.size) }]
                      : []),
                    { label: "Modified", value: formatDate(shownProperties.modifiedAt) },
                  ]}
                />
                {!shownProperties.isDirectory && (
                  <div className="flex flex-wrap items-center gap-2">
                    <LinkButton href={api.fileDownloadUrl(serverId, shownProperties.path)} download>
                      Download
                    </LinkButton>
                    {isManaged(shownProperties) && (
                      <Link to={`/servers/${serverId}/properties`} className="text-kumo-link underline">
                        Edit in Properties
                      </Link>
                    )}
                    {canInstallPlugin(shownProperties) && (
                      <Button
                        disabled={!canModify || pluginInstall.isPending}
                        onClick={() => {
                          pluginInstall.mutate({ kind: "files", path: shownProperties.path })
                          close("properties")
                        }}
                      >
                        Install plugin
                      </Button>
                    )}
                    {shownProperties.canEditText === false && (
                      <p className="basis-full text-sm text-kumo-subtle">
                        This file exceeds the panel’s text editor limit.
                      </p>
                    )}
                    {/\.jar$/i.test(shownProperties.name) && (
                      <p className="basis-full text-sm text-kumo-subtle">
                        Java archive. Install only if you trust its source.
                      </p>
                    )}
                  </div>
                )}
                {supportsBackups && (
                  <div className="flex flex-col gap-3 border-t border-kumo-hairline pt-4">
                    <h3 className="text-sm font-semibold text-kumo-default">Backups</h3>
                    <QueryFeedback query={backupSettings} title="Could not load backup exclusions" />
                    {backupSettings.isLoading ? (
                      <Skeleton className="h-10" />
                    ) : backupSettings.data ? (
                      <>
                        <SwitchField
                          id="file-backup-exclusion"
                          label="Exclude from backups"
                          description={
                            inherited
                              ? `Excluded because parent folder “${itemExclusion.ancestor}” is excluded from backups.`
                              : (pathError ??
                                (shownProperties.isDirectory
                                  ? "Leave this folder and everything inside it out of backups. Server exports still include everything."
                                  : "Leave this file out of backups. Server exports still include everything."))
                          }
                          checked={checked}
                          disabled={inherited || savingExclusions || backupSettings.isError || Boolean(pathError)}
                          onCheckedChange={(next) =>
                            updateExclusions(
                              toggleExcludedPath(excludedPaths, shownProperties.path),
                              next
                                ? `Excluded ${shownProperties.name} from backups`
                                : `Included ${shownProperties.name} in backups`
                            )
                          }
                        />
                        {criticalExclusions([shownProperties.path]).length > 0 && (
                          <p className="text-sm text-kumo-danger">
                            Excluding these files can leave world or server settings out of sync during restore.
                          </p>
                        )}
                        {itemExclusion.kind === "inherited" && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-kumo-elevated px-3 py-2.5 text-sm ring ring-kumo-hairline">
                            <span className="text-pretty text-kumo-subtle">
                              Remove the parent exclusion to manage this item on its own.
                            </span>
                            <Button
                              size="xs"
                              variant="secondary"
                              disabled={savingExclusions}
                              loading={saveExclusions.isPending}
                              onClick={() =>
                                updateExclusions(
                                  removeExcludedPath(excludedPaths, itemExclusion.ancestor),
                                  `Included ${itemExclusion.ancestor} in backups`
                                )
                              }
                            >
                              Include {itemExclusion.ancestor}
                            </Button>
                          </div>
                        )}
                        {itemExclusion.kind === "partial" && (
                          <p className="text-sm text-pretty text-kumo-subtle">
                            {itemExclusion.nested.length === 1
                              ? `1 item inside this folder is already excluded (${itemExclusion.nested[0]}).`
                              : `${itemExclusion.nested.length} items inside this folder are already excluded.`}{" "}
                            Excluding this folder replaces nested entries.
                          </p>
                        )}
                        {saveError && (
                          <Banner
                            variant="error"
                            role="alert"
                            title="Could not update backup exclusion"
                            description={saveError}
                          />
                        )}
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })()}
      </Modal>

      <Modal
        open={Boolean(operation)}
        dismissible={!mutate.isPending}
        onOpenChange={(open) => {
          if (!open && !mutate.isPending) close("operation")
        }}
        size="lg"
        title={
          shownOperation?.type === "move"
            ? "Move or rename"
            : shownOperation?.type === "create-folder"
              ? "Create folder"
              : "Create file"
        }
        description="Paths are always resolved inside the managed server directory."
        footer={
          <>
            <ModalClose disabled={mutate.isPending} />
            <HintButton
              loading={mutate.isPending}
              type="submit"
              form="file-operation"
              variant="primary"
              disabled={!canModify || !operationValue.trim()}
              hint={modifyHint}
            >
              {shownOperation?.type === "move" ? "Move" : "Create"}
            </HintButton>
          </>
        }
      >
        <form id="file-operation" onSubmit={submitOperation}>
          {mutate.error && (
            <p role="alert" className="mb-2 text-sm text-kumo-danger">
              {mutate.error.message}
            </p>
          )}
          <Input
            ref={operationInput}
            disabled={mutate.isPending}
            label={shownOperation?.type === "move" ? "Destination path" : "Name"}
            className="font-mono"
            value={operationValue}
            onChange={(event) => dialog.kind === "operation" && setDialog({ ...dialog, value: event.target.value })}
            autoFocus
          />
        </form>
      </Modal>

      <Modal
        open={Boolean(editing)}
        onOpenChange={(open) => {
          if (!open) draft.confirmDiscard(() => close("editing"))
        }}
        className="h-[calc(100dvh-4rem)] sm:h-[min(90dvh,56rem)] sm:max-h-[min(90dvh,56rem)] sm:w-[min(72rem,calc(100vw-4rem))]"
        bodyClassName="pb-0"
        title={
          <span className="block truncate" title={shownEditing?.path}>
            Edit {shownEditing?.path.split("/").at(-1)}
          </span>
        }
        description={
          editing && editing.content !== editing.baseline.content
            ? "Unsaved changes. Select Save file to write them to the server."
            : "Changes are saved when you select Save file."
        }
        footer={
          <>
            <ModalClose>Close</ModalClose>
            <HintButton
              variant="primary"
              loading={mutate.isPending}
              disabled={
                !canModify ||
                !editing ||
                mutate.isPending ||
                !!editing.latest ||
                editing.content === editing.baseline.content
              }
              hint={modifyHint}
              onClick={() => editing && mutate.mutate(() => saveDraft(editing))}
            >
              Save file
            </HintButton>
          </>
        }
      >
        {editing && (
          <div className="flex flex-wrap gap-2 text-sm text-kumo-subtle">
            <span className="wrap-anywhere">{editing.path}</span> · {editing.baseline.encoding || "UTF-8"} /{" "}
            {lineEnding(editing.baseline.content)} → UTF-8 / {lineEnding(editing.content)}
          </div>
        )}
        {editing && mutate.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {mutate.error.message}
          </p>
        )}
        {editing?.latest && (
          <FileConflict
            path={editing.path}
            latest={editing.latest}
            draft={editing.content}
            pending={mutate.isPending || !canModify}
            reload={() =>
              draft.confirmDiscard(() => {
                mutate.reset()
                setDialog({
                  kind: "editing",
                  draft: { path: editing.path, baseline: editing.latest!, content: editing.latest!.content },
                })
              })
            }
            reapply={() => {
              mutate.reset()
              setDialog({
                kind: "editing",
                draft: { path: editing.path, baseline: editing.latest!, content: editing.content },
              })
            }}
            copy={(name) =>
              mutate.mutate(() => api.uploadFile(serverId, path, new File([editing.content], name)), {
                onSuccess: () =>
                  setDialog((current) =>
                    current.kind === "editing" && current.draft === editing ? { kind: "browsing" } : current
                  ),
              })
            }
          />
        )}
        {shownEditing && (
          <Suspense fallback={<Skeleton className="h-full min-h-0 flex-1" />}>
            <CodeEditor
              fileName={shownEditing.path}
              value={shownEditing.content}
              onChange={(content) => editing && setDialog({ kind: "editing", draft: { ...editing, content } })}
            />
          </Suspense>
        )}
      </Modal>
      <FileImagePreview
        serverId={serverId}
        path={dialog.kind === "preview" ? dialog.path : undefined}
        onClose={() => close("preview")}
      />
      {draft.dialog}
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) close("delete")
        }}
        title={`Delete ${shownDeleting?.path.split("/").at(-1) ?? "item"}?`}
        description={`Permanently remove /${shownDeleting?.path} · ${shownDeleting?.isDirectory ? "Folder and contents" : "File"} · ${formatBytes(shownDeleting?.size ?? 0)} · ${formatDate(shownDeleting?.modifiedAt)}`}
        confirmLabel="Delete"
        tone="danger"
        closeOnConfirm={false}
        pending={mutate.isPending}
        disabled={!canModify || !deletion.isSuccess || deletion.isFetching || mutate.isError}
        onConfirm={() => {
          const preview = deletion.data
          if (deleting && preview && preview.path === deleting.path)
            mutate.mutate(() => api.deleteFile(serverId, preview.path, preview.revision), {
              onSuccess: () => close("delete"),
            })
        }}
      >
        {deletion.isFetching && <p role="status">Checking current contents…</p>}
        {deletion.data?.isDirectory && (
          <p role="status">
            {formatCount(deletion.data.files, "file")} will be deleted, including files in subfolders.
          </p>
        )}
        {(mutate.error || deletion.error) && (
          <div className="grid gap-2">
            <p role="alert" className="text-kumo-danger">
              {(mutate.error ?? deletion.error)?.message}
            </p>
            <Button
              disabled={deletion.isFetching}
              onClick={() => {
                mutate.reset()
                void deletion.refetch()
              }}
            >
              Review current contents
            </Button>
          </div>
        )}
      </ConfirmDialog>
      <ExtensionReplaceDialog
        kind="plugin"
        replacements={pluginInstall.pendingReplacement}
        pending={pluginInstall.isPending}
        onConfirm={pluginInstall.confirmReplacement}
        onCancel={pluginInstall.cancelReplacement}
      />
    </Page>
  )
}
