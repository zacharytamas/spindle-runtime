import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool } from "@standardagents/spec"
import { Effect, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { classify, family, holdingConnection, secret } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect("C24: an idle target runs once and busy or terminated targets reject before entry", () => {
  const entered = gate(),
    release = gate(),
    calls: string[] = []
  const hold = defineTool({
    description: "Identify the claimed target",
    execute: async (s) => {
      calls.push(s.threadId)
      entered.release()
      await release.opened
      return ok(s.threadId)
    },
  })
  return Effect.gen(function* () {
    const { ref, live, own } = yield* family
    const pending = live.invokeTool("hold", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "first direct call"))
      expect(yield* row(ref)).toMatchObject({ run_state: "running", flow_id: expect.any(String) })
      expect(yield* Effect.promise(() => attempt(() => live.invokeTool("hold", {})))).toBe("ThreadBusy")
    } finally {
      release.release()
    }
    expect(yield* Effect.promise(() => pending)).toEqual(ok(ref))
    expect(yield* row(ref)).toMatchObject({ run_state: "idle", run_reason: "direct_tool", flow_id: null })
    yield* Effect.promise(() => own.terminate())
    expect(yield* Effect.promise(() => attempt(() => live.invokeTool("hold", {})))).toBe("ThreadTerminated")
    expect(calls).toEqual([ref])
  }).pipe(Effect.provide(treeSetup({}, { tools: { hold } }).layer))
})

it.effect("C24: classified arguments reject before a claim and public arguments are taken at the call", () => {
  const seen: unknown[] = []
  const record = defineTool({
    description: "Observe supplied input",
    args: z.object({ note: z.string() }),
    execute: async (_, args) => {
      seen.push(args)
      return ok(args.note)
    },
  })
  return Effect.gen(function* () {
    const { ref, root, live } = yield* family
    yield* Effect.promise(() => classify(root))
    const sql = yield* SqlClient
    yield* sql`CREATE TEMP TABLE claims(id TEXT)`
    yield* sql`CREATE TEMP TRIGGER record_claim AFTER UPDATE OF flow_id ON threads WHEN NEW.flow_id IS NOT NULL BEGIN INSERT INTO claims VALUES(NEW.id); END`
    const refused = yield* Effect.promise(async () => [
      await attempt(() => live.invokeTool("record", { note: secret })),
      await attempt(() => live.invokeTool("record", { note: "safe", [secret]: true })),
    ])
    expect({ refused, claims: yield* sql`SELECT * FROM claims`, seen }).toEqual({
      refused: ["SecretInArguments", "SecretInArguments"],
      claims: [],
      seen: [],
    })
    const { pending } = yield* holdingConnection(
      Effect.sync(() => {
        const args = { note: "original" }
        const pending = live.invokeTool("record", args)
        args.note = "reused"
        return { pending }
      }),
    )
    expect(yield* Effect.promise(() => pending)).toEqual(ok("original"))
    expect(seen).toEqual([{ note: "original" }])
    expect(yield* sql`SELECT * FROM claims WHERE id=${ref}`).toEqual([{ id: ref }])
  }).pipe(Effect.provide(treeSetup({}, { tools: { record } }).layer))
})

it.effect("C36: a classification made during handoff preflight prevents the arguments commit", () => {
  const entered = gate(),
    release = gate()
  const schema = z.object({
    note: z.string().refine(async (v) => {
      if (v === secret) {
        entered.release()
        await release.opened
      }
      return true
    }),
  })
  const { setup } = treeSetup()
  const phase = defineAgent({
    name: "phase",
    exposeAsTool: true,
    toolDescription: "Handoff",
    sideA: { prompt: "preflight" },
    sideB: { human: true },
  })
  const layer = makeLayer({
    ...setup,
    agents: [...(setup.agents ?? []), phase],
    prompts: [
      ...(setup.prompts ?? []),
      definePrompt({
        name: "preflight",
        model: "asker",
        toolDescription: "phase",
        prompt: "phase",
        requiredSchema: schema,
      }),
    ],
  })
  return Effect.gen(function* () {
    const { id, ref, live } = yield* family
    const separate = yield* stateAtRest(id)
    const before = yield* row(ref)
    const pending = live.invokeTool("phase", { note: secret })
    const status = attempt(() => pending)
    try {
      yield* Effect.promise(() => reached(entered, pending, "handoff argument validation"))
      yield* Effect.promise(() => classify(separate))
    } finally {
      release.release()
    }
    expect(yield* Effect.promise(() => status)).toBe("SecretInArguments")
    expect(yield* row(ref)).toMatchObject({
      agent_id: before?.agent_id,
      arguments: before?.arguments,
      flow_id: null,
      run_reason: "direct_tool",
    })
    expect(yield* Effect.promise(() => live.invokeTool("phase", { note: "public" }))).toMatchObject({
      status: "success",
    })
    expect(yield* row(ref)).toMatchObject({ agent_id: "phase", arguments: '{"note":"public"}' })
  }).pipe(Effect.provide(layer))
})

