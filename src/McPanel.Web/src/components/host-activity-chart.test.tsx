import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import { HostActivityChart } from "./host-activity-chart"

const samples = [10, null, 35, 8, 50].map((cpu, i) => ({
  time: new Date(1760000000000 + i * 5000).toISOString(),
  cpu,
  memory: 10 + i,
}))
describe("Host activity chart", () => {
  it("shows unknown values and traverses the exact timestamps without inventing samples", async () => {
    const user = userEvent.setup()
    const { container } = render(<HostActivityChart samples={samples} />)
    const slider = screen.getByRole("slider", { name: "Host reading" })
    expect(slider).toHaveAttribute("aria-valuenow", "5")
    slider.focus()
    await user.keyboard("{Home}{ArrowRight}")
    expect(slider.getAttribute("aria-valuetext")).toContain("CPU Unavailable, memory 11.0%")
    expect(container.querySelector("[role=slider] path")?.getAttribute("d")?.match(/M/g)).toHaveLength(2)
    await user.keyboard("{End}")
    expect(slider.getAttribute("aria-valuetext")).toContain("CPU 50.0%")
    await user.click(screen.getByRole("button", { name: "CPU series" }))
    expect(screen.getByRole("button", { name: "CPU series" })).toHaveAttribute("aria-pressed", "false")
    expect(container.querySelectorAll("[role=slider] path")).toHaveLength(1)
  })
  it("holds a reading while fresh samples arrive and follows the latest after End", async () => {
    const user = userEvent.setup()
    const { rerender } = render(<HostActivityChart samples={samples.slice(0, 3)} />)
    const slider = screen.getByRole("slider")
    slider.focus()
    await user.keyboard("{Home}")
    rerender(<HostActivityChart samples={samples.slice(1, 4)} />)
    expect(slider.getAttribute("aria-valuetext")).toContain("CPU Unavailable")
    await user.keyboard("{End}")
    rerender(<HostActivityChart samples={samples} />)
    expect(slider.getAttribute("aria-valuetext")).toContain("CPU 50.0%")
  })
  it("provides an empty state without a meaningless slider", () => {
    render(<HostActivityChart samples={[]} />)
    expect(screen.getByText(/Waiting for the first host reading/)).toBeVisible()
    expect(screen.queryByRole("slider")).toBeNull()
  })
})
