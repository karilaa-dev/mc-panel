import type { ReactNode } from "react"
import { ConfirmDialog } from "@/components/modal"
import { useRetained } from "@/hooks/use-retained"
import type { ConfirmedExtensionReplacementDto, ExtensionReplacementDto, ExtensionReplacementFileDto } from "@/lib/contracts"
import type { UpdateReplacement } from "@/lib/extension-update-jobs"

const reasons: Record<ExtensionReplacementDto["reason"], string> = {
  "same-plugin-id": "Same plugin ID",
  "same-file-name": "Same file name",
  "dependency-version": "Dependency at another version",
}

/**
 * The installed files a confirmation names, each with the content the administrator was shown and
 * the content shown replacing it. The server replaces nothing when either side has changed since.
 */
function confirmedReplacements(replacements: ExtensionReplacementDto[]): ConfirmedExtensionReplacementDto[] {
  return replacements.map((item) => ({ fileName: item.installed.fileName, sha512: item.installedSha512, incomingSha512: item.incomingSha512 }))
}

function Side({ label, file }: { label: string; file: ExtensionReplacementFileDto }) {
  return <>
    <dt className="text-sm text-kumo-subtle">{label}</dt>
    <dd className="flex min-w-0 flex-col">
      <span className="font-medium text-kumo-default [overflow-wrap:anywhere]">
        {file.name ?? file.fileName}{file.version ? <span className="font-normal text-kumo-subtle tabular-nums"> {file.version}</span> : null}
      </span>
      <span className="font-mono text-xs text-kumo-subtle [overflow-wrap:anywhere]">{file.fileName}</span>
    </dd>
  </>
}

function ReplacementRow({ item }: { item: ExtensionReplacementDto }) {
  return <li className="flex flex-col gap-2 rounded-lg bg-kumo-elevated p-3 ring ring-kumo-hairline">
    <p className="text-xs font-medium text-kumo-subtle">{reasons[item.reason] ?? "Conflicting file"}</p>
    <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2">
      <Side label="Installed" file={item.installed} />
      <Side label="Replaced by" file={item.incoming} />
    </dl>
  </li>
}

// A long list scrolls inside the dialog, so its title and actions stay in view.
const scrollList = "flex min-h-0 shrink flex-col gap-3 overflow-y-auto overscroll-contain rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand"

/**
 * Asks before an install replaces installed files it collides with: another copy of the plugin, a
 * file of the same name or a dependency at another version. Each row shows the installed file and
 * the one that takes its place. Cancel, Escape and the initial focus all keep the installed files.
 */
export function ExtensionReplaceDialog({ replacements, kind, pending = false, description, onConfirm, onCancel }: {
  replacements: ExtensionReplacementDto[] | undefined
  kind: "mod" | "plugin"
  pending?: boolean
  /** Replaces the default explanation, for a conflict found while a queued job ran. */
  description?: ReactNode
  onConfirm: (replace: ConfirmedExtensionReplacementDto[]) => void
  onCancel: () => void
}) {
  // Keep the rows while the dialog animates closed.
  const items = useRetained(replacements?.length ? replacements : undefined) ?? []
  const count = items.length
  return <ConfirmDialog
    open={Boolean(replacements?.length)}
    onOpenChange={(open) => { if (!open) onCancel() }}
    title={count > 1 ? `Replace ${count} installed files?` : `Replace the installed ${kind}?`}
    description={description ?? (count > 1
      ? "Different versions are already installed. Replacing removes each installed file and installs the new one in its place."
      : "A different version is already installed. Replacing removes the installed file and installs the new one in its place.")}
    confirmLabel={count > 1 ? `Replace ${count} files` : "Replace"}
    pending={pending}
    onConfirm={() => onConfirm(confirmedReplacements(items))}
  >
    <ul className={scrollList} aria-label="Files to replace">
      {items.map((item) => <ReplacementRow key={item.installed.fileName} item={item} />)}
    </ul>
  </ConfirmDialog>
}

/**
 * The same question for several updates at once, grouped by the update that needs each
 * replacement, so every confirmation travels with its own update only. `others` counts the
 * updates in the same action that replace nothing else; when there are some, a second action
 * ("Update 2 without conflicts") applies only those. Cancel queues nothing.
 */
export function ExtensionUpdatesReplaceDialog({ entries, kind, others = 0, retry = false, onConfirm, onSkip, onCancel }: {
  entries: UpdateReplacement[] | undefined
  kind: "mod" | "plugin"
  /** Updates in the same action that replace nothing else. */
  others?: number
  /** The conflicts were found while the updates ran, so confirming retries just these. */
  retry?: boolean
  onConfirm: (confirmed: UpdateReplacement[]) => void
  onSkip?: () => void
  onCancel: () => void
}) {
  const items = useRetained(entries?.length ? entries : undefined) ?? []
  const count = items.length
  const files = new Set(items.flatMap((entry) => entry.replacements.map((item) => item.installed.fileName))).size
  return <ConfirmDialog
    open={Boolean(entries?.length)}
    onOpenChange={(open) => { if (!open) onCancel() }}
    title={`Replace ${files === 1 ? "an installed file" : `${files} installed files`}?`}
    description={retry
      ? count === 1
        ? `While it ran, one update found another installed ${kind} to replace and changed nothing. Replacing retries just this update.`
        : `While they ran, ${count} updates found other installed ${kind}s to replace and changed nothing. Replacing retries just these updates.`
      : `${count === 1 ? "One update" : `${count} updates`} would also replace other installed ${kind}s. Replacing removes each installed file listed under its update and installs the new one in its place.`}
    confirmLabel={retry ? "Replace and retry" : others ? "Replace and update all" : "Replace and update"}
    secondaryAction={!retry && others > 0 && onSkip ? { label: `Update ${others} without conflicts`, onClick: onSkip } : undefined}
    onConfirm={() => onConfirm(items.map((entry) => ({ ...entry, target: { ...entry.target, replace: confirmedReplacements(entry.replacements) } })))}
  >
    {/* Focusable, so a keyboard can scroll it, as the Update all list is. */}
    <ul tabIndex={0} className={scrollList} aria-label="Updates with files to replace">
      {items.map(({ target, replacements }) => <li key={target.fileName} data-replace-target={target.fileName} className="flex min-w-0 flex-col gap-2">
        <p className="flex min-w-0 flex-col">
          <span className="truncate font-medium text-kumo-default" title={target.name}>{target.name}</span>
          <span className="text-sm text-kumo-subtle tabular-nums [overflow-wrap:anywhere]">
            {target.installed}<span aria-hidden="true"> → </span><span className="sr-only"> to </span>{target.versionNumber}
          </span>
        </p>
        <ul className="flex flex-col gap-2" aria-label={`Files ${target.name} replaces`}>
          {replacements.map((item) => <ReplacementRow key={item.installed.fileName} item={item} />)}
        </ul>
      </li>)}
    </ul>
  </ConfirmDialog>
}
