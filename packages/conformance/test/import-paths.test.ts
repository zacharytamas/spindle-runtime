import { expect, test } from "vitest"
import trap from "#conformance/fixtures/invalid/throwing-getter/agents/tools/trap.ts"

test("loads a fixture by its #conformance path from inside the conformance package", () => {
  expect(trap).toBeTypeOf("object")
})
