import { formatCount } from "@/lib/format"
import { Button, Input, Select } from "@cloudflare/kumo"
import { inventoryDefaults, type InventoryFilters, type inventoryPage } from "@/lib/extension-inventory"

export function ExtensionToolbar({
  filters,
  change,
  page,
  platform,
  selected,
  available,
  select,
  clear,
  submit,
  disabled,
}: {
  filters: InventoryFilters
  change: (value: Partial<InventoryFilters>) => void
  page: ReturnType<typeof inventoryPage>
  platform: string
  selected: number
  available: number
  select: () => void
  clear: () => void
  submit: () => void
  disabled: boolean
}) {
  const field = (key: "sort" | "status" | "parser", label: string, values: string[]) => (
    <Select
      label={label}
      className="w-full min-w-0"
      items={values.map((value) => ({ value, label: value }))}
      value={filters[key]}
      onValueChange={(value) => {
        if (value) change({ [key]: value })
      }}
    />
  )
  return (
    <div className="grid min-w-0 gap-3 px-4 pt-4 text-sm">
      <div className="flex flex-wrap justify-between gap-2 text-kumo-subtle">
        <span>
          {page.matched} matched · {page.checked} checked · {page.unchecked} unchecked · {page.unsupported} unlisted
        </span>
        <span>{platform} · updates follow each file’s release channel</span>
      </div>
      <div className="grid min-w-0 grid-cols-1 items-end gap-2 @min-[18rem]/section:grid-cols-2 @3xl/section:grid-cols-[2fr_1fr_1fr_1fr]">
        <Input
          type="search"
          label="Search installed files"
          placeholder="Project or file name"
          value={filters.search}
          onChange={(event) => change({ search: event.target.value })}
        />
        {field("status", "Modrinth", ["Any", "Available", "Matched", "Unchecked", "Unlisted", "Up to date"])}
        {field("parser", "Metadata", ["All", "Parsed", "Partial", "Invalid", "Unrecognized"])}
        {field("sort", "Sort by", ["Folder order", "Name", "Version", "Largest", "Updates first"])}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-kumo-subtle" role="status">
          {formatCount(page.filtered.length, "matching file")}
        </span>
        {!Object.entries(inventoryDefaults).every(
          ([key, value]) => filters[key as keyof InventoryFilters] === value
        ) && (
          <Button size="sm" variant="ghost" onClick={() => change(inventoryDefaults)}>
            Reset filters
          </Button>
        )}
        {selected > 0 && (
          <Button variant="ghost" size="sm" onClick={clear}>
            Clear selection
          </Button>
        )}
        {available > 0 && (
          <Button size="sm" variant="secondary" disabled={disabled} onClick={select}>
            Select {available} matching {available === 1 ? "update" : "updates"}
          </Button>
        )}
        {selected > 0 && (
          <Button size="sm" variant="primary" disabled={disabled} onClick={submit}>
            Update selected ({selected})
          </Button>
        )}
      </div>
    </div>
  )
}
