import { useContext } from "react"
import { UNSAFE_DataRouterContext } from "react-router-dom"
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes"

export function DraftGuard({ allowSamePage = false }: { allowSamePage?: boolean }) {
  return useContext(UNSAFE_DataRouterContext) ? <Guard allowSamePage={allowSamePage} /> : null
}

function Guard({ allowSamePage }: { allowSamePage: boolean }) {
  return useUnsavedChanges(true, allowSamePage).dialog
}
