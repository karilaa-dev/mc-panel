import { writeStatus } from "@/lib/write-receipts"
import { useEffect, useRef, useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { Button, Checkbox, Input, LinkButton } from "@cloudflare/kumo"
import { api } from "@/lib/api"
import type { FileEntryDto, FileRevisionDto } from "@/lib/contracts"
import { formatBytes, formatCount, formatDate } from "@/lib/format"
import { Modal, ModalClose } from "./modal"
import { ProgressBar } from "./controls"
import { ErrorBanner } from "./feedback"

export function FileExtract({
  id,
  entry,
  folder,
  onClose,
  onDone,
  readOnly,
}: {
  id: string
  entry?: FileEntryDto
  folder: string
  onClose: () => void
  onDone: (path: string) => void
  readOnly: boolean
}) {
  const name = entry?.name.replace(/\.zip$/i, "") || "extracted"
  const [destination, setDestination] = useState([folder, name].filter(Boolean).join("/"))
  const [confirmed, setConfirmed] = useState(false)
  const preview = useMutation({ mutationFn: () => api.previewArchive(id, entry!.path, destination.trim()) })
  const extract = useMutation({
    mutationFn: () => api.extractFile(id, entry!.path, destination.trim(), preview.data!.revision, confirmed),
    onSuccess: () => onDone(destination.trim()),
    onError: () => {
      preview.reset()
      setConfirmed(false)
    },
  })
  const busy = preview.isPending || extract.isPending
  const files = preview.data?.replacements ?? []
  const error = preview.error || extract.error
  return (
    <Modal
      open={!!entry}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
      dismissible={!busy}
      title={`Extract ${entry?.name ?? "archive"}`}
      description="Use a new folder to avoid replacing existing files. Leave the path empty for the server root."
      footer={
        <>
          <ModalClose disabled={busy} />
          {entry && (
            <LinkButton href={api.fileDownloadUrl(id, entry.path)} download>
              Download
            </LinkButton>
          )}
          {preview.data ? (
            <Button
              variant={files.length ? "destructive" : "primary"}
              loading={extract.isPending}
              disabled={readOnly || (!!files.length && !confirmed)}
              onClick={() => extract.mutate()}
            >
              Extract files
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={preview.isPending}
              disabled={readOnly}
              onClick={() => {
                extract.reset()
                preview.mutate()
              }}
            >
              Preview extraction
            </Button>
          )}
        </>
      }
    >
      <Input
        label="Destination from root"
        value={destination}
        disabled={busy}
        onChange={(e) => {
          setDestination(e.target.value)
          setConfirmed(false)
          preview.reset()
          extract.reset()
        }}
      />
      {error && <ErrorBanner title="Extraction unavailable" description={error.message} />}
      {preview.data && (
        <div className="flex flex-col gap-3">
          <p className="wrap-anywhere">
            {formatCount(preview.data.files, "file")} · {formatBytes(preview.data.bytes)} → /{preview.data.destination}
          </p>
          <p>
            {formatCount(files.length, "replacement")} · {formatBytes(files.reduce((sum, f) => sum + f.size, 0))}{" "}
            currently on disk
          </p>
          {files.length > 0 && (
            <>
              <ul className="max-h-52 overflow-auto text-sm">
                {files.map((f) => (
                  <li key={f.path} className="py-1 wrap-anywhere">
                    {f.path} · {formatBytes(f.size)} · {formatDate(f.modifiedAt)}
                  </li>
                ))}
              </ul>
              <Checkbox
                checked={confirmed}
                disabled={busy}
                onCheckedChange={(v) => setConfirmed(v === true)}
                label="Replace the listed files"
              />
            </>
          )}
        </div>
      )}
    </Modal>
  )
}

type Transfer = {
  file: File
  status: "Ready" | "Conflict" | "Uploading" | "Skipped" | "Uploaded" | "Failed" | "Canceled" | "Unconfirmed"
  receipt?: string
  progress: number
  error?: string
  previous?: FileRevisionDto
  approved?: boolean
}

export function UploadQueue({
  id,
  folder,
  files,
  existing,
  refresh,
  readOnly,
  onClose,
}: {
  id: string
  folder: string
  files: File[]
  existing: FileEntryDto[]
  refresh: () => void
  readOnly: boolean
  onClose: () => void
}) {
  const [rows, setRows] = useState<Transfer[]>(() =>
    files.map((file) => ({
      file,
      status: existing.some((e) => e.name === file.name) ? "Conflict" : "Ready",
      progress: 0,
    }))
  )
  const [running, setRunning] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const stopped = useRef(false)
  useEffect(
    () => () => {
      stopped.current = true
      controller.current?.abort()
    },
    []
  )
  const patch = (index: number, delta: Partial<Transfer>) =>
    setRows((previous) => previous.map((item, i) => (i === index ? { ...item, ...delta } : item)))
  async function inspect(row: Transfer, index: number) {
    setRunning(true)
    try {
      const previous = await api.fileRevision(id, [folder, row.file.name].filter(Boolean).join("/"))
      patch(index, { previous, error: undefined, approved: false, status: "Conflict" })
    } catch (error) {
      patch(index, { status: "Failed", error: error instanceof Error ? error.message : "Could not check the target." })
    } finally {
      setRunning(false)
    }
  }
  const ready = rows.filter((row) => row.status === "Ready")
  const uploaded = rows.filter((row) => row.status === "Uploaded").length
  async function run() {
    if (running || readOnly) return
    stopped.current = false
    setRunning(true)
    try {
      for (const [i, row] of rows.entries()) {
        if (stopped.current) break
        if (row.status !== "Ready") continue
        const abort = new AbortController()
        controller.current = abort
        patch(i, { status: "Uploading", progress: 0, error: undefined })
        try {
          await api.transferFile(
            id,
            folder,
            row.file,
            row.approved ? row.previous?.revision : undefined,
            abort.signal,
            (progress) => patch(i, { progress })
          )
          patch(i, { status: "Uploaded", progress: 100 })
        } catch (error) {
          const { code, receipt } = error as { code?: string; receipt?: string }
          if (code === "OUTCOME_UNKNOWN" && receipt) {
            patch(i, {
              status: "Unconfirmed",
              receipt,
              approved: false,
              previous: undefined,
              error: "The transfer may have finished. Check its receipt before retrying.",
            })
            continue
          }
          patch(i, {
            status: abort.signal.aborted
              ? "Canceled"
              : code === "FILE_EXISTS" || code === "FILE_REVISION_CONFLICT"
                ? "Conflict"
                : "Failed",
            previous: undefined,
            approved: false,
            error: error instanceof Error ? error.message : "Upload failed.",
          })
        }
      }
    } finally {
      controller.current = null
      setRunning(false)
      refresh()
    }
  }
  return (
    <Modal
      open={files.length > 0}
      title="Upload files"
      size="xl"
      dismissible={!running}
      onOpenChange={(open) => {
        if (!open && !running) onClose()
      }}
      description={`/${folder} · ${rows.length} selected · ${formatBytes(files.reduce((sum, f) => sum + f.size, 0))}`}
      footer={
        <>
          <p className="mr-auto text-sm" role="status">
            {uploaded} uploaded · {rows.filter((row) => row.status === "Conflict").length} conflicts
          </p>
          {running ? (
            <Button
              onClick={() => {
                stopped.current = true
                controller.current?.abort()
              }}
            >
              Cancel queue
            </Button>
          ) : (
            <>
              <ModalClose>Close</ModalClose>
              <Button variant="primary" disabled={!ready.length || readOnly} onClick={() => void run()}>
                Upload ready ({ready.length})
              </Button>
            </>
          )}
        </>
      }
    >
      <ul className="divide-y divide-kumo-line">
        {rows.map((row, i) => (
          <li key={i} className="flex flex-col items-start gap-2 py-3">
            <p className="text-sm wrap-anywhere">
              {row.file.name} · {formatBytes(row.file.size)} ·{" "}
              {row.approved && row.status === "Ready" ? "Replace approved" : row.status}
            </p>
            {row.error && (
              <p role="alert" className="text-sm text-kumo-danger">
                {row.error}
              </p>
            )}
            {row.status === "Uploading" && (
              <>
                <ProgressBar label="Uploading" value={row.progress} />
                <Button size="sm" onClick={() => controller.current?.abort()}>
                  Cancel file
                </Button>
              </>
            )}
            {row.status === "Unconfirmed" && row.receipt && (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={running}
                  onClick={async () => {
                    setRunning(true)
                    if ((await writeStatus(row.receipt!)) === 204) {
                      patch(i, { status: "Uploaded", progress: 100, error: undefined })
                      refresh()
                    } else patch(i, { error: "No receipt yet. Check the destination or wait before uploading again." })
                    setRunning(false)
                  }}
                >
                  Check upload
                </Button>
                <Button size="sm" disabled={running} onClick={() => void inspect(row, i)}>
                  Inspect destination
                </Button>
              </div>
            )}
            {row.status === "Conflict" && !row.previous && (
              <Button size="sm" disabled={running} onClick={() => void inspect(row, i)}>
                Review replacement
              </Button>
            )}
            {row.status === "Conflict" && row.previous && (
              <>
                <p className="text-sm wrap-anywhere text-kumo-subtle">
                  On disk · /{row.previous.path} · {formatBytes(row.previous.size)} ·{" "}
                  {formatDate(row.previous.modifiedAt)}
                </p>
                <Button
                  size="sm"
                  variant="secondary-destructive"
                  disabled={running}
                  onClick={() => patch(i, { status: "Ready", approved: true })}
                >
                  Replace this version
                </Button>
              </>
            )}
            {["Failed", "Canceled", "Skipped"].includes(row.status) && (
              <Button
                size="sm"
                disabled={running}
                onClick={() => patch(i, { status: "Ready", previous: undefined, approved: false, error: undefined })}
              >
                Retry
              </Button>
            )}
            {["Conflict", "Ready"].includes(row.status) && (
              <Button
                variant="ghost"
                size="sm"
                disabled={running}
                onClick={() => patch(i, { status: "Skipped", approved: false })}
              >
                Skip
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  )
}
