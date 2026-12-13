import { useMemo } from "react"
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { normalizeExcludedPaths } from "@/lib/backup-exclusions"
import { toast } from "@/lib/toast"

export function useBackupSettings(serverId: string, enabled = true) {
  const query = useQuery({
    queryKey: ["backup-settings", serverId],
    queryFn: () => api.backupSettings(serverId),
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
    mutationFn: ({ paths }: { paths: string[]; message: string }) => api.saveBackupSettings(serverId, paths),
    onSuccess: async (result, { message }) => {
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      queryClient.setQueryData(key, result)
      toast.success(message)
      options?.onSaved?.()
    },
    onError: options?.onError,
  })
  return { mutation, saving }
}
