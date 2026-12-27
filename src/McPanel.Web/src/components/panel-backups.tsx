import { jobPhase } from "@/lib/job-lifecycle"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Badge, Banner, Button, LinkButton } from "@cloudflare/kumo"
import { ActivityIcon, CloudUploadIcon, DownloadIcon, ServersIcon } from "@/components/icons"
import {formatBytes,formatDate} from "@/lib/format"
import {DetailList} from "./section"
import { api } from "@/lib/api"
import { toast } from "@/lib/toast"
import { QueryFeedback, Skeleton } from "@/components/feedback"
import { Section } from "@/components/section"

export function PanelBackups() {
  const client = useQueryClient()
  const recovery = useQuery({ queryKey: ["recovery"], queryFn: api.recovery, refetchInterval: 20000 })
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: api.jobs, refetchInterval: query=>query.state.data?.some(job=>jobPhase(job.state)==="active")?3000:20000 })
  const capture = useMutation({
    mutationFn: api.createRecovery,
    onSuccess: () => {
      toast.message("Panel backup queued", { description: "Follow its progress in Activity." })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["recovery"] })
    },
    onError: (error) => toast.error(error.message),
  })
  const retry=useMutation({
    mutationFn:api.retryReplication,
    onSuccess:()=>{
      toast.message("Copy queued for verification")
      void client.invalidateQueries({queryKey:["jobs"]})
      void client.invalidateQueries({queryKey:["recovery"]})
    },
  })
  const busy=capture.isPending||retry.isPending||Boolean(jobs.data?.some(job=>["PanelRecovery","PanelReplication"].includes(job.type)&&jobPhase(job.state)==="active"))
  const status=recovery.data
  const pressure=status?.freeBytes!=null && status.freeBytes<=(status.reservedBytes??0)+(status.inFlightBytes??0)

  return <Section
    title="Panel backups"
    description="Export panel settings, the administrator account, shared icons, and encryption keys. Instance files and registrations are excluded."
    footer={<div className="flex w-full flex-wrap justify-end gap-2">
      <LinkButton href="/activity" variant="secondary" icon={ActivityIcon}>View activity</LinkButton>
      <Button variant="primary" icon={ServersIcon} loading={busy} disabled={jobs.isLoading || jobs.isError || recovery.isLoading || recovery.isError} onClick={() => capture.mutate()}>{busy ? "Backup in progress" : "Create panel backup"}</Button>
    </div>}
  >
    <div className="flex flex-col gap-1.5 text-sm text-kumo-subtle">
      <p>Restore this backup to recover the panel, then import instance exports separately. Restore and import use the command line.</p>
      <p>These files contain private keys and account data. Keep downloads somewhere only you can access.</p>
    </div>
    <QueryFeedback query={recovery} />
    <QueryFeedback query={jobs} />
    {recovery.isLoading ? <Skeleton className="h-16" /> : recovery.data && <Banner
      variant={recovery.data.configured ? "default" : "secondary"}
      icon={<CloudUploadIcon />}
      title={recovery.data.configured ? "Automatic remote copies enabled" : "Backups stay on this machine"}
      description={recovery.data.configured
        ? `A panel backup runs every ${recovery.data.intervalMinutes} minutes and is copied to your configured network storage. Export instance files separately.`
        : "Download a backup and store it on another machine to protect against disk or host failure. Automatic remote copies are optional and are not configured."}
    />}
    {status && <>
      <DetailList className="grid-cols-2" items={[
        {label:"Last local capture",value:formatDate(status.lastLocalAt??status.points.find(row=>row.available!==false)?.createdAt)},
        {label:"Last remote verification",value:formatDate(status.lastVerifiedAt)},
        ...(status.configured&&status.graceMinutes!=null?[{label:`Remote deadline · ${status.graceMinutes} min grace`,value:status.remoteDeadline?formatDate(status.remoteDeadline):"First capture needed"}]:[]),
        {label:status.retryId?"Next copy retry":"Next scheduled capture",value:status.configured?formatDate(status.nextAt):"Off"},
        {label:"Local backup storage",value:formatBytes(status.usedBytes??status.points.reduce((sum,p)=>sum+p.size,0))},
      ]}/>
      {status.freeBytes!=null&&<p role={pressure?"alert":undefined} className={pressure?"text-sm text-kumo-danger":"text-sm text-kumo-subtle"}>{formatBytes(status.freeBytes)} free · {formatBytes(status.reservedBytes??0)} recovery reserve · {formatBytes(status.inFlightBytes??0)} reserved by current jobs. {pressure&&"Free space before capturing again."}</p>}
      {retry.error&&<p role="alert" className="text-sm text-kumo-danger">{retry.error.message}</p>}
    </>}
    {recovery.data && <div className="flex flex-col gap-2">
      <h3 className="text-base font-semibold text-kumo-default">Saved backups</h3>
      {recovery.data.points.length === 0
        ? <p className="text-sm text-kumo-subtle">No panel backups yet. Create one before moving to a new machine.</p>
        : <ul className="flex flex-col divide-y divide-kumo-hairline rounded-lg ring ring-kumo-hairline">
          {recovery.data.points.map((point) => <li key={point.id} className="flex flex-col gap-3 px-3 py-3 @md/section:flex-row @md/section:items-center @md/section:justify-between">
            <div className="flex min-w-0 flex-col gap-1.5">
              <time dateTime={point.createdAt} className="text-sm font-medium text-kumo-default">{new Date(point.createdAt).toLocaleString()}</time>
              <div className="flex flex-wrap gap-1.5">
                {point.includesInstances && <Badge variant="outline">Legacy backup · includes instances</Badge>}
                <Badge variant={point.verifiedAt ? "success" : "neutral"} appearance="dot">{point.verifiedAt ? "Remote copy verified" : point.available===false?"Local file missing":"Saved locally"}</Badge>
              </div>
              <span className="text-sm text-kumo-subtle">{formatBytes(point.size)}{point.replicatedAt&&` · Copied ${formatDate(point.replicatedAt)}`}{point.verifiedAt&&` · Verified ${formatDate(point.verifiedAt)}`}</span>
              {point.verifiedAt&&point.available===false&&<p className="text-sm">The local file is missing.</p>}
              {point.error && <p className="text-sm text-kumo-danger [overflow-wrap:anywhere]">Remote copy failed · {point.error}</p>}
              {point.sha256&&<details className="text-sm"><summary className="cursor-pointer">Archive checksum</summary><code className="wrap-anywhere">SHA-256 · {point.sha256}</code></details>}
            </div>
            {point.available!==false&&<div className="flex flex-wrap gap-2">
              {!!recovery.data?.configured&&!point.verifiedAt&&<Button size="sm" disabled={busy||jobs.isError||recovery.isError} onClick={()=>retry.mutate(point.id)}>Retry remote copy</Button>}
              <LinkButton size="sm" variant="secondary" icon={DownloadIcon} href={api.recoveryDownloadUrl(point.id)} download>Download</LinkButton>
            </div>}
          </li>)}
        </ul>}
    </div>}
  </Section>
}
