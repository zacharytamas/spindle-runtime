import { expect, test, vi } from "vitest"
import { waitForAdmission } from "#conformance/scenarios/harness.ts"

test("rejects when admission never happens within the polling limit", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }).setTimerTickMode("nextTimerAsync")
  onTestFinished(() => {
    vi.useRealTimers()
  })
  await expect(waitForAdmission(async () => false)).rejects.toThrow(/admission/iu)
})
