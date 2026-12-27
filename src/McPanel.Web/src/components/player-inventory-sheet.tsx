import { createContext, useContext, useState, type CSSProperties } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import itemTextureManifest from "minecraft-textures/manifest/26.3.id.json"
import { Badge, Banner, Button } from "@cloudflare/kumo"
import { ArchiveIcon, EyeIcon, HistoryIcon, InfoCircleFilledIcon } from "@/components/icons"
import { api } from "@/lib/api"
import { formatDate } from "@/lib/format"
import type { InventoryItemDto, InventorySlotDto, PlayerDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"
import { useRetained } from "@/hooks/use-retained"
import { HintButton, SegmentedControl } from "@/components/controls"
import { ErrorBanner, InlineLoading } from "@/components/feedback"
import { ConfirmDialog, Modal, ModalClose, Sheet } from "@/components/modal"

type SlotKey = `${string}:${number}`
type TextureEntry = { readable: string; texture: string }

const keyOf = (section: string, index: number): SlotKey => `${section}:${index}`
const itemTextures = itemTextureManifest.items as Record<string, TextureEntry>

// Minecraft's UI sprites are tiny by design. They are scaled at an exact 2x with
// nearest-neighbor rendering so the inventory stays crisp on modern displays.
const INVENTORY_TEXTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEABAMAAACuXLVVAAAAFVBMVEUAAAD////GxsaLi4tVVVU3NzcAAADfJpm/AAAAAXRSTlMAQObYZgAAAV9JREFUeNrt2k1qwkAYgOGs3DulPYDaAzjSG0gvIO4VSu5/hG6SZhGEaZPJ17TPuxokwoNJxs+fpmlrdGuK22xr9FIOuFcBpNs3ALsKHd7LAQkgHvB67Xq7PuhSGXDqem4fdAcAAAD4RYDxtpmXBQwH94sEALB+wH7bFQUYbm3XwDTA8FLmKMDXQwGAHA04hQNyNOAUDsiLAIZt86lfpH339BFgqYmoB+SoU9ADwq+BaMC/3wdW8F5QfyIaABETUeApGO+SyVgOABAOWHYi8i0ZAMDqAeUTUXmzT0TXrkvUKbh0RxwBAAAAAAAA/iRg/GFn3LFf+CcVQOWpeKZF/vFtONMiAQAAAAAAAIQDpk3F0xfJRAQAAAAAAABgIjIRAQAAAAAAAJiI/G4IYCoGAAAAAAAAMBWbCQF253LA5nCuUTmg+agCuJUDNm2NGkmSJEmSJEmSJEmSJEmSJElSaZ+zQHAU0NO5VQAAAABJRU5ErkJggg=="
const SLOT_TEXTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAAAAABzpdGLAAAAGklEQVR42mMwRwfdDObdaOD/qBA+oe7/6AAAegu0DZDR1J0AAAAASUVORK5CYII="
const EQUIPMENT_TEXTURES = [
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQAgAAAABwKLgcAAAAAnRSTlMAAHaTzTgAAAAlSURBVHjaY0AHoiFAwoGRgQGIHJAJEREICywLJQRYgARrAJJ2AHTaAwNuYPNbAAAAAElFTkSuQmCC",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAQAAAC1+jfqAAAAL0lEQVR42mOgHgj9jwoxJLFpgDNxm0q5AjgDtzRhBQgOpjQ9FSAEEDwCsUFCJAIAh7oyeYXFjUwAAAAASUVORK5CYII=",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAQAAAC1+jfqAAAAJElEQVR42mOgHgj9jwoxpDE10EgByHacChDkMFYAgchsIiMRAC51R7miezs5AAAAAElFTkSuQmCC",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAQAAAC1+jfqAAAALklEQVR42mOgIwj9D4IIFoY0JjmIFEA4MBqNB2fAWZh8BIUpgVCAHjQIMbrEEQBsqT0ZlK1kQwAAAABJRU5ErkJggg==",
]
const OFFHAND_TEXTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAQAAAC1+jfqAAAAN0lEQVR42mMgEYT+D/2PUwoEESzc+jDFEJKYiggqgDNwSlOuAMHBJ025AoQAflchBzXeyCIxfgG0OC/RcznMKwAAAABJRU5ErkJggg=="

function itemsFromSlots(slots: InventorySlotDto[]) {
  return new Map<SlotKey, InventoryItemDto>(slots.flatMap((slot) => slot.item ? [[keyOf(slot.section, slot.index), slot.item]] : []))
}

export function PlayerInventorySheet({ serverId, player, open, onOpenChange }: { serverId: string; player?: PlayerDto; open: boolean; onOpenChange: (open: boolean) => void }) {
  const shownPlayer = useRetained(player)
  const uuid = shownPlayer?.uuid ?? ""
  const queryClient = useQueryClient()
  const [previewId, setPreviewId] = useState<string>()
  const shownPreviewId = useRetained(previewId)
  const [review, setReview] = useState<{ id: string; revision: string }>()
  const inventory = useQuery({
    queryKey: ["player-inventory", serverId, uuid],
    queryFn: ({ signal }) => api.playerInventory(serverId, uuid, signal),
    enabled: open && Boolean(uuid),
    refetchInterval: open ? 5_000 : false,
  })
  const backups = useQuery({
    queryKey: ["player-inventory-backups", serverId, uuid],
    queryFn: ({ signal }) => api.playerInventoryBackups(serverId, uuid, signal),
    enabled: open && Boolean(uuid),
  })
  const preview = useQuery({
    queryKey: ["player-inventory-backup", serverId, uuid, shownPreviewId],
    queryFn: ({ signal }) => api.playerInventoryBackup(serverId, uuid, shownPreviewId!, signal),
    enabled: open && Boolean(uuid) && Boolean(previewId),
  })
  const selected = useQuery({
    queryKey: ["player-inventory-backup", serverId, uuid, review?.id],
    queryFn: ({ signal }) => api.playerInventoryBackup(serverId, uuid, review!.id, signal),
    enabled: !!review && open,
  })
  const createBackup = useMutation({
    mutationFn: () => api.createPlayerInventoryBackup(serverId, uuid, inventory.data!.revision),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["player-inventory-backups", serverId, uuid] }); toast.success("Inventory backup created") },
    onError: (error) => { void inventory.refetch(); toast.error(error.message) },
  })
  const restore = useMutation({
    mutationFn: (target: { id: string; revision: string }) =>
      api.restorePlayerInventory(serverId, uuid, target.id, target.revision),
    onSuccess: (updated) => {
      setReview(undefined)
      queryClient.setQueryData(["player-inventory", serverId, uuid], updated)
      void queryClient.invalidateQueries({ queryKey: ["player-inventory-backups", serverId, uuid] })
      toast.success("Inventory backup restored")
    },
    onError: (error) => {
      void inventory.refetch()
      toast.error(error.message)
    },
  })
  const currentItems = inventory.data ? itemsFromSlots(inventory.data.slots) : new Map<SlotKey, InventoryItemDto>()

  const targetItems = itemsFromSlots(selected.data?.slots ?? [])
  const changes = [...new Set([...currentItems.keys(), ...targetItems.keys()])].filter(
    (key) => JSON.stringify(currentItems.get(key)) !== JSON.stringify(targetItems.get(key))
  )
  const stale = review && inventory.data?.revision !== review.revision
  return (
    <>
      <Sheet
        open={open}
        onOpenChange={(value) => {
          if (!value) {
            setPreviewId(undefined)
            setReview(undefined)
          }
          onOpenChange(value)
        }}
        title={`${shownPlayer?.name ?? "Player"} inventory`}
        description="Read-only saved inventory and Ender Chest, with inventory-only backups."
        className="max-w-3xl"
      >
        {inventory.isError ? (
          <ErrorBanner
            title="Inventory could not be loaded"
            description={inventory.error.message}
            onRetry={() => void inventory.refetch()}
            retryLabel="Try again"
          />
        ) : inventory.isLoading || !inventory.data ? (
          <div className="flex min-h-48 items-center justify-center">
            <InlineLoading>Loading saved inventory…</InlineLoading>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-kumo-subtle">
              <Badge variant={inventory.data.online ? "success" : "neutral"} appearance="dot">{inventory.data.online ? "Online · last saved snapshot" : "Offline"}</Badge>
              <span>Saved {formatDate(inventory.data.savedAt)}</span>
              {inventory.data.dataVersion && <span>· DataVersion {inventory.data.dataVersion}</span>}
            </div>
            {inventory.data.snapshotMayBeStale && <Banner variant="secondary" icon={<InfoCircleFilledIcon />} title="Player is online" description="This is Minecraft’s latest on-disk save and may be stale. Viewing, backup, and preview remain available; restore requires the player to be offline." />}
            <InventoryLayout items={currentItems} />
            {backups.isError ? (
              <ErrorBanner
                title="Could not load inventory backups"
                description={backups.error.message}
                onRetry={() => void backups.refetch()}
              />
            ) : backups.isLoading ? (
              <InlineLoading>Loading inventory backups…</InlineLoading>
            ) : (
              <RecoveryPanel
                backups={backups.data ?? []}
                online={inventory.data.online}
                backupPending={createBackup.isPending}
                restorePending={restore.isPending}
                onBackup={() => createBackup.mutate()}
                onPreview={setPreviewId}
                onRestore={(id) => {
                  restore.reset()
                  setReview({ id, revision: inventory.data!.revision })
                }}
              />
            )}
          </>
        )}
      </Sheet>
      <Modal
        open={Boolean(previewId)}
        onOpenChange={(value) => {
          if (!value) setPreviewId(undefined)
        }}
        size="xl"
        title="Inventory backup preview"
        description={
          preview.data
            ? `${preview.data.playerName} · ${formatDate(preview.data.backup.createdAt)}`
            : "Loading the inventory-only snapshot…"
        }
        footer={<ModalClose>Close</ModalClose>}
      >
        {preview.isError ? (
          <ErrorBanner
            title="Backup could not be previewed"
            description={preview.error.message}
            onRetry={() => void preview.refetch()}
          />
        ) : preview.isLoading || !preview.data ? (
          <div className="flex min-h-48 items-center justify-center">
            <InlineLoading>Loading backup…</InlineLoading>
          </div>
        ) : (
          <InventoryLayout items={itemsFromSlots(preview.data.slots)} />
        )}
      </Modal>
      <ConfirmDialog
        open={!!review}
        onOpenChange={(open) => {
          if (!open) setReview(undefined)
        }}
        title={`Restore ${shownPlayer?.name}’s inventory?`}
        description={
          selected.data
            ? `${formatDate(selected.data.backup.createdAt)} · The current inventory and Ender Chest will be backed up first. Restoring leaves position and health unchanged.`
            : "Checking the snapshot…"
        }
        pending={restore.isPending}
        confirmLabel="Restore backup"
        tone="danger"
        closeOnConfirm={false}
        disabled={
          !selected.data ||
          selected.data.backup.id !== review?.id ||
          selected.isError ||
          !!inventory.data?.online ||
          inventory.isError ||
          !!stale
        }
        onConfirm={() => review && restore.mutate(review)}
      >
        {selected.isError && (
          <ErrorBanner
            title="Could not compare inventories"
            description={selected.error.message}
            onRetry={() => void selected.refetch()}
          />
        )}
        {selected.data && (
          <>
            <p className="text-sm">
              {changes.length} slots with visible changes. Item data may contain additional differences.
            </p>
            <ul className="max-h-44 overflow-y-auto text-sm">
              {changes.map((key) => (
                <li className="border-b border-kumo-line py-1 wrap-anywhere" key={key}>
                  {slotName(key)} · {summary(currentItems.get(key))} → {summary(targetItems.get(key))}
                </li>
              ))}
            </ul>
          </>
        )}
        {(stale || inventory.data?.online || inventory.isError) && (
          <p role="alert">The player or inventory changed. Close and review the latest offline save.</p>
        )}
        {restore.error && <p role="alert">{restore.error.message}</p>}
      </ConfirmDialog>
    </>
  )
}

