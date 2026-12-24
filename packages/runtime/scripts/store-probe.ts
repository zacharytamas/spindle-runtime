#!/usr/bin/env node

import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { Effect, Function, Layer } from "effect"
import * as Statement from "effect/sql/Statement"
import { PlatformLive, platformName } from "#platform"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage, createThread as startThread } from "#runtime/execution/trigger.ts"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { settingsStores } from "#runtime/scripts/store-fixtures.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

const USAGE = `Usage: store-probe <command> --db <file>

Tests start these commands and kill the ones that hold.

  kv-write                                           store one value in a new thread
  create-hold --cut after-claim [--thread <lead>]    hold a subagent's creation once its first claim commits
  close-hold --cut in-settlement [--thread <lead>]   hold a subagent's close inside its settlement`

const [command = "help", ...args] = process.argv.slice(2)
const option = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const required = (name: string): string => option(name) ?? fail(`--${name} is required`)
const fail = (message: string): never => {
  console.error(`store-probe ${command}: ${message}`)
  process.exit(1)
}

const print = (value: unknown) => console.log(JSON.stringify(value))

// Bun exits once no timer or handle is left, even while a promise is pending, so a held child needs a timer.
const stayAlive = () => setInterval(Function.constVoid, 60_000)

const subagentsProject = path.join(import.meta.dirname, "../../conformance/fixtures/subagents")

// Holds a child's creation at the statement that marks the child initialized.
const holdCreate = (cut: string): Statement.Transformer => {
  const held = () => {
    stayAlive()
    console.log(`held ${cut}`)
    return Effect.never
  }
  return (statement) => {
    const [text] = statement.compile()
    if (cut === "after-claim" && /^\s*update\s+threads\s+set\s+initialized_at\b/iu.test(text)) {
      return held()
    }
    return Effect.succeed(statement)
  }
}

// Holds a finisher's close on its upward entry's insert, inside the settlement's transaction.
const holdClose = (cut: string): Statement.Transformer => {
  let reached = false
  return (statement) => {
    const [text, params] = statement.compile()
    const entry = params.some((param) => typeof param === "string" && param.includes('"subagent_id"'))
    if (cut === "in-settlement" && !reached && entry && /^\s*insert\s+into\s+queue\b/iu.test(text)) {
      reached = true
      stayAlive()
      console.log(`held ${cut}`)
      return Effect.never
    }
    return Effect.succeed(statement)
  }
}

// Sends to a lead and holds at the cut until the parent kills this process.
const holdLead = async (message: string, script: string, hold: (cut: string) => Statement.Transformer) => {
  const cut = required("cut")
  const stores = settingsStores(required("db"))
  // Server rule 23: a local provider is this process's, so every run it claims in the tree uses it.
  const text = fs.readFileSync(path.join(subagentsProject, "scripts", script), "utf8")
  const provider = scriptedProvider(Effect.runSync(decodeScript(text)))
  await Effect.runPromise(
    Effect.gen(function* () {
      const lead = option("thread") ?? (yield* startThread("lead")).id
      print({ runtime: platformName, pid: process.pid, thread: lead })
      // The child runs beside the lead, so the probe waits for the lead's subtree, not only for the lead.
      yield* Effect.andThen(
        sendMessage(lead, message),
        ThreadSupervisor.use((supervisor) => supervisor.awaitQuiet(lead)),
      ).pipe(Effect.provideService(Statement.CurrentTransformer, hold(cut)))
      fail(`the ${message} finished without reaching the ${cut} cut`)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Registry.layer(subagentsProject),
          Layer.provideMerge(supervisorLayer({ provider }), stores),
        ).pipe(Layer.provide(PlatformLive)),
      ),
    ),
  )
}

const commands: Record<string, () => Promise<void>> = {
  "kv-write": async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "kv" })
        const value = { theme: "dark", locale: "en-US" }
        yield* store.setValue(thread.id, "preferences", value, external)
        return { thread: thread.id, key: "preferences", value }
      }).pipe(Effect.provide(settingsStores(required("db")))),
    )
    print({ runtime: platformName, pid: process.pid, ...result })
  },

  // The lead's script creates a researcher.
  "create-hold": () => holdLead("create", "01-spawn.json", holdCreate),

  // The lead parks in its own hold while its finisher closes.
  "close-hold": () => holdLead("close", "m3b2-10-kill-mid-close.json", holdClose),
}

const run = commands[command]
if (run === undefined) {
  console.log(USAGE)
  process.exit(command === "help" || command === "--help" ? 0 : 2)
} else {
  run().catch((error: unknown) => {
    const message = describeCause(error)
    const stack = error instanceof Error ? error.stack : undefined
    fail(stack?.includes(message) ? stack : [message, stack].filter(Boolean).join("\n"))
  })
}
