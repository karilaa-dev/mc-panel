import { render } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { ServerAvatar } from "@/components/server-avatar"

vi.mock("@/lib/api", () => ({ api: { serverIconUrl: vi.fn(() => "/server-icon.png") } }))

it("keeps the square shape when an icon is missing", () => {
  const { container } = render(<ServerAvatar server={{ id: "server-1", name: "Test server" }} />)
  expect(container.querySelector('[data-slot="avatar"]')).toHaveAttribute("data-shape", "square")
  expect(container.querySelector('[data-slot="avatar-fallback"]')).toBeInTheDocument()
})
