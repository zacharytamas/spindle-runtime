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
  for (const scenario of stepLoopScenarios) {
    it(scenario.name, ({ onTestFinished }) => {
      if (scenario === S22) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }).setTimerTickMode("nextTimerAsync")
        onTestFinished(() => {
          vi.useRealTimers()
        })
      }
      return scenario.run(spindleDriver)
    })
  }
})

describe("messages", () => {
  for (const scenario of messageScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("hooks", () => {
  for (const scenario of hookScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("queue", () => {
  for (const scenario of queueScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("ownership", () => {
  for (const scenario of ownershipScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("run status", () => {
  for (const scenario of runStatusScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("integrity", () => {
  for (const scenario of integrityScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("sides", () => {
  for (const scenario of sideScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("handlers", () => {
  for (const scenario of handlerScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})

describe("direct execution", () => {
  for (const scenario of directExecutionScenarios) {
    it(scenario.name, () => scenario.run(spindleDriver))
  }
})
