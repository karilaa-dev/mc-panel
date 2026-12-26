import { useMemo } from "react"
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type {BackupSettingsDto} from "@/lib/contracts"
import { api } from "@/lib/api"
import { normalizeExcludedPaths } from "@/lib/backup-exclusions"
import { toast } from "@/lib/toast"

export function useBackupSettings(serverId: string, enabled = true) {
  const query = useQuery({
    queryKey: ["backup-settings", serverId],
    queryFn: ({signal}) => api.backupSettings(serverId, signal),
    enabled,
  })
  const excludedPaths = useMemo(
    () => normalizeExcludedPaths(query.data?.excludedPaths ?? []),
    [query.data?.excludedPaths],
  )
  return { query, excludedPaths }
}

export function useSaveBackupSettings(serverId: string, options?: { onSaved?: () => void; onError?: (error: Error) => void }) {
  const queryClient = useQueryClient()
  const key = ["backup-settings", serverId]
  const saving = useIsMutating({ mutationKey: key, exact: true }) > 0
  const mutation = useMutation({
    mutationKey: key,
    mutationFn: ({paths,revision}: {paths:string[];message:string;revision?:string}) => {
      const expected = revision??queryClient.getQueryData<BackupSettingsDto>(key)?.revision
      return expected ? api.saveBackupSettings(serverId,paths,expected) : api.saveBackupSettings(serverId,paths)
    },
    onSuccess: async (result, { message }) => {
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      queryClient.setQueryData(key, result)
      toast.success(message)
      options?.onSaved?.()
    },
    onError: (error)=>{
      if((error as {code?:string}).code==="BACKUP_EXCLUSIONS_CHANGED")
        void queryClient.invalidateQueries({queryKey:key,exact:true})
      options?.onError?.(error)
    },
  })
  return { mutation, saving }
}
