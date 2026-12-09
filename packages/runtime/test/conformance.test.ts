/* oxlint-disable vitest/expect-expect -- Each conformance scenario runs its assertions inside scenario.run(spindleDriver). */
import { describe, it, vi } from "vitest"
import { directExecutionScenarios } from "#conformance/scenarios/direct-execution.ts"
import { handlerScenarios } from "#conformance/scenarios/handlers.ts"
import { hookScenarios } from "#conformance/scenarios/hooks.ts"
import { integrityScenarios } from "#conformance/scenarios/integrity.ts"
import { messageScenarios } from "#conformance/scenarios/messages.ts"
import { ownershipScenarios } from "#conformance/scenarios/ownership.ts"
import { queueScenarios } from "#conformance/scenarios/queue.ts"
import { runStatusScenarios } from "#conformance/scenarios/run-status.ts"
import { sideScenarios } from "#conformance/scenarios/sides.ts"
import { stepLoopScenarios } from "#conformance/scenarios/step-loop.ts"
import { S22 } from "#conformance/scenarios/step-loop/provider-responses.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"

describe("step loop", () => {
  it.for(stepLoopScenarios)("$name", (scenario, { onTestFinished }) => {
    if (scenario === S22) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }).setTimerTickMode("nextTimerAsync")
      onTestFinished(() => {
        vi.useRealTimers()
      })
    }
    return scenario.run(spindleDriver)
  })
})

describe("messages", () => {
  it.each(messageScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("hooks", () => {
  it.each(hookScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("queue", () => {
  it.each(queueScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("ownership", () => {
  it.each(ownershipScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("run status", () => {
  it.each(runStatusScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("integrity", () => {
  it.each(integrityScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("sides", () => {
  it.each(sideScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("handlers", () => {
  it.each(handlerScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})

describe("direct execution", () => {
  it.each(directExecutionScenarios)("$name", (scenario) => scenario.run(spindleDriver))
})
