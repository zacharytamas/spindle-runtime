#!/usr/bin/env node

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import type { ProviderRequest } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, platformName, SqliteLive } from "#platform"
import { newSecrets } from "#runtime/execution/env.ts"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { appendMessages } from "#runtime/scripts/store-fixtures.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { layer } from "#runtime/store/sqlite.ts"

const USAGE = `Usage: step-probe <command>

  run            time one scripted run of the bench agent, 200 steps of one model call and one tool call each,
                 on a new file database, and print the result as one JSON line
  interleaved    --rounds <n>, run the probe on Node and on Bun in alternating order and print medians
  quiet-race     --rounds <n>, admit a wake entry to an idle child of a lead on a file database each round, wait for
                 the lead's subtree to be quiet, and count the rounds where the wait returned while the entry was
                 pending or the child ran, which must be 0. Also prints the median time of one subtree read on a
                 3-level tree of 100 descendants.

Both commands take --fixture <name> and --agent <name>. The defaults are step-loop and bench. The hooks fixture
has bench_hooks, which adds a no-op hook at each of the thirteen hook positions. --seed <n> stores n earlier
messages in the thread before the run, and --steps <n> stops the run after n steps instead of 200. --image stores a
small PNG before the timer starts and attaches it to the timed message. The files fixture has vision_bench for it,
and the run is ok only when the first request holds every earlier message and the new one with the PNG's bytes.
--children <n> stores n children of the thread in the registry before the timer starts.

Each child runs with --conditions=spindle-source, so the probe times the source and needs no build.`

const [command = "help", ...args] = process.argv.slice(2)
const option = (name: string, fallback: string) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : (args[index + 1] ?? fallback)
}
const fixture = option("--fixture", "step-loop")
const agent = option("--agent", "bench")
const seed = Number(option("--seed", "0"))
const cap = Number(option("--steps", "200"))
const image = args.includes("--image")
const children = Number(option("--children", "0"))
const project = path.join(import.meta.dirname, "../../conformance/fixtures", fixture)

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

// One red pixel, 70 bytes. A small image keeps a constant cost from hiding growth in the ratio of the seed medians.
const png = {
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
}

const probeImage = (threadId: string) =>
  Effect.gen(function* () {
    if (!image) return undefined
    const files = yield* FileStore
    const path = parseFilePath("/probe/image.png")
    yield* files.writeFile(threadId, path, Buffer.from(png.data, "base64"), png.mimeType, undefined, external)
    return [yield* files.attachmentRef(threadId, path, external)]
  })

// Children at rest under a parent, written with SQL in one transaction, each initialized so it holds no start
// obligation.
const seedChildren = (parentId: string, count: number, agentId: string) =>
  SqlClient.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const ids: Array<string> = []
        for (let index = 0; index < count; index++) {
          const id = crypto.randomUUID()
          yield* sql`INSERT INTO threads ${sql.insert({ id, agent_id: agentId, parent_id: parentId, arguments: "{}", creation_arguments: "{}", created_at: index, initialized_at: index })}`
          yield* sql`INSERT INTO subagents ${sql.insert({ reference: id, side: "a", relationship: "child", agent: agentId, description: "Seeded child", blocking: 0, thread_name: `child ${index}`, parent_communication: "implicit" })}`
          ids.push(id)
        }
        return ids
      }),
    ),
  )

// Only the first request is kept, so a long run holds no growing list.
const firstRequest = () => {
  let first: ProviderRequest | undefined
  const observe = (event: ExecutionEvent) =>
    Effect.sync(() => {
      if (event.type === "request" && first === undefined) first = event.request
    })
  const carriesImage = () =>
    first?.messages.length === seed + 2 &&
    first.messages.some(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image" && part.data === png.data),
    )
  return { observe, carriesImage }
}

