import { Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

export const server = (filename: string, setup: Setup, defaults: ExecutionOptions = {}) =>
  supervisorLayer(defaults, { scanScope: "database" }).pipe(
    Layer.provideMerge(Layer.merge(registryOf(project(setup)), storeAt(filename))),
  )

// The poll sleeps for 250 ms. Advance past several ticks so a negative observation has a defined end.
export const polls = TestClock.adjust("1 second")

export const pendingWake = (id: string, content: string) =>
  SqlClient.use(
    (sql) => sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
    VALUES (${id},'message',${JSON.stringify({ role: "user", content })},0,1)`,
  )

export const pending = (id: string) =>
  SqlClient.use(
    (sql) => sql`SELECT wake, json_extract(payload,'$.content') AS content FROM queue
    WHERE thread_id=${id} AND disposition='pending' ORDER BY seq`,
  )
