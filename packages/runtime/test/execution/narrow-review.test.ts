import { expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { cross } from "#runtime/execution/authority.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"

// GPT-6.2 Astra's review of the narrowed build at 55e9aa9, findings 1 to 14. Each test fails at that commit.

// Runs the effect, and learns the value into the set when the store starts recovery, after the admission began and
// before its queue transaction.
const learnAtRecovery = (secrets: Set<string>, value: string) =>
  Effect.provideService(Statement.CurrentTransformer, (statement: Statement.Statement<unknown>) =>
    Effect.sync(() => {
      if (statement.compile()[0].includes("LEFT JOIN holders h")) secrets.add(value)
      return statement
    }),
  )

it.effect("finding 1 rule C9 a relayed admission applies the source's live set as it is at the queue commit", () => {
  const secret = "late-secret-1101"
  const late = "late-tool-secret-1102"
  return Effect.gen(function* () {
    const threads = yield* ThreadStore
    const root = yield* threads.createThread({ agentId: "assistant" })
    const child = yield* seedChild(root.id)
    const supervisor = yield* ThreadSupervisor
    const secrets = new Set<string>()
    const relayed = supervisor
      .control(child.id)
      .relayed(yield* cross({ threadId: root.id, origin: external, secrets }, child))
    // A stop withdraws the wake claim, so the entry stays in the queue for the test to read.
    yield* supervisor.stopAll
    yield* relayed.queueMessage({ role: "user", content: `holds ${secret}` }).pipe(learnAtRecovery(secrets, secret))
    const tool = { qualifiedName: "send", kind: "tool" } as const
    const refused = yield* Effect.result(
      relayed.queueTool(tool, { note: `holds ${late}` }).pipe(learnAtRecovery(secrets, late)),
    )
    expect(Result.isFailure(refused) && refused.failure._tag).toBe("SecretInArguments")
    const sql = yield* SqlClient
    const payloads = yield* sql<{ payload: string }>`SELECT payload FROM queue WHERE thread_id = ${child.id}`
    expect(payloads.map((row) => JSON.parse(row.payload).content)).toEqual(["holds [redacted]"])
  }).pipe(Effect.provide(treeSetup().layer))
})
