import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { Button, Input, Select } from "@cloudflare/kumo"
import { api } from "@/lib/api"
import type { BackupDeadline } from "@/lib/contracts"
import { formatDate } from "@/lib/format"
import { toast } from "@/lib/toast"
import { QueryFeedback, Skeleton } from "./feedback"
import { DraftGuard } from "@/components/draft-guard"

function toDraft(value: BackupDeadline) {
  return {
    mode: value.targetMinutes === null ? "auto" : value.targetMinutes === 0 ? "off" : "custom",
    age: String(value.targetMinutes || 60),
    grace: String(value.graceMinutes),
    revision: value.revision,
  }
}
const valid = (value: string, min: number, max: number) =>
  /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max

export function BackupTarget({ serverId, locked, proxy }: { serverId: string; locked: boolean; proxy: boolean }) {
  const client = useQueryClient()
  const key = ["backup-target", serverId]
  const target = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.backupTarget(serverId, signal),
    refetchInterval: 30000,
  })
  const current = target.data
  const [draft, setDraft] = useState<ReturnType<typeof toDraft>>()
  const save = useMutation({
    mutationFn: (settings: Pick<BackupDeadline, "revision" | "graceMinutes" | "targetMinutes">) =>
      api.saveBackupTarget(serverId, settings),
    onSuccess: (data) => {
      client.setQueryData(key, data)
      setDraft(undefined)
      toast.success("Backup target saved. Warnings refresh within 30 seconds.")
    },
    onError: () => void target.refetch(),
  })
  const stale = draft?.revision !== current?.revision
  const invalidAge = draft?.mode === "custom" && !valid(draft.age, 1, 525600)
  const showGrace = draft && draft.mode !== "off" && !(proxy && draft.mode === "auto")
  const invalidGrace = showGrace && !valid(draft.grace, 0, 10080)
  return (
    <div className="grid min-w-0 gap-3 border-t border-kumo-hairline pt-3 text-sm">
      <QueryFeedback query={target} title="Backup target unavailable" />
      {target.isLoading ? (
        <Skeleton className="h-12" />
      ) : (
        current && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-medium">
                Backup target{current.overdue && <span className="text-kumo-danger"> · Overdue</span>}
              </h3>
              <div className="flex flex-wrap items-center gap-3">
                <Link className="text-kumo-link underline" to={`/servers/${serverId}/schedules`}>
                  View schedules
                </Link>
                {!draft && (
                  <Button
                    size="sm"
                    disabled={locked || target.isError}
                    onClick={() => {
                      save.reset()
                      setDraft(toDraft(current))
                    }}
                  >
                    Edit target
                  </Button>
                )}
              </div>
            </div>
            <div className="grid gap-1 wrap-anywhere">
              <p>
                {current.source}
                {!!current.targetMinutes && ` · ${current.targetMinutes} min`}
                {current.deadline && ` + ${current.graceMinutes} min grace`}
              </p>
              <p className="text-kumo-subtle">
                Last verified copy · {current.lastCopyAt ? formatDate(current.lastCopyAt) : "None"}
                {current.deadline && ` · Deadline ${formatDate(current.deadline)}`}
              </p>
            </div>
            {draft && (
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!stale && !invalidAge && !invalidGrace && !locked && !target.isError && !save.isPending)
                    save.mutate({
                      revision: draft.revision,
                      graceMinutes: showGrace ? Number(draft.grace) : current.graceMinutes,
                      targetMinutes: draft.mode === "auto" ? null : draft.mode === "off" ? 0 : Number(draft.age),
                    })
                }}
              >
                {JSON.stringify(draft) !== JSON.stringify(toDraft(current)) && <DraftGuard />}
                <fieldset disabled={save.isPending} className="grid min-w-0 gap-3 @lg/section:grid-cols-2">
                  <Select
                    label="Overdue warnings"
                    className="w-full"
                    items={[
                      {
                        value: "auto",
                        label: proxy ? "Automatic · optional for proxies" : "Automatic · follow schedules",
                      },
                      { value: "custom", label: "Custom maximum age" },
                      { value: "off", label: "Off" },
                    ]}
                    value={draft.mode}
                    onValueChange={(value) => {
                      if (value) setDraft({ ...draft, mode: value })
                    }}
                  />
                  {draft.mode === "custom" && (
                    <Input
                      label="Maximum age in minutes"
                      type="number"
                      min={1}
                      max={525600}
                      required
                      value={draft.age}
                      onChange={(e) => setDraft({ ...draft, age: e.target.value })}
                      aria-invalid={invalidAge}
                    />
                  )}
                  {showGrace && (
                    <Input
                      label="Grace period in minutes"
                      type="number"
                      min={0}
                      max={10080}
                      required
                      value={draft.grace}
                      onChange={(e) => setDraft({ ...draft, grace: e.target.value })}
                      aria-invalid={invalidGrace}
                    />
                  )}
                </fieldset>
                <p className="text-kumo-subtle">
                  {!showGrace
                    ? "Overdue warnings will be off. Failed backups will still be reported."
                    : draft.mode === "auto"
                      ? "The first recurring backup due after a verified copy sets the deadline. Without a recurring schedule the target is one hour."
                      : "Set how old the most recent verified copy can be before the grace period starts."}{" "}
                  Changing a target leaves schedules and stored copies unchanged.
                </p>
                {(invalidAge || invalidGrace) && (
                  <p role="alert" className="text-kumo-danger">
                    Use whole minutes. Maximum age is 1–525600 and grace is 0–10080.
                  </p>
                )}
                {save.error && (
                  <p role="alert" className="text-kumo-danger">
                    {save.error.message}
                  </p>
                )}
                {stale && (
                  <p role="alert">
                    This target changed elsewhere.{" "}
                    <Button
                      size="sm"
                      onClick={() => {
                        save.reset()
                        setDraft(toDraft(current))
                      }}
                      type="button"
                    >
                      Reload target
                    </Button>
                  </p>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" disabled={save.isPending} onClick={() => setDraft(undefined)}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={locked || stale || target.isError || invalidAge || invalidGrace || save.isPending}
                    loading={save.isPending}
                    variant="primary"
                  >
                    Save target
                  </Button>
                </div>
              </form>
            )}
          </>
        )
      )}
    </div>
  )
}
