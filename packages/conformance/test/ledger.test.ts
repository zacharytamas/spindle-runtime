import { Result } from "effect"
import { describe, expect, it } from "vitest"
import {
  checkDivergences,
  checkLedger,
  citedTestsInText,
  decodeLedger,
  duplicateKeys,
  MAX_REQUIREMENTS_PER_TEST,
  requirementIdsInText,
  testStatuses,
} from "#conformance/ledger.ts"
import type { Ledger } from "#conformance/ledger.ts"

const TEST = "packages/runtime/test/store/contract.test.ts > ThreadStore > appends a message"
const planned = { status: "planned", milestone: "M1", tests: [], reason: "" } as const
const covered = { status: "covered", milestone: "M1", tests: [TEST], reason: "" } as const
const passing = new Map([[TEST, ["passed"]]])

describe("checkLedger", () => {
  it("accepts one entry per requirement whose covered tests passed", () => {
    const ledger: Ledger = { "threads:aaaa": planned, "threads:bbbb": covered }
    expect(checkLedger(["threads:aaaa", "threads:bbbb"], ledger, passing)).toStrictEqual([])
  })

  it("fails when a requirement id has no ledger entry", () => {
    expect(checkLedger(["threads:aaaa", "threads:bbbb"], { "threads:aaaa": planned }, passing)).toStrictEqual([
      "threads:bbbb has no ledger entry",
    ])
  })

  it("fails when a covered entry names no test", () => {
    const ledger: Ledger = { "threads:aaaa": { ...covered, tests: [] } }
    expect(checkLedger(["threads:aaaa"], ledger, passing)).toStrictEqual(["threads:aaaa is covered but names no test"])
  })

  it("fails when a named test does not exist", () => {
    const ledger: Ledger = { "threads:aaaa": { ...covered, tests: [`${TEST} twice`] } }
    expect(checkLedger(["threads:aaaa"], ledger, passing)).toStrictEqual([
      `threads:aaaa names a test that does not exist: ${TEST} twice`,
    ])
  })

  it("fails when a ledger id is absent from requirements.json", () => {
    const ledger: Ledger = { "threads:aaaa": planned, "threads:cccc": planned }
    expect(checkLedger(["threads:aaaa"], ledger, passing)).toStrictEqual([
      "threads:cccc is stale because requirements.json does not contain it",
    ])
  })

  it("fails when a named test did not pass", () => {
    expect(checkLedger(["threads:aaaa"], { "threads:aaaa": covered }, new Map([[TEST, ["skipped"]]]))).toStrictEqual([
      `threads:aaaa names a test that did not pass (skipped): ${TEST}`,
    ])
  })

  it("fails when two tests share the name that an entry cites", () => {
    expect(
      checkLedger(["threads:aaaa"], { "threads:aaaa": covered }, new Map([[TEST, ["skipped", "passed"]]])),
    ).toStrictEqual([`threads:aaaa names a test that 2 tests share: ${TEST}`])
  })

  it("fails when more requirement ids than the cap name one test", () => {
    const ids = Array.from({ length: MAX_REQUIREMENTS_PER_TEST + 1 }, (_, index) => `threads:${index}`)
    const ledger: Ledger = Object.fromEntries(ids.map((id) => [id, covered]))
    expect(checkLedger(ids, ledger, passing)).toStrictEqual([
      `${TEST} is named by ${MAX_REQUIREMENTS_PER_TEST + 1} requirement ids, more than ${MAX_REQUIREMENTS_PER_TEST}`,
    ])
  })

  it("fails when a covered entry cites a test of the ledger tool", () => {
    const tool = "packages/conformance/test/ledger.test.ts > checkLedger > accepts one entry"
    const ledger: Ledger = { "threads:aaaa": { ...covered, tests: [tool] } }
    expect(checkLedger(["threads:aaaa"], ledger, new Map([[tool, ["passed"]]]))).toStrictEqual([
      `threads:aaaa is covered by a test of the ledger tool, not of the runtime: ${tool}`,
    ])
  })

  it("fails when the cited ledger-tool test sits in a directory spelled with another case", () => {
    const tool = "packages/Conformance/test/ledger.test.ts > checkLedger > accepts one entry"
    const ledger: Ledger = { "threads:aaaa": { ...covered, tests: [tool] } }
    expect(checkLedger(["threads:aaaa"], ledger, new Map([[tool, ["passed"]]]))).toStrictEqual([
      `threads:aaaa is covered by a test of the ledger tool, not of the runtime: ${tool}`,
    ])
  })

  it("accepts a partial entry that names a passing test and says what remains", () => {
    const ledger: Ledger = {
      "threads:aaaa": { ...covered, status: "partial", reason: "The session cap waits for M2." },
    }
    expect(checkLedger(["threads:aaaa"], ledger, passing)).toStrictEqual([])
  })

  it("fails when a partial entry names no test", () => {
    const ledger: Ledger = {
      "threads:aaaa": { ...planned, status: "partial", reason: "The session cap waits for M2." },
    }
    expect(checkLedger(["threads:aaaa"], ledger, passing)).toStrictEqual(["threads:aaaa is partial but names no test"])
  })

  it("fails when a partial, deferred, or not-testable entry gives no reason", () => {
    const ledger: Ledger = {
      "threads:aaaa": { ...covered, status: "partial" },
      "threads:bbbb": { ...planned, status: "deferred" },
      "threads:cccc": { ...planned, status: "not-testable", reason: " " },
    }
    expect(checkLedger(["threads:aaaa", "threads:bbbb", "threads:cccc"], ledger, passing)).toStrictEqual([
      "threads:aaaa is partial but gives no reason",
      "threads:bbbb is deferred but gives no reason",
      "threads:cccc is not-testable but gives no reason",
    ])
  })

  it("fails when the Vitest report holds a failed test that no entry cites", () => {
    const failing = "packages/runtime/test/other.test.ts > other > breaks"
    const tests = new Map([...passing, [failing, ["failed"]]])
    expect(checkLedger(["threads:aaaa"], { "threads:aaaa": covered }, tests)).toStrictEqual([
      `${failing} failed in the Vitest report`,
    ])
  })
})

