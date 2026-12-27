import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, expect, it, vi } from "vitest"
import { checkWrite } from "@/lib/write-receipts"
import { renderWithQuery } from "@/test-helpers"
import { WriteNotices } from "./write-notices"

afterEach(() => vi.unstubAllGlobals())

it("looks up the same write without exposing a file path or repeating the write", async () => {
  const user = userEvent.setup()
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: null }))
    .mockResolvedValueOnce(Response.json({ status: 204 }))
  vi.stubGlobal("fetch", fetcher)
  const { client } = renderWithQuery(
    <MemoryRouter>
      <WriteNotices />
    </MemoryRouter>
  )
  const invalidate = vi.spyOn(client, "invalidateQueries")
  await act(async () => {
    await checkWrite("receipt-1", "DELETE", "/servers/a/files?path=private.txt")
  })
  expect(screen.queryByText(/private.txt/)).toBeNull()
  expect(screen.getByRole("status")).toHaveTextContent("Response lost")
  expect(invalidate).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Check request" }))
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("accepted"))
  expect(invalidate).toHaveBeenCalledOnce()
  expect(fetcher.mock.calls.map(([url, init]) => [url, init.method ?? "GET"])).toEqual([
    ["/api/v1/write-receipts/receipt-1", "GET"],
    ["/api/v1/write-receipts/receipt-1", "GET"],
  ])
  await user.click(screen.getByRole("button", { name: "Dismiss" }))
  expect(screen.queryByRole("status")).toBeNull()
})