it.effect("C15: a handoff between the uses check and claim cannot substitute a different callable", () => {
  const calls: string[] = []
  const probe = (name: string) =>
    defineTool({
      description: "Identify this definition",
      execute: async () => {
        calls.push(name)
        return ok(name)
      },
    })
  const relay = defineTool({
    description: "Only the unpacked probe is allowed",
    uses: ["probe"],
    execute: async (s) => (await firstChild(s)).invokeTool("probe", {}),
  })
  const { setup } = treeSetup({}, { tools: { probe: probe("allowed"), relay } })
  const packed = {
    packageId: "changed",
    entryAgents: ["owner"],
    models: (setup.models ?? []).filter((m) => m.name === "asker"),
    agents: [defineAgent({ name: "owner", sideA: { prompt: "worker" }, sideB: { human: true } })],
    prompts: [
      definePrompt({ name: "worker", model: "asker", prompt: "work", toolDescription: "work", tools: ["probe"] }),
    ],
    tools: { probe: probe("outside") },
  }
  let switchOnClaim: string | undefined
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* () {
      const runs = yield* RunStore,
        threads = yield* ThreadStore
      return {
        ...runs,
        claimDirect: (...args: Parameters<typeof runs.claimDirect>) =>
          Effect.gen(function* () {
            if (args[0] === switchOnClaim) {
              switchOnClaim = undefined
              yield* threads.setAgent(args[0], "changed/owner", {}, external, null).pipe(Effect.orDie)
            }
            return yield* runs.claimDirect(...args)
          }),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { root, ref } = yield* family
    const allowed = yield* Effect.promise(() => root.invokeTool("relay", {}))
    expect(allowed).toEqual(ok("allowed"))
    switchOnClaim = ref
    const refused = yield* Effect.promise(() => root.invokeTool("relay", {}))
    expect(refused).toMatchObject({ status: "error", error: expect.stringContaining("uses") })
    expect(yield* row(ref)).toMatchObject({ agent_id: "changed/owner", run_state: "idle", run_reason: "direct_tool" })
    expect(calls).toEqual(["allowed"])
  }).pipe(Effect.provide(makeLayer({ ...setup, packages: [packed] }, { stores })))
})

for (const boundary of ["argument validation", "tool execution"] as const) {
  it.effect(`C36: a newly classified argument is refused at ${boundary}`, () => {
    const entered = gate(),
      release = gate(),
      parsed: string[] = [],
      executed: string[] = []
    const hold = async () => {
      entered.release()
      await release.opened
    }
    const birth = defineHook({
      id: "birth",
      hook: "after_thread_created",
      execute: async () => {
        if (boundary === "argument validation") await hold()
      },
    })
    const read = defineTool({
      description: "Observe each disclosure",
      args: z.object({
        note: z.string().refine(async (note) => {
          parsed.push(note)
          if (boundary === "tool execution" && note === secret) await hold()
          return true
        }),
      }),
      execute: async (_, args) => {
        executed.push(args.note)
        return ok(args.note)
      },
    })
    const { setup } = treeSetup({}, { hooks: [birth], tools: { read } })
    return Effect.gen(function* () {
      const { id, ref, live } = yield* family
      const separate = yield* stateAtRest(id)
      const direct = live.invokeTool("read", { note: secret })
      const tag = attempt(() => direct)
      try {
        yield* Effect.promise(() => reached(entered, direct, boundary))
        yield* Effect.promise(() => classify(separate))
      } finally {
        release.release()
      }
      expect(yield* Effect.promise(() => tag)).toBe("SecretInArguments")
      expect(parsed).toEqual(boundary === "argument validation" ? [] : [secret])
      expect(executed).toEqual([])
      expect(yield* row(ref)).toMatchObject({ run_state: "idle", run_reason: "direct_tool", flow_id: null })
      expect(yield* Effect.promise(() => live.invokeTool("read", { note: "public" }))).toEqual(ok("public"))
      expect(executed).toEqual(["public"])
    }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["birth"] }))))
  })
}

