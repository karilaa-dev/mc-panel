import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { toast } from "@/lib/toast"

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
