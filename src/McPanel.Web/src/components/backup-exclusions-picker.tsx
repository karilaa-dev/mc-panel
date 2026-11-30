import { useId, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Badge, Banner, Button, Checkbox, cn } from "@cloudflare/kumo"
import {
  ArrowBackUpIcon,
  ChevronRightIcon,
  FileIcon,
  FolderFilledIcon,
  FolderIcon,
  HomeIcon,
  PhotoIcon,
  RefreshIcon,
  XIcon,
} from "@/components/icons"
import { EmptyState, QueryFeedback, Skeleton } from "@/components/feedback"
import { Modal, ModalClose } from "@/components/modal"
import { api } from "@/lib/api"
import {
  exclusionState,
  MAX_BACKUP_EXCLUSIONS,
  normalizeExcludedPaths,
  removeExcludedPath,
  sameExcludedPaths,
  toggleExcludedPath,
} from "@/lib/backup-exclusions"
import { imageFileType } from "@/lib/image-file"
import { toast } from "@/lib/toast"

const formatBytes = (value: number) => {
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`
  return `${(value / 1024 ** 3).toFixed(1)} GiB`
}

export function BackupExclusionsModal({
  serverId,
  open,
  savedPaths,
  onOpenChange,
  onSaved,
}: {
  serverId: string
  open: boolean
  savedPaths: string[]
  onOpenChange: (open: boolean) => void
  onSaved: (paths: string[]) => void
}) {
  const queryClient = useQueryClient()
  const listId = useId()
  const [path, setPath] = useState("")
  const [draft, setDraft] = useState<string[]>()
  const [limitError, setLimitError] = useState<string>()

  const normalizedSaved = useMemo(() => normalizeExcludedPaths(savedPaths), [savedPaths])
  const current = useMemo(() => normalizeExcludedPaths(draft ?? normalizedSaved), [draft, normalizedSaved])
  const dirty = !sameExcludedPaths(current, normalizedSaved)
  const segments = path.split("/").filter(Boolean)

  const filesQueryKey = ["files", serverId, path]
  const files = useQuery({
    queryKey: filesQueryKey,
    queryFn: () => api.files(serverId, path),
    enabled: open,
  })

  const save = useMutation({
    mutationFn: (paths: string[]) => api.saveBackupSettings(serverId, paths),
    onSuccess: (result) => {
      queryClient.setQueryData(["backup-settings", serverId], result)
      onSaved(result.excludedPaths)
      toast.success("Backup exclusions saved")
      resetAndClose()
    },
  })

  const currentFolderState = path ? exclusionState(current, path, true) : { kind: "none" as const }
  const coveringAncestor =
    currentFolderState.kind === "direct"
      ? path
      : currentFolderState.kind === "inherited"
        ? currentFolderState.ancestor
        : undefined

  function resetAndClose() {
    setPath("")
    setDraft(undefined)
    setLimitError(undefined)
    save.reset()
    onOpenChange(false)
  }

  function handleToggle(target: string) {
    const next = toggleExcludedPath(current, target)
    if (next.length > MAX_BACKUP_EXCLUSIONS) {
      setLimitError(`You can exclude at most ${MAX_BACKUP_EXCLUSIONS} paths.`)
      return
    }
    setLimitError(undefined)
    if (save.isError) save.reset()
    setDraft(next)
  }

  function handleRemove(target: string) {
    setLimitError(undefined)
    if (save.isError) save.reset()
    setDraft(removeExcludedPath(current, target))
  }

  function handleClearAll() {
    setLimitError(undefined)
    if (save.isError) save.reset()
    setDraft([])
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !save.isPending) resetAndClose()
      }}
      dismissible={!save.isPending}
      size="xl"
      className="sm:w-[min(52rem,calc(100vw-4rem))]"
      title="Exclude files and folders"
      description="Check files or folders to leave them out of backups. Checking a folder excludes everything inside it."
      footer={
        <>
          <ModalClose disabled={save.isPending}>Cancel</ModalClose>
          <Button
            variant="primary"
            loading={save.isPending}
            disabled={!dirty || save.isPending}
            onClick={() => save.mutate(current)}
          >
            Save exclusions
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <nav
            className="-ml-2 flex min-w-0 flex-1 flex-wrap items-center gap-0.5 text-sm"
            aria-label="Backup exclusion file path"
          >
            <Button
              size="sm"
              variant="ghost"
              icon={HomeIcon}
              onClick={() => setPath("")}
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
                  className="max-w-44"
                  onClick={() => setPath(segments.slice(0, index + 1).join("/"))}
                  aria-current={index === segments.length - 1 ? "location" : undefined}
                >
                  <span className="truncate">{segment}</span>
                </Button>
              </span>
            ))}
          </nav>
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={RefreshIcon}
            aria-label="Refresh files"
            loading={files.isFetching && !files.isLoading}
            onClick={() => void queryClient.invalidateQueries({ queryKey: filesQueryKey })}
          />
        </div>

        {coveringAncestor && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-kumo-elevated px-3 py-2 text-sm ring ring-kumo-hairline">
            <p className="min-w-0 text-pretty text-kumo-subtle">
              Everything here is excluded via{" "}
              <code className="font-mono text-xs text-kumo-default [overflow-wrap:anywhere]">{coveringAncestor}</code>.
            </p>
            <Button
              size="xs"
              variant="secondary"
              disabled={save.isPending}
              onClick={() => handleRemove(coveringAncestor)}
            >
              Include {coveringAncestor}
            </Button>
          </div>
        )}

        <div className="flex min-h-48 max-h-[42vh] flex-col overflow-y-auto rounded-lg bg-kumo-base ring ring-kumo-hairline">
          <QueryFeedback query={files} />
          {files.isLoading ? (
            <div className="flex flex-col gap-2.5 p-3">
              {Array.from({ length: 5 }, (_, index) => (
                <Skeleton key={index} className="h-8" />
              ))}
            </div>
          ) : files.isError && !files.data ? null : (
            <>
              <ul className="divide-y divide-kumo-hairline" aria-label="Server files and folders">
                {segments.length > 0 && (
                  <li>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="w-full justify-start rounded-none px-3 py-2"
                      icon={ArrowBackUpIcon}
                      onClick={() => setPath(segments.slice(0, -1).join("/"))}
                    >
                      Parent folder
                    </Button>
                  </li>
                )}
                {files.data?.map((entry, index) => {
                  const state = exclusionState(current, entry.path, entry.isDirectory)
                  const checked = state.kind === "direct" || state.kind === "inherited"
                  const indeterminate = state.kind === "partial"
                  const inherited = state.kind === "inherited"
                  const image = !entry.isDirectory && imageFileType(entry.path)
                  const EntryIcon = entry.isDirectory ? FolderFilledIcon : image ? PhotoIcon : FileIcon
                  const fileLabelId = `${listId}-entry-${index}`

                  return (
                    <li
                      key={entry.path}
                      className={cn(
                        "flex items-center gap-3.5 px-3 py-2 text-sm transition-colors hover:bg-kumo-tint",
                        checked && "bg-kumo-elevated/60",
                      )}
                    >
                      {entry.isDirectory ? (
                        <>
                          <Checkbox
                            aria-label={`Exclude ${entry.path} from backups`}
                            checked={checked}
                            indeterminate={indeterminate}
                            disabled={inherited || save.isPending}
                            onCheckedChange={() => handleToggle(entry.path)}
                          />
                          <button
                            type="button"
                            aria-label={`Open folder ${entry.name}`}
                            className="relative z-1 flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-0.5 text-left text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none"
                            onClick={() => setPath(entry.path)}
                          >
                            <EntryIcon
                              size={18}
                              className="shrink-0 text-(--color-kumo-brand)"
                              aria-hidden="true"
                            />
                            <span className="truncate font-medium" title={entry.name}>
                              {entry.name}
                            </span>
                            {state.kind === "partial" && (
                              <Badge variant="outline" className="shrink-0">
                                {state.nested.length} excluded
                              </Badge>
                            )}
                            {state.kind === "inherited" && (
                              <Badge variant="outline" className="shrink-0">
                                via {state.ancestor}
                              </Badge>
                            )}
                            <ChevronRightIcon
                              size={16}
                              className="ml-auto shrink-0 text-kumo-subtle"
                              aria-hidden="true"
                            />
                          </button>
                        </>
                      ) : (
                        <label
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-3.5 py-0.5",
                            inherited || save.isPending ? "cursor-not-allowed" : "cursor-pointer",
                          )}
                        >
                          <span id={fileLabelId} className="sr-only">
                            Exclude {entry.path} from backups
                          </span>
                          <Checkbox
                            aria-labelledby={fileLabelId}
                            checked={checked}
                            disabled={inherited || save.isPending}
                            onCheckedChange={() => handleToggle(entry.path)}
                          />
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <EntryIcon size={18} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
                            <span className="truncate text-kumo-default" title={entry.name}>
                              {entry.name}
                            </span>
                            {state.kind === "inherited" && (
                              <Badge variant="outline" className="shrink-0">
                                via {state.ancestor}
                              </Badge>
                            )}
                          </span>
                          <span className="ml-auto shrink-0 text-xs text-kumo-subtle tabular-nums">
                            {formatBytes(entry.size)}
                          </span>
                        </label>
                      )}
                    </li>
                  )
                })}
              </ul>
              {!files.data?.length && (
                <EmptyState
                  inset
                  size="sm"
                  icon={<FolderIcon />}
                  title="This folder is empty"
                  description="There are no files or folders in this directory."
                />
              )}
            </>
          )}
        </div>

        {(limitError || save.error) && (
          <Banner
            variant="error"
            role="alert"
            title="Could not update exclusions"
            description={limitError ?? save.error?.message}
          />
        )}

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-kumo-default">
              Excluded paths{" "}
              <span className="font-normal text-kumo-subtle tabular-nums">
                ({current.length}/{MAX_BACKUP_EXCLUSIONS})
              </span>
            </span>
            {current.length > 0 && (
              <Button size="xs" variant="ghost" disabled={save.isPending} onClick={handleClearAll}>
                Clear all
              </Button>
            )}
          </div>
          {current.length === 0 ? (
            <p className="text-sm text-kumo-subtle">
              No paths selected. All server files will be included in backups.
            </p>
          ) : (
            <ul
              aria-label="Selected excluded paths"
              className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg bg-kumo-elevated p-2.5 ring ring-kumo-hairline"
            >
              {current.map((item) => (
                <li
                  key={item}
                  className="inline-flex max-w-full items-center gap-1 rounded-md bg-kumo-base py-0.5 pr-1 pl-2 font-mono text-xs text-kumo-default ring ring-kumo-line"
                >
                  <span className="truncate" title={item}>
                    {item}
                  </span>
                  <button
                    type="button"
                    disabled={save.isPending}
                    aria-label={`Remove ${item}`}
                    className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => handleRemove(item)}
                  >
                    <XIcon size={13} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  )
}
