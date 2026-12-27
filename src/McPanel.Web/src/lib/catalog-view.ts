export type CatalogState = {
  searchInput: string
  searchText: string
  gameVersion: string
  loader: string
  view: "list" | "gallery"
  offset: number
  scroll: number
}

export function readCatalog(key: string, loader: string, gameVersion: string): CatalogState {
  const initial: CatalogState = {
    searchInput: "",
    searchText: "",
    gameVersion,
    loader,
    view: "list",
    offset: 0,
    scroll: 0,
  }
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null")
    if (
      !stored ||
      ![stored.loader, stored.gameVersion, stored.searchInput, stored.searchText].every(
        (x) => typeof x === "string" && x.length < 512
      ) ||
      !["gallery", "list"].includes(stored.view) ||
      !Number.isSafeInteger(stored.offset) ||
      stored.offset < 0 ||
      !Number.isFinite(stored.scroll)
    )
      return initial
    return stored
  } catch {
    return initial
  }
}
export function saveCatalog(key: string, value: CatalogState) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* Catalog filters are optional. */
  }
}