describe("duplicateKeys", () => {
  it("finds a ledger id that appears twice, which JSON.parse would drop", () => {
    const json = `{\n\t"threads:aaaa": { "reason": "{\\"x\\": 1}" },\n\t"threads:bbbb": {},\n\t"threads:aaaa": {}\n}\n`
    expect(duplicateKeys(json)).toStrictEqual(["threads:aaaa"])
  })

  it("finds a field that appears twice inside one entry", () => {
    const json = `{ "threads:aaaa": { "status": "planned", "tests": [], "status": "covered" } }`
    expect(duplicateKeys(json)).toStrictEqual(["threads:aaaa.status"])
  })
})

describe("decodeLedger", () => {
  it("fails on a field that the entry format does not have", () => {
    expect(decodeLedger({ "threads:aaaa": { ...planned, extra: 1 } })).toStrictEqual(
      Result.fail(`ledger.json: Expected no excess property at ["threads:aaaa"]["extra"]`),
    )
  })

  it("names the entry and the field of a schema error on one line", () => {
    expect(decodeLedger({ "threads:aaaa": { ...planned, status: "done" } })).toStrictEqual(
      Result.fail(
        `ledger.json: Expected "covered" | "partial" | "planned" | "deferred" | "not-testable" at ["threads:aaaa"]["status"]`,
      ),
    )
  })

  it("fails on a milestone that the plan does not have", () => {
    const result = decodeLedger({ "threads:aaaa": { ...planned, milestone: "" } })
    expect(Result.isFailure(result) && result.failure).toContain(`at ["threads:aaaa"]["milestone"]`)
  })
})