const SelectSlot = createContext<(key: SlotKey) => void>(() => {})
const sectionNames: Record<string, string> = {
  armor: "Armor",
  offhand: "Offhand",
  storage: "Storage",
  hotbar: "Hotbar",
  ender: "Ender Chest",
}
function slotName(key: SlotKey) {
  const [section, index] = key.split(":")
  return `${sectionNames[section] ?? section} ${Number(index) + 1}`
}
function summary(item?: InventoryItemDto) {
  return item ? `${item.displayName} ×${item.count}` : "Empty"
}

function InventoryLayout({ items }: { items: Map<SlotKey, InventoryItemDto> }) {
  const [mode, setMode] = useState<"grid" | "list">("grid")
  const [key, setKey] = useState<SlotKey>()
  const shown = key ? items.get(key) : undefined
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SegmentedControl
        aria-label="Inventory layout"
        value={mode}
        onValueChange={(values) => {
          if (values[0]) setMode(values[0])
        }}
        options={[
          { value: "grid", label: "Grid" },
          { value: "list", label: "List" },
        ]}
      />
      {mode === "grid" ? (
        <SelectSlot.Provider value={setKey}>
          <div className="mx-auto grid w-full max-w-[45rem] items-start justify-items-center gap-4 min-[760px]:grid-cols-2">
            <PlayerInventory items={items} />
            <EnderChest items={items} />
          </div>
        </SelectSlot.Provider>
      ) : items.size ? (
        <ul className="divide-y divide-kumo-hairline text-sm">
          {Array.from(items).map(([key, item]) => (
            <li key={key}>
              <button className="w-full py-3 text-left wrap-anywhere hover:underline" onClick={() => setKey(key)}>
                {slotName(key)} · {summary(item)}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-kumo-subtle">No items in this save.</p>
      )}
      <Modal
        open={!!shown}
        onOpenChange={(open) => {
          if (!open) setKey(undefined)
        }}
        title={summary(shown)}
        description={key ? slotName(key) : undefined}
        footer={<ModalClose>Close</ModalClose>}
      >
        {shown && (
          <div className="grid gap-2 text-sm wrap-anywhere">
            <code>{shown.id}</code>
            {shown.metadata.map((value, index) => (
              <p key={index}>{value}</p>
            ))}
          </div>
        )}
      </Modal>
    </div>
  )
}

function PlayerInventory({ items }: { items: Map<SlotKey, InventoryItemDto> }) {
  return (
    <section className="w-full max-w-[352px]" aria-label="Player inventory">
      <h3 className="mb-1.5 text-sm font-medium text-kumo-subtle">Player inventory</h3>
      <div
        className="relative aspect-[352/332] w-full overflow-hidden [image-rendering:pixelated]"
        style={{
          backgroundImage: `url(${INVENTORY_TEXTURE})`,
          backgroundPosition: "0 0",
          backgroundRepeat: "no-repeat",
          backgroundSize: "145.45455% auto",
        }}
      >
        {Array.from({ length: 4 }, (_, index) => (
          <InventorySlot
            key={`armor-${index}`}
            index={index}
            label="Armor"
            item={items.get(keyOf("armor", index))}
            placeholder={EQUIPMENT_TEXTURES[index]}
            style={slotPosition(7, 7 + index * 18)}
          />
        ))}
        <InventorySlot
          index={0}
          label="Offhand"
          item={items.get(keyOf("offhand", 0))}
          placeholder={OFFHAND_TEXTURE}
          style={slotPosition(76, 61)}
        />
        {Array.from({ length: 27 }, (_, index) => (
          <InventorySlot
            key={`storage-${index}`}
            index={index}
            label="Storage"
            item={items.get(keyOf("storage", index))}
            style={slotPosition(7 + (index % 9) * 18, 83 + Math.floor(index / 9) * 18)}
          />
        ))}
        {Array.from({ length: 9 }, (_, index) => (
          <InventorySlot
            key={`hotbar-${index}`}
            index={index}
            label="Hotbar"
            item={items.get(keyOf("hotbar", index))}
            style={slotPosition(7 + index * 18, 141)}
          />
        ))}
      </div>
    </section>
  )
}

function EnderChest({ items }: { items: Map<SlotKey, InventoryItemDto> }) {
  return (
    <section
      className="w-full max-w-[352px] border-2 border-t-white border-r-[#555] border-b-[#555] border-l-white bg-[#c6c6c6] p-3 shadow-[inset_0_0_0_2px_#8b8b8b] [image-rendering:pixelated]"
      aria-label="Ender Chest"
    >
      <h3 className="mb-2 font-mono text-sm font-semibold text-[#3f3f3f] [text-shadow:1px_1px_0_#fff]">Ender Chest</h3>
      <div className="grid grid-cols-9">
        {Array.from({ length: 27 }, (_, index) => (
          <InventorySlot
            key={index}
            index={index}
            label="Ender Chest"
            item={items.get(keyOf("ender", index))}
            textured
          />
        ))}
      </div>
    </section>
  )
}

function InventorySlot({
  index,
  label,
  item,
  placeholder,
  textured = false,
  style,
}: {
  index: number
  label: string
  item?: InventoryItemDto
  placeholder?: string
  textured?: boolean
  style?: CSSProperties
}) {
  const details = item
    ? `${item.displayName} ×${item.count}${item.metadata.length ? `\n${item.metadata.join("\n")}` : ""}`
    : `Empty ${label} slot ${index + 1}`
  const choose = useContext(SelectSlot)
  const section = label === "Ender Chest" ? "ender" : label.toLowerCase()
  const css = {
    ...style,
    ...(textured ? { backgroundImage: `url(${SLOT_TEXTURE})`, backgroundSize: "100% 100%" } : {}),
  }
  const classes = `${style ? "absolute w-[10.22727%]" : "relative w-full"} aspect-square overflow-hidden bg-transparent`
  if (!item)
    return (
      <div aria-hidden="true" className={classes} style={css}>
        {placeholder && (
          <img
            src={placeholder}
            alt=""
            draggable={false}
            className="pointer-events-none absolute inset-[5.55%] w-[88.89%] opacity-35 [image-rendering:pixelated]"
          />
        )}
      </div>
    )
  return (
    <button
      type="button"
      title={details}
      onClick={() => choose(keyOf(section, index))}
      aria-label={`${label} ${index + 1}, ${details.replaceAll("\n", ", ")}`}
      className={`${classes} cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-black`}
      style={css}
    >
      <ItemIcon key={item.id} item={item} />
    </button>
  )
}

function ItemIcon({ item }: { item: InventoryItemDto }) {
  const texture = itemTextures[item.id.toLowerCase()]?.texture
  const [textureFailed, setTextureFailed] = useState(false)
  const fallback =
    item.id
      .replace(/^minecraft:/, "")
      .split("_")
      .map((part) => part[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() || "?"
  return (
    <>
      {!texture || textureFailed ? (
        <span className="pointer-events-none absolute inset-1 z-0 grid place-items-center bg-[#6d6d6d] font-mono text-[9px] font-bold text-[#e0e0e0] shadow-inner">
          {fallback}
        </span>
      ) : null}
      {texture && !textureFailed ? (
        <img
          src={`/minecraft-textures/${texture}`}
          alt=""
          draggable={false}
          onError={() => setTextureFailed(true)}
          className="pointer-events-none absolute inset-[5.55%] z-10 w-[88.89%] object-contain [image-rendering:pixelated]"
        />
      ) : null}
      {item.count > 1 ? (
        <span className="pointer-events-none absolute right-0.5 bottom-0 z-30 font-mono text-[13px] leading-none font-bold text-white [text-shadow:-1px_-1px_0_#3f3f3f,1px_-1px_0_#3f3f3f,-1px_1px_0_#3f3f3f,1px_1px_0_#3f3f3f]">
          {item.count}
        </span>
      ) : null}
    </>
  )
}

function RecoveryPanel({
  backups,
  online,
  backupPending,
  restorePending,
  onBackup,
  onPreview,
  onRestore,
}: {
  backups: { id: string; createdAt: string; sourceRevision: string }[]
  online: boolean
  backupPending: boolean
  restorePending: boolean
  onBackup: () => void
  onPreview: (backupId: string) => void
  onRestore: (backupId: string) => void
}) {
  return (
    <section
      className="overflow-hidden rounded-lg bg-kumo-elevated ring ring-kumo-hairline"
      aria-labelledby="inventory-backups-heading"
    >
      <div className="flex items-start justify-between gap-3 px-4 py-3">
        <div>
          <h3 id="inventory-backups-heading" className="text-base font-semibold text-kumo-default">
            Inventory backups
          </h3>
          <p className="text-sm text-kumo-subtle">
            {backups.length} of 20 retained. The oldest copy expires when a new copy exceeds this limit.
          </p>
        </div>
        <Button size="sm" icon={ArchiveIcon} disabled={restorePending} loading={backupPending} onClick={onBackup}>
          {backupPending ? "Backing up…" : "Back up now"}
        </Button>
      </div>
      <div className="max-h-64 overflow-y-auto bg-kumo-base ring ring-kumo-fill">
        {backups.length ? (
          <ul className="divide-y divide-kumo-hairline">
            {backups.map((backup) => (
              <li key={backup.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-kumo-default">{formatDate(backup.createdAt)}</p>
                  <p className="font-mono text-xs text-kumo-subtle">{backup.sourceRevision.slice(0, 12)}</p>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" icon={EyeIcon} onClick={() => onPreview(backup.id)}>
                    Preview
                  </Button>
                  <HintButton
                    size="sm"
                    variant="ghost"
                    icon={HistoryIcon}
                    disabled={online || restorePending || backupPending}
                    hint={online ? "The player must be offline to restore." : undefined}
                    onClick={() => onRestore(backup.id)}
                  >
                    Restore
                  </HintButton>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-6 text-center text-sm text-kumo-subtle">No inventory backups yet.</p>
        )}
      </div>
    </section>
  )
}

function slotPosition(x: number, y: number): CSSProperties {
  return { left: `${(x / 176) * 100}%`, top: `${(y / 166) * 100}%` }
}
