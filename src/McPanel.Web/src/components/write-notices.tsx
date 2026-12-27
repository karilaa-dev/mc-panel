import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Button } from "@cloudflare/kumo"
import { Link } from "react-router-dom"
import { writeStatus, type WriteNotice } from "@/lib/write-receipts"

function WriteNoticeRow({ notice, dismiss }: { notice: WriteNotice; dismiss: () => void }) {
  const client = useQueryClient()
  const [confirmed, setConfirmed] = useState(notice.confirmed)
  const [checking, setChecking] = useState(false)
  const [attempted, setAttempted] = useState(false)
  useEffect(() => {
    if (confirmed)
      void client.invalidateQueries({
        type: "active",
        predicate: (q) => !["auth-status", "delete-preview"].includes(String(q.queryKey[0])),
      })
  }, [client, confirmed])
  async function check() {
    setChecking(true)
    const status = await writeStatus(notice.id)
    setConfirmed(!!status)
    setAttempted(true)
    setChecking(false)
  }
  return (
    <section className="m-3 flex flex-wrap items-center gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 text-sm">
      <div className="min-w-0 flex-1 basis-56">
        <p className="font-semibold">
          {notice.label} · {notice.id.slice(0, 8)}
        </p>
        <p role="status">
          {confirmed
            ? "The panel accepted this request. Check the refreshed data before making another change."
            : attempted
              ? "Still unconfirmed. Review Activity before retrying."
              : "Response lost. Check the request without sending it again."}
        </p>
      </div>
      {!confirmed && (
        <Button size="sm" loading={checking} onClick={check}>
          Check request
        </Button>
      )}
      <Link className="text-kumo-link underline" to="/activity?view=audit">
        Review Activity
      </Link>
      <Button size="sm" variant="ghost" onClick={dismiss}>
        Dismiss
      </Button>
    </section>
  )
}

export function WriteNotices() {
  const [items, setItems] = useState<WriteNotice[]>([])
  useEffect(() => {
    function add(event: Event) {
      const notice = (event as CustomEvent<WriteNotice>).detail
      setItems((previous) => [...previous, notice])
    }
    window.addEventListener("mcpanel-write", add)
    return () => window.removeEventListener("mcpanel-write", add)
  }, [])
  return items.map((item) => (
    <WriteNoticeRow
      key={item.id}
      notice={item}
      dismiss={() => setItems((previous) => previous.filter((x) => x.id !== item.id))}
    />
  ))
}
