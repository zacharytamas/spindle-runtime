import { expect, it } from "vitest"
import trap from "#conformance/fixtures/invalid/throwing-getter/agents/tools/trap.ts"

it("loads a fixture by its #conformance path from inside the conformance package", () => {
  expect(typeof trap).toBe("object")
})
