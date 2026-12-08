#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import type { ProviderRequest } from "@standardagents/spec"
import { Effect, Fiber, Layer, Predicate } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, platformName, SqliteLive } from "#platform"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"
import type { Definition, Kind } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { definitionIndex } from "#runtime/registry/resolve.ts"
import { appendMessages, settingsStores } from "#runtime/scripts/store-fixtures.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

const USAGE = `Usage: step-probe <command>

  run            time one scripted run of the bench agent, 200 steps of one model call and one tool call each,
                 on a new file database, and print the result as one JSON line
  interleaved    --rounds <n>, run the probe on Node and on Bun in alternating order and print medians
  quiet-race     --rounds <n>, each round on a new lead and idle child on a file database, commit a wake entry
                 that nothing claims, start a wait for the lead's subtree, and claim the child only after two
                 control polls. Count the rounds where the wait returned before the claim or while the entry was
                 pending, which must be 0. Also prints the median time of one subtree read on a 3-level tree of 100
                 descendants.

Both commands take --fixture <name> and --agent <name>. The defaults are step-loop and bench. The hooks fixture
has bench_hooks, which adds a no-op hook at each of the thirteen hook positions. --seed <n> stores n earlier
messages in the thread before the run, and --steps <n> stops the run after n steps instead of 200. --image stores a
small PNG before the timer starts and attaches it to the timed message. The files fixture has vision_bench for it,
and the run is ok only when the first request holds every earlier message and the new one with the PNG's bytes.
--children <n> stores n children of the thread in the registry before the timer starts. --parent-hooks <n> gives the
agent n hidden relationships to one child that requires a no-op hook at each of the fourteen thread hook positions.

run --parent-seed <n> times a child's closing step instead: the subagents fixture's finisher, seeded on side A of a new
lead that holds n messages with implicit communication, calls finish once. The time covers the step, its settlement,
and the delivery it commits to the lead. The run is ok when the lead then holds exactly one message from the child.

blocking [--remote] [--children <n>] [--rounds <n>] times a blocking subagent_create of the subagents fixture's reviewer,
whose child calls finish once, from the stored call to its stored result, on a new file database each round, and prints
the median of 5 rounds by default. --remote leaves the child to a second process (blocking-child) that opened the lead's
tree, so the answer crosses processes through the 250 ms control poll. --children seeds n earlier children of the lead.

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
const parentHooks = Number(option("--parent-hooks", "0"))
const project = path.join(import.meta.dirname, "../../conformance/fixtures", fixture)
const parentSeed = args.includes("--parent-seed") ? Number(option("--parent-seed", "0")) : undefined

const median = (values: readonly number[]) => {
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
  Effect.gen(function* probeImage() {
    if (!image) {
      return undefined
    }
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
      Effect.gen(function* seedChildren() {
        const ids: string[] = []
        for (let index = 0; index < count; index++) {
          const id = crypto.randomUUID()
          yield* sql`INSERT INTO threads ${sql.insert({ id, agent_id: agentId, parent_id: parentId, arguments: "{}", creation_arguments: "{}", created_at: index, initialized_at: index })}`
          yield* sql`INSERT INTO subagents ${sql.insert({ reference: id, side: "a", relationship: "child", agent: agentId, description: "Seeded child", blocking: 0, thread_name: `child ${index}`, parent_communication: "implicit" })}`
          ids.push(id)
        }
        return ids
      })
    )
  )

const THREAD_HOOKS = [
  "after_thread_created",
  "after_subagent_created",
  "after_system_message",
  "filter_messages",
  "prefilter_llm_history",
  "before_create_message",
  "after_create_message",
  "before_update_message",
  "after_update_message",
  "before_store_tool_result",
  "tool_call_started",
  "after_tool_call_success",
  "after_tool_call_failure",
  "tool_call_done",
]

const defined = <K extends Kind>(kind: K, name: string, value: unknown): Definition<K> => ({
  kind,
  name,
  qualifiedName: name,
  package: undefined,
  file: "step-probe",
  path: name,
  value,
})

// M3b-5's perf box: the agent's side A declares count hidden relationships to one child, which requires a no-op hook at
// every position. Each hook returns the value it was given, or nothing for an observer.
const parentHookRegistry = (count: number) =>
  Layer.effect(
    Registry,
    Effect.gen(function* parentHookRegistry() {
      const base = yield* Registry
      if (count === 0) {
        return base
      }
      const hooks = THREAD_HOOKS.map((hook) =>
        defined("hook", `probe_${hook}`, {
          id: `probe_${hook}`,
          hook,
          execute: (_state: unknown, ...args: readonly unknown[]) => args.at(-2),
        })
      )
      const child = defined("agent", "probe_child", {
        name: "probe_child",
        exposeAsTool: true,
        toolDescription: "Require a hook at every position",
        sideA: { prompt: "bench" },
        sideB: { human: true },
        parentHooks: hooks.map((hook) => ({ hook: hook.name, reason: "Time the composition" })),
      })
      const subagents = Array.from({ length: count }, (_, index) => ({
        agent: "probe_child",
        as: `probe_${index}`,
        hidden: true,
      }))
      const withRelationships = (definition: Definition) =>
        definition.kind === "agent" &&
        definition.name === agent &&
        Predicate.isObject(definition.value) &&
        Predicate.isObject(definition.value.sideA)
          ? { ...definition, value: { ...definition.value, sideA: { ...definition.value.sideA, subagents } } }
          : definition
      const definitions = [...base.definitions.map(withRelationships), ...hooks, child]
      return { ...base, definitions, ...definitionIndex(definitions, base.packages, [...base.issues]) }
    })
  ).pipe(Layer.provide(Registry.layer(project)))

// Only the first request is kept, so a long run holds no growing list.
const firstRequest = () => {
  let first: ProviderRequest | undefined
  const observe = (event: ExecutionEvent) =>
    Effect.sync(() => {
      if (event.type === "request" && first === undefined) {
        first = event.request
      }
    })
  const carriesImage = () =>
    first?.messages.length === seed + 2 &&
    first.messages.some(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image" && part.data === png.data)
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
      Effect.gen(function* result() {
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
        if (outcome === undefined) {
          return yield* Effect.die("the run had no outcome")
        }
        const elapsed = performance.now() - started
        const { total } = yield* store.getMessages(thread.id, { includeSilent: true, limit: 0 })
        return { outcome, elapsed, rows: total }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            parentHookRegistry(parentHooks),
            Layer.provideMerge(
              supervisorLayer(),
              Layer.provideMerge(settingsStores(filename), SqliteLive({ filename }))
            )
          ).pipe(Layer.provide(PlatformLive))
        )
      )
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
        parentHooks,
        image,
        ok,
        reason: result.outcome.reason,
        steps: result.outcome.steps,
        rows: result.rows,
        totalMs: Number(result.elapsed.toFixed(2)),
        perStepMs: Number((result.elapsed / result.outcome.steps).toFixed(4)),
      })
    )
    if (!ok) {
      process.exitCode = 1
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const earlierMessages = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `Earlier message ${index}. ${"A sentence of ordinary length that pads the message. ".repeat(3)}`,
  }))

// The finisher closes with one finish call, and the lead it wakes answers once and stops.
const closingScript = {
  responses: [{ text: "Lead read the result." }],
  repeat: true,
  byModel: { finisher: { responses: [{ toolCalls: [{ name: "finish", arguments: { result: "done" } }] }] } },
}

// M3b-2's perf box: one closing step of a child whose implicit delivery goes to a parent of parentSeed messages.
const closingRun = async (parentMessages: number) => {
  const subagents = path.join(import.meta.dirname, "../../conformance/fixtures/subagents")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-step-probe-"))
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* result() {
        const provider = scriptedProvider(yield* decodeScript(JSON.stringify(closingScript)))
        const supervisor = yield* ThreadSupervisor
        const lead = yield* createThread("lead")
        yield* appendMessages(lead.id, earlierMessages(parentMessages))
        const [child] = yield* seedChildren(lead.id, 1, "finisher")
        if (child === undefined) {
          return yield* Effect.die("no child was seeded")
        }
        yield* appendMessages(child, earlierMessages(seed))
        const started = performance.now()
        const { outcome } = yield* supervisor.send(child, "go", { provider, stepCap: cap })
        const elapsed = performance.now() - started
        yield* supervisor.awaitQuiet(lead.id)
        const delivered = yield* SqlClient.use(
          (sql) => sql`SELECT 1 FROM messages WHERE thread_id = ${lead.id} AND subagent_id = ${child}`
        )
        return { outcome, elapsed, delivered: delivered.length }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(subagents),
            Layer.provideMerge(
              supervisorLayer(),
              Layer.provideMerge(
                settingsStores(path.join(dir, "probe.db")),
                SqliteLive({ filename: path.join(dir, "probe.db") })
              )
            )
          ).pipe(Layer.provide(PlatformLive))
        )
      )
    )
    const { outcome, elapsed, delivered } = result
    const ok = outcome?.reason === "session_stop" && outcome.steps === 1 && delivered === 1
    const reason = outcome?.reason
    const totalMs = Number(elapsed.toFixed(2))
    console.log(JSON.stringify({ runtime: platformName, parentSeed: parentMessages, seed, ok, reason, totalMs }))
    if (!ok) {
      process.exitCode = 1
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const interleaved = () => {
  const index = args.indexOf("--rounds")
  const rounds = Number(index === -1 ? 10 : args[index + 1])
  const results: Record<"node" | "bun", number[]> = { node: [], bun: [] }
  let failures = 0
  for (let round = 1; round <= rounds; round++) {
    for (const runtime of round % 2 === 1 ? (["node", "bun"] as const) : (["bun", "node"] as const)) {
      const probe = ["run", "--fixture", fixture, "--agent", agent, "--seed", String(seed), "--steps", String(cap)]
      if (image) {
        probe.push("--image")
      }
      const child = spawnSync(runtime, ["--conditions=spindle-source", import.meta.filename, ...probe], {
        encoding: "utf8",
      })
      const line = child.stdout.trim().split("\n").at(-1) ?? ""
      console.log(`round ${round} ${runtime} ${line}`)
      const parsed = line.startsWith("{") ? JSON.parse(line) : undefined
      if (child.status !== 0 || parsed?.ok !== true) {
        failures += 1
      } else {
        results[runtime].push(parsed.perStepMs)
      }
    }
  }
  for (const runtime of ["node", "bun"] as const) {
    const values = results[runtime]
    console.log(
      `${runtime}: median ${median(values).toFixed(3)} ms per step, range ${Math.min(...values).toFixed(3)} to ${Math.max(...values).toFixed(3)} ms, ${values.length} rounds`
    )
  }
  console.log(`failed rounds: ${failures}`)
  if (failures > 0) {
    process.exitCode = 1
  }
}

const roundMs = (ms: number) => Number(ms.toFixed(4))

// Ownership decision 5, with two actors each round. The admitter commits a wake entry on an idle child and claims
// nothing, and only then does the waiter start on the lead's subtree, so the waiter always sees a committed, unclaimed
// wake. The admitter checks that the waiter is still blocked two control polls later, and only then claims the child.
// A round is early when the waiter returned before that claim, or while the entry was still pending.
const quietRound = Effect.gen(function* quietRound() {
  const supervisor = yield* ThreadSupervisor
  const runs = yield* RunStore
  // Created through the store, so this process has not opened the tree and no control poll claims the entry first.
  const lead = yield* (yield* ThreadStore).createThread({ agentId: "assistant" })
  const [child] = yield* seedChildren(lead.id, 1, "assistant")
  if (child === undefined) {
    return yield* Effect.die("no child was seeded")
  }
  const entry = { kind: "message" as const, message: { role: "user" as const, content: "wake" } }
  const { queued } = yield* runs.admit(child, entry, undefined, external, false, [], true)
  const waiter = yield* Effect.forkChild(supervisor.awaitQuiet(lead.id))
  yield* Effect.sleep("500 millis")
  const returnedBeforeTake = waiter.pollUnsafe() !== undefined
  yield* supervisor.control(child).wake
  yield* Fiber.join(waiter)
  return returnedBeforeTake || (yield* runs.isQueued(child, queued.seq))
})

const quietRounds = (rounds: number) =>
  Effect.gen(function* quietRounds() {
    const runs = yield* RunStore
    let early = 0
    for (let round = 0; round < rounds; round++) {
      if (yield* quietRound) {
        early += 1
      }
    }
    const lead = yield* (yield* ThreadStore).createThread({ agentId: "assistant" })
    const tree = (yield* seedChildren(lead.id, 10, "assistant")).map((id) => seedChildren(id, 9, "assistant"))
    yield* Effect.all(tree, { concurrency: 1, discard: true })
    const reads: number[] = []
    for (let index = 0; index < 50; index++) {
      const started = performance.now()
      yield* runs.subtreeBusy(lead.id)
      reads.push(performance.now() - started)
    }
    return { early, subtreeReadMedianMs: roundMs(median(reads)) }
  })

const quietRace = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-quiet-race-"))
  const rounds = Number(option("--rounds", "20"))
  try {
    const result = await Effect.runPromise(
      quietRounds(rounds).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(project),
            Layer.provideMerge(
              supervisorLayer({ provider: scriptedProvider({ responses: [{ text: "ok" }], repeat: true }) }),
              Layer.provideMerge(
                settingsStores(path.join(dir, "race.db")),
                SqliteLive({ filename: path.join(dir, "race.db") })
              )
            )
          ).pipe(Layer.provide(PlatformLive))
        )
      )
    )
    console.log(JSON.stringify({ runtime: platformName, rounds, ...result, ok: result.early === 0 }))
    if (result.early !== 0) {
      process.exitCode = 1
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// M3b-3's perf box: a lead's blocking subagent_create of reviewer, whose child calls finish once. The round trip runs from
// the stored call to its stored result. With --remote, this process never starts the child, and a second process that
// opened the lead's tree takes it over at its control poll.
const blockingScript = JSON.stringify({
  responses: [{ text: "lead done" }],
  repeat: true,
  byModel: {
    lead: {
      responses: [
        {
          toolCalls: [
            { name: "subagent_create", arguments: { agent: "reviewer", name: "r", arguments: { topic: "t" } } },
          ],
        },
        { text: "lead done" },
      ],
    },
    reviewer: { responses: [{ toolCalls: [{ name: "finish", arguments: { result: "done" } }] }] },
  },
})
const subagentsProject = path.join(import.meta.dirname, "../../conformance/fixtures/subagents")
const blockingProvider = () => scriptedProvider(Effect.runSync(decodeScript(blockingScript)))
const fileLayer = (filename: string, remote: boolean) => {
  const stores = Layer.provideMerge(settingsStores(filename), SqliteLive({ filename }))
  // A start claim carries its process's stop, so refusing those leaves the child to the second process.
  const starts = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        claimStart: (id: string, claim: Parameters<typeof store.claimStart>[1]) =>
          claim.stop ? Effect.succeed(false) : store.claimStart(id, claim),
      })
    )
  ).pipe(Layer.provideMerge(stores))
  const supervisor = supervisorLayer({ provider: blockingProvider() })
  // The supervisor takes over a tree's obligations only when it was built with a registry.
  const services = Layer.merge(remote ? starts : stores, Registry.layer(subagentsProject))
  return Layer.provideMerge(supervisor, services).pipe(Layer.provide(PlatformLive))
}

// The second process: it opens the lead's tree, takes over the child at a control poll, and exits once it has closed.
const blockingChild = async () => {
  const lead = option("--thread", "")
  const closed = SqlClient.use(
    (sql) => sql`SELECT 1 FROM threads WHERE parent_id = ${lead} AND run_reason = 'session_stop'`
  )
  await Effect.runPromise(
    Effect.gen(function* blockingChild() {
      ;(yield* ThreadSupervisor).control(lead)
      console.log("ready")
      while ((yield* closed).length === 0) {
        yield* Effect.sleep("10 millis")
      }
    }).pipe(Effect.timeout("30 seconds"), Effect.provide(fileLayer(option("--db", ""), false)))
  )
}

// Starts the second process. ready resolves once it has opened the tree, and exited once it ends.
const startBlockingChild = (db: string, lead: string) => {
  const flags = ["--conditions=spindle-source", import.meta.filename, "blocking-child", "--db", db, "--thread", lead]
  const child = spawn(process.execPath, flags, { stdio: ["ignore", "pipe", "inherit"] })
  const exited = new Promise<void>((done) => child.on("exit", () => done()))
  const ready = new Promise<void>((done, failed) => {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (chunk.includes("ready")) {
        done()
      }
    })
    child.on("exit", () => failed(new Error("blocking-child exited before it opened the tree")))
  })
  return { ready, exited }
}

const blockingRound = async (remote: boolean) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-blocking-probe-"))
  const filename = path.join(dir, "probe.db")
  const marks: { call?: number; result?: number } = {}
  const observe = (event: ExecutionEvent) =>
    Effect.sync(() => {
      if (event.type !== "message") {
        return
      }
      if (event.message.role === "tool" && event.message.name === "subagent_create") {
        marks.result = performance.now()
      } else if (event.message.tool_calls?.includes("subagent_create")) {
        marks.call = performance.now()
      }
    })
  try {
    return await Effect.runPromise(
      Effect.gen(function* blockingRound() {
        const lead = yield* createThread("lead")
        yield* seedChildren(lead.id, children, "reviewer")
        const helper = remote ? startBlockingChild(filename, lead.id) : undefined
        if (helper) {
          yield* Effect.promise(() => helper.ready)
        }
        yield* (yield* ThreadSupervisor).send(lead.id, "go", { observe })
        if (helper) {
          yield* Effect.promise(() => helper.exited)
        }
        const [answer] = yield* SqlClient.use(
          (sql) => sql<{ content: string }>`SELECT content FROM messages WHERE thread_id = ${lead.id} AND role = 'tool'`
        )
        const ok = answer?.content === "done" && marks.call !== undefined && marks.result !== undefined
        return { ok, roundTripMs: roundMs((marks.result ?? 0) - (marks.call ?? 0)) }
      }).pipe(Effect.provide(fileLayer(filename, remote)))
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const blocking = async () => {
  const remote = args.includes("--remote")
  const rounds = Number(option("--rounds", "5"))
  const times: number[] = []
  let failures = 0
  for (let round = 1; round <= rounds; round++) {
    const result = await blockingRound(remote)
    console.log(JSON.stringify({ runtime: platformName, round, remote, children, ...result }))
    if (result.ok) {
      times.push(result.roundTripMs)
    } else {
      failures += 1
    }
  }
  console.log(
    JSON.stringify({
      runtime: platformName,
      remote,
      children,
      rounds,
      failures,
      medianRoundTripMs: roundMs(median(times)),
    })
  )
  if (failures > 0) {
    process.exitCode = 1
  }
}

if (command === "run") {
  await (parentSeed === undefined ? run() : closingRun(parentSeed))
} else if (command === "blocking") {
  await blocking()
} else if (command === "blocking-child") {
  await blockingChild()
} else if (command === "interleaved") {
  interleaved()
} else if (command === "quiet-race") {
  await quietRace()
} else {
  console.log(USAGE)
}