describe("testStatuses", () => {
  it("names a test by its file relative to the root, its describe blocks, and its title", () => {
    const report = {
      testResults: [
        {
          name: "/repo/packages/runtime/test/store/contract.test.ts",
          status: "passed",
          assertionResults: [{ ancestorTitles: ["ThreadStore"], title: "appends a message", status: "passed" }],
        },
      ],
    }
    expect(testStatuses(report, "/repo")).toStrictEqual(passing)
  })

  it("names a test with forward slashes when the paths use backslashes", () => {
    const report = {
      testResults: [
        {
          name: "C:\\repo\\packages\\runtime\\test\\store\\contract.test.ts",
          status: "passed",
          assertionResults: [{ ancestorTitles: ["ThreadStore"], title: "appends a message", status: "passed" }],
        },
      ],
    }
    expect(testStatuses(report, "C:\\repo")).toStrictEqual(passing)
  })
})

describe("checkDivergences", () => {
  const alive =
    "packages/runtime/test/store/messages.test.ts > ThreadStore > messages > appendMessages returns the stored records and getMessage reads each one back"
  const dead =
    "packages/runtime/test/store/contract.test.ts > ThreadStore > messages > appendMessages returns the stored records and getMessage reads each one back"

  it("collects unique requirement ids across every requirements.json namespace", () => {
    expect(
      requirementIdsInText(
        "See `specification:hooks:de7e582d` and specification:hooks:de7e582d again, plus `infrastructure:runtime:aa3bc01f`, `distribution:packaging:e20305eb`, and `getting-started:quickstart:abcd1234`.",
      ),
    ).toStrictEqual([
      "specification:hooks:de7e582d",
      "infrastructure:runtime:aa3bc01f",
      "distribution:packaging:e20305eb",
      "getting-started:quickstart:abcd1234",
    ])
  })

  it("collects unique cited Vitest names", () => {
    expect(citedTestsInText(`See \`${alive}\` and \`${alive}\` again.`)).toStrictEqual([alive])
  })

  it("accepts every cited id that requirements.json knows", () => {
    expect(
      checkDivergences("`specification:hooks:de7e582d` and `distribution:packaging:e20305eb`", [
        "specification:hooks:de7e582d",
        "specification:tools:a403d2a5",
        "distribution:packaging:e20305eb",
      ]),
    ).toStrictEqual([])
  })

  it("fails when DIVERGENCES.md cites an id absent from requirements.json", () => {
    expect(
      checkDivergences("`specification:hooks:deadbeef` and `distribution:packaging:deadbeef`", [
        "specification:hooks:de7e582d",
        "distribution:packaging:e20305eb",
      ]),
    ).toStrictEqual([
      "specification:hooks:deadbeef is cited in DIVERGENCES.md but requirements.json does not contain it",
      "distribution:packaging:deadbeef is cited in DIVERGENCES.md but requirements.json does not contain it",
    ])
  })

  it("fails when DIVERGENCES.md cites a deleted test file path", () => {
    expect(
      checkDivergences(`\`${dead}\``, [], new Map([[alive, ["passed"]]]), (file) => file === alive.split(" > ")[0]),
    ).toStrictEqual([
      "packages/runtime/test/store/contract.test.ts is cited in DIVERGENCES.md but does not exist",
      `${dead} is cited in DIVERGENCES.md but does not exist in the Vitest report`,
    ])
  })

  it("fails when DIVERGENCES.md cites a Vitest name absent from the report", () => {
    expect(checkDivergences(`\`${dead}\``, [], new Map([[alive, ["passed"]]]), () => true)).toStrictEqual([
      `${dead} is cited in DIVERGENCES.md but does not exist in the Vitest report`,
    ])
  })

  it("accepts a suite citation when every child assertion under it passed", () => {
    const suite = "packages/runtime/test/server/routes.test.ts > thread routing"
    const child = `${suite} > routes root index`
    expect(checkDivergences(`\`${suite}\``, [], new Map([[child, ["passed"]]]), () => true)).toStrictEqual([])
  })

  it("fails a suite citation when a child assertion did not pass", () => {
    const suite = "packages/runtime/test/server/routes.test.ts > thread routing"
    const child = `${suite} > routes root index`
    expect(checkDivergences(`\`${suite}\``, [], new Map([[child, ["failed"]]]), () => true)).toStrictEqual([
      `${suite} is cited in DIVERGENCES.md but did not pass (failed)`,
    ])
  })
})