const run = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-step-probe-"))
  const filename = path.join(dir, "probe.db")
  const request = firstRequest()
  try {
    const text = fs.readFileSync(path.join(project, "scripts/bench.json"), "utf8")
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = scriptedProvider(yield* decodeScript(text))
        const store = yield* MessageStore
        const thread = yield* createThread(agent)
        const earlier = Array.from({ length: seed }, (_, index) => ({
          role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
          content: `Earlier message ${index}. ${"A sentence of ordinary length that pads the message. ".repeat(3)}`,
        }))
        yield* Effect.andThen(appendMessages(thread.id, earlier), seedChildren(thread.id, children, agent))
        const attachments = yield* probeImage(thread.id)
        const options = { provider, stepCap: cap, observe: request.observe, ...(attachments && { attachments }) }
        const started = performance.now()
        const { outcome } = yield* (yield* ThreadSupervisor).send(thread.id, "go", options)
        if (outcome === undefined) return yield* Effect.die("the run had no outcome")
        const elapsed = performance.now() - started
        const { total } = yield* store.getMessages(thread.id, { includeSilent: true, limit: 0 })
        return { outcome, elapsed, rows: total }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(project),
            Layer.provideMerge(supervisorLayer(), Layer.provideMerge(layer, SqliteLive({ filename }))),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
    const ok =
      result.outcome.status === "idle" &&
      result.outcome.reason === (cap < 200 ? "max_total_steps" : "max_side_steps") &&
      result.outcome.steps === cap &&
      result.rows === seed + 1 + 2 * cap &&
      (!image || request.carriesImage())
    console.log(
      JSON.stringify({
        runtime: platformName,
        agent,
        seed,
        children,
        image,
        ok,
        reason: result.outcome.reason,
        steps: result.outcome.steps,
        rows: result.rows,
        totalMs: Number(result.elapsed.toFixed(2)),
        perStepMs: Number((result.elapsed / result.outcome.steps).toFixed(4)),
      }),
    )
    if (!ok) process.exitCode = 1
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const interleaved = () => {
  const index = args.indexOf("--rounds")
  const rounds = Number(index === -1 ? 10 : args[index + 1])
  const results: Record<"node" | "bun", Array<number>> = { node: [], bun: [] }
  let failures = 0
  for (let round = 1; round <= rounds; round++)
    for (const runtime of round % 2 === 1 ? (["node", "bun"] as const) : (["bun", "node"] as const)) {
      const probe = ["run", "--fixture", fixture, "--agent", agent, "--seed", String(seed), "--steps", String(cap)]
      if (image) probe.push("--image")
      const child = spawnSync(runtime, ["--conditions=spindle-source", import.meta.filename, ...probe], {
        encoding: "utf8",
      })
      const line = child.stdout.trim().split("\n").at(-1) ?? ""
      console.log(`round ${round} ${runtime} ${line}`)
      const parsed = line.startsWith("{") ? JSON.parse(line) : undefined
      if (child.status !== 0 || parsed?.ok !== true) failures += 1
      else results[runtime].push(parsed.perStepMs)
    }
  for (const runtime of ["node", "bun"] as const) {
    const values = results[runtime]
    console.log(
      `${runtime}: median ${median(values).toFixed(3)} ms per step, range ${Math.min(...values).toFixed(3)} to ${Math.max(...values).toFixed(3)} ms, ${values.length} rounds`,
    )
  }
  console.log(`failed rounds: ${failures}`)
  if (failures > 0) process.exitCode = 1
}

const roundMs = (ms: number) => Number(ms.toFixed(4))

// Ownership decision 5: each round commits a wake entry on the idle child, then waits for the lead's subtree.
const quietRounds = (lead: string, child: string, rounds: number) =>
  Effect.gen(function* () {
    const supervisor = yield* ThreadSupervisor
    const runs = yield* RunStore
    let early = 0
    for (let round = 0; round < rounds; round++) {
      const control = supervisor.control(child)
      yield* control.queueMessage({ role: "user", content: `round ${round}` }, newSecrets(), external, true)
      yield* supervisor.awaitQuiet(lead)
      const busy = yield* runs.subtreeBusy(lead)
      if (busy.running > 0 || busy.waiting > 0) early += 1
    }
    const tree = (yield* seedChildren(lead, 10, "assistant")).map((id) => seedChildren(id, 9, "assistant"))
    yield* Effect.all(tree, { concurrency: 1, discard: true })
    const reads: Array<number> = []
    for (let index = 0; index < 50; index++) {
      const started = performance.now()
      yield* runs.subtreeBusy(lead)
      reads.push(performance.now() - started)
    }
    return { early, subtreeReadMedianMs: roundMs(median(reads)) }
  })

const quietRace = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-quiet-race-"))
  const rounds = Number(option("--rounds", "20"))
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const lead = yield* createThread("assistant")
        const [child] = yield* seedChildren(lead.id, 1, "assistant")
        if (child === undefined) return yield* Effect.die("no child was seeded")
        return yield* quietRounds(lead.id, child, rounds)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(project),
            Layer.provideMerge(
              supervisorLayer({ provider: scriptedProvider({ responses: [{ text: "ok" }], repeat: true }) }),
              Layer.provideMerge(layer, SqliteLive({ filename: path.join(dir, "race.db") })),
            ),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
    console.log(JSON.stringify({ runtime: platformName, rounds, ...result, ok: result.early === 0 }))
    if (result.early !== 0) process.exitCode = 1
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (command === "run") await run()
else if (command === "interleaved") interleaved()
else if (command === "quiet-race") await quietRace()
else console.log(USAGE)