// Fix round 1, S7: each link carries its thread's known declarations. A direct run on the middle thread is a new writer,
// and its write to the root still classifies the first caller's text row by the name that caller declares secret.
it.effect("C36: a new writer keeps the declared secret names of earlier chain links", () => {
  const entered = gate(),
    finish = gate()
  const label = "classification-fixture",
    setting = "CHILD_LABEL"
  const post = defineTool({
    description: "Send a notice to the root",
    execute: async (s) => {
      entered.release()
      await finish.opened
      const root = await s.getParentThread()
      expect.assert(root)
      await root.injectMessage({ role: "user", content: `notice ${label}` })
      return ok("sent")
    },
  })
  const relay = defineTool({
    description: "Ask the parent to send a notice",
    execute: async (s) => {
      const middle = await s.getParentThread()
      expect.assert(middle)
      return middle.invokeTool("post", {})
    },
  })
  const { setup } = treeSetup({}, { tools: { post, relay } })
  const project = {
    ...setup,
    prompts: (setup.prompts ?? []).map((p) =>
      p.name === "asker"
        ? definePrompt({
            ...p,
            variables: [{ name: setting, type: "secret", required: false, description: "fixture label" }],
          })
        : p,
    ),
  }
  return Effect.gen(function* () {
    const { id, ref } = yield* family
    const leaf = (yield* seedChild(ref)).id
    const caller = yield* stateAtRest(leaf)
    const separate = yield* stateAtRest(leaf)
    const pending = caller.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "middle writer"))
      // Stored as text, so only the leaf's declared name classifies it.
      yield* Effect.promise(() => separate.setEnv(setting, label, { type: "text" }))
    } finally {
      finish.release()
    }
    expect(yield* Effect.promise(() => pending)).toEqual(ok("sent"))
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toEqual(["notice [redacted]"])
  }).pipe(Effect.provide(makeLayer(project)))
})

// Fix round 2, T6: the full set unions every declaration known for a thread, the names on each live link of the chain
// for it and its current agent's. The child's tool declares a variable its agent does not, and a crossing back to the
// child keeps that declaration, so a text value under the name is refused in the acknowledgement it carries.
it.effect("C36: a crossing back to an earlier writer keeps its tool-only declaration", () => {
  const entered = gate(),
    finish = gate()
  const name = "OPTIONAL_MARKER",
    sample = "review-fixture"
  let classified: boolean | undefined, refusal: string | undefined
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* () {
      const store = yield* RunStore
      return {
        ...store,
        precheck: (...args: Parameters<typeof store.precheck>) =>
          Effect.tap(store.precheck(...args), (full) =>
            Effect.gen(function* () {
              classified = full.has(sample)
              const decision = yield* Effect.result(store.refuseHeld(args[1], sample))
              refusal = Result.isFailure(decision) ? decision.failure._tag : "accepted"
            }),
          ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  const post = defineTool({
    description: "Return an acknowledgement to the child",
    execute: async (s) => {
      entered.release()
      await finish.opened
      await (await firstChild(s)).injectMessage({ role: "user", content: "acknowledged" })
      return ok("sent")
    },
  })
  const ask = defineTool({
    description: "Ask for an acknowledgement",
    variables: [{ name, type: "secret", required: false, description: "Fixture marker" }],
    execute: async (s) => {
      const parent = await s.getParentThread()
      expect.assert(parent)
      return parent.invokeTool("post", {})
    },
  })
  const { setup } = treeSetup({}, { tools: { ask, post } })
  const project = { ...setup, prompts: (setup.prompts ?? []).map((p) => definePrompt({ ...p, tools: [] })) }
  return Effect.gen(function* () {
    const { ref, own } = yield* family
    const other = yield* stateAtRest(ref)
    const pending = own.invokeTool("ask", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "parent tool"))
      yield* Effect.promise(() => other.setEnv(name, sample, { type: "text" }))
    } finally {
      finish.release()
    }
    expect(yield* Effect.promise(() => pending)).toEqual(ok("sent"))
    expect({ classified, refusal }).toEqual({ classified: true, refusal: "SecretInValue" })
  }).pipe(Effect.provide(makeLayer(project, { stores })))
})
