import type {
  AttachmentRef,
  LLMProviderInterface,
  Message,
  SubpromptConfig,
  ThreadState,
  ToolResult,
} from "@standardagents/spec"
import { Cause, Context, Deferred, Duration, Effect, Exit, Option, Predicate, Scope } from "effect"
import { assembleRequest, promptScope, validatedArguments } from "#runtime/execution/assemble.ts"
import type { CallContext, ModelResponse } from "#runtime/execution/call.ts"
import { Callback } from "#runtime/execution/callback.ts"
import type { ScreenServices } from "#runtime/execution/chunk-redactor.ts"
import { attachmentRefs } from "#runtime/execution/handoff.ts"
import type { History } from "#runtime/execution/history.ts"
import { observeHooks } from "#runtime/execution/hooks.ts"
import type { Progress } from "#runtime/execution/hooks.ts"
import { openDraft } from "#runtime/execution/live.ts"
import { commitMessage, draftRecord } from "#runtime/execution/messages.ts"
import { callCandidates, staticCapabilityProblem } from "#runtime/execution/model-call.ts"
import { promptParentHooks } from "#runtime/execution/parent-hooks.ts"
import { preparePromptTool } from "#runtime/execution/prepare-sides.ts"
import { mapStrings } from "#runtime/execution/redact.ts"
import { acceptsDetailsOf } from "#runtime/execution/request-provenance.ts"
import {
  argumentsOf,
  draftMessage,
  responseCalls,
  responseMessage,
  sessionUpdates,
} from "#runtime/execution/response.ts"
import type { ExecutionOptions, SideScope, ThreadScope } from "#runtime/execution/step.ts"
import { makeThreadState } from "#runtime/execution/thread-state.ts"
import { completeCall, doneEvent, hookCall, streamedHooks } from "#runtime/execution/tool-lifecycle.ts"
import { makeToolScope } from "#runtime/execution/tool-scope.ts"
import { failed, resultOf, runToolCall, storedResult, toolFailure } from "#runtime/execution/tools.ts"
import type { ToolCall, ToolContext } from "#runtime/execution/tools.ts"
import { isLoaded, modelChain, otherSide, roleOf, SetupError } from "#runtime/execution/turn.ts"
import type { AutomatedSide, PromptSideValue } from "#runtime/execution/turn.ts"
import { providerFor } from "#runtime/providers/config.ts"
import { parseJson } from "#runtime/store/json.ts"
import type { HistoryRow } from "#runtime/store/model.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export const MaxPromptDepth = Context.Reference<number>("spindle/MaxPromptDepth", { defaultValue: () => 8 })

// Sibling invocations may have the same caller, prompt, and depth. Only this
// invocation's writes enter its history. The store still receives every write.
const invocationHistory = (
  outer: ThreadScope,
  turn: PromptSideValue,
  caller: HistoryRow,
  rows: readonly HistoryRow[],
  depth: number,
) => {
  const durable = outer.durableHistory ?? outer.history
  const source = outer.history
  const inherited = new Set(
    turn.prompt.value.includeChat || turn.prompt.value.includePastTools
      ? rows
          .filter(
            (row) =>
              row.seq !== caller.seq && row.callerSeq !== caller.seq && (outer.durableHistory || !row.message.depth),
          )
          .map((row) => row.seq)
      : [],
  )
  const ownRows = new Set<number>()
  const read = Effect.map(durable.read, (snapshot) => ({
    ...snapshot,
    rows: snapshot.rows.filter((row) => inherited.has(row.seq) || ownRows.has(row.seq)),
  }))
  const history: History = {
    ...source,
    read,
    since: (seq) =>
      Effect.map(read, (snapshot) => ({
        rows: snapshot.rows.filter((row) => row.seq >= seq),
        total: snapshot.rows.length,
      })),
    inserted: (row) => {
      if (row.message.depth === depth) {
        ownRows.add(row.seq)
      }
      source.inserted(row)
    },
  }
  return history
}

export const initMessage = Effect.fnUntraced(function* (
  side: Pick<import("#runtime/execution/step.ts").ToolScope, "write" | "turn">,
  thread: ThreadScope,
  entry: SubpromptConfig | undefined,
  input: Readonly<Record<string, unknown>>,
  attachments: readonly AttachmentRef[],
) {
  const content = entry?.initUserMessageProperty === undefined ? undefined : input[entry.initUserMessageProperty]
  if (typeof content !== "string" && !attachments.length) {
    return
  }
  const { message } = yield* commitMessage(
    side.write,
    {
      role: roleOf(otherSide(side.turn.side)),
      content: typeof content === "string" ? content : "",
      attachments: attachments.length ? [...attachments] : null,
      status: "completed",
    },
    { fields: ["content", "attachments"] },
  )
  yield* thread.observe({ type: "message", message })
})

// Stored arguments sit two JSON escape layers deep, so they are decoded and redacted as the final check does.
const redactedCalls = (toolCalls: string, redact: (text: string) => string) => {
  const calls = parseJson(toolCalls)
  if (!Array.isArray(calls)) {
    return toolCalls
  }
  return JSON.stringify(
    calls.map((call: unknown) => {
      if (!Predicate.isObject(call) || !Predicate.isObject(call.function)) {
        return call
      }
      const text = call.function.arguments
      if (typeof text !== "string") {
        return call
      }
      const args = parseJson(text)
      const redacted = args === undefined ? redact(text) : JSON.stringify(mapStrings(args, redact, redact))
      return { ...call, function: { ...call.function, arguments: redacted } }
    }),
  )
}

const serialize = (messages: readonly Message[], redact: (text: string) => string, entry?: SubpromptConfig) => {
  const parts: string[] = []
  const includeCalls = entry?.includeToolCalls !== false
  const includeResult = { success: includeCalls, error: entry?.includeErrors !== false }
  const includeText = entry?.includeTextResponse !== false
  for (const message of messages) {
    if (message.role === "tool") {
      if (!includeResult[message.tool_status ?? "success"]) {
        continue
      }
      const { attachments, error_code, error_data } = resultOf(message)
      parts.push(message.content ?? "")
      if (attachments || error_code || error_data) {
        parts.push(JSON.stringify({ attachments, error_code, error_data }))
      }
      continue
    }
    if (includeText && message.content && message.prompt) {
      parts.push(message.content)
    }
    if (includeCalls && message.tool_calls) {
      parts.push(redactedCalls(message.tool_calls, redact))
    }
  }
  return redact(parts.join("\n"))
}

const runNestedSteps = Effect.fnUntraced(
  function* (
    side: SideScope,
    thread: ThreadScope,
    options: ExecutionOptions,
    entry: SubpromptConfig | undefined,
    initial: ReturnType<typeof initMessage> | undefined,
  ) {
    let initialize = initial
    while (!thread.run.stopAtBoundary() && !thread.run.turns.handoff) {
      thread.counter.step++
      const step = yield* promptStep(side, thread, options, initialize)
      initialize = undefined
      if (step === "max_total_steps") {
        return toolFailure("Execution reached its shared step limit")
      }
      if (!step?.calls.length) {
        break
      }
    }
    if (thread.run.stopAtBoundary() || thread.run.signal.aborted) {
      return toolFailure(thread.redact(`Prompt tool ${side.turn.prompt.qualifiedName} was stopped before it finished.`))
    }
    const { rows } = yield* thread.history.since(thread.executionStartSeq)
    const messages = rows
      .filter((row) => row.message.parent_id === thread.delivery.parent?.parent_id)
      .map((row) => row.message)
    return {
      originalStatus: "success" as const,
      result: { status: "success" as const, result: serialize(messages, thread.redact, entry) },
    }
  },
  // Decision D7 and fix rule F1: a composition refusal anywhere in the nested prompt ends it with that refusal.
  (steps, _side, thread) => (thread.refused ? Effect.raceFirst(steps, Deferred.await(thread.refused)) : steps),
)

export const promptRunner = (
  outer: ThreadScope,
  owner: AutomatedSide,
  options: ExecutionOptions,
  path: readonly string[],
  scope: Scope.Scope,
): NonNullable<ToolContext["runPrompt"]> => {
  const { generation } = outer.run.turns
  return (prompt, entry, args, caller, inherited) =>
    Effect.gen(function* () {
      if (generation !== outer.run.turns.generation) {
        return undefined
      }
      const depth = (caller.depth ?? 0) + 1
      const limit = yield* MaxPromptDepth
      if (depth > limit) {
        return toolFailure(`Prompt depth ${depth} exceeds the limit of ${limit}`)
      }
      const callback = new Callback(inherited)
      const work = Effect.gen(function* () {
        const { turn, secrets } = yield* preparePromptTool(owner, prompt, outer.secrets, entry?.env)
        const parsed = yield* validatedArguments(prompt, args)
        const attachments = yield* attachmentRefs(outer.thread.id, outer.delivery.origin, entry, parsed ?? args)
        const { rows } = yield* outer.history.read
        const parentRow = rows.find((row) => row.message.id === caller.id)
        if (!parentRow) {
          return toolFailure("The prompt tool caller is no longer stored")
        }
        const history = invocationHistory(outer, turn, parentRow, rows, depth)
        const thread: ThreadScope = {
          ...outer,
          durableHistory: outer.durableHistory ?? outer.history,
          promptCallback: callback,
          refused: Deferred.makeUnsafe(),
          thread: { ...outer.thread, arguments: args },
          secrets,
          history,
          promptPath: path,
          deadlineNanos: callback.deadlineNanos,
          executionStartSeq: (rows.at(-1)?.seq ?? parentRow.seq) + 1,
          delivery: { ...outer.delivery, history, secrets, parent: { parent_id: caller.id, depth } },
        }
        const side = yield* prepareSide(thread, turn, options)
        const initialize = initMessage(side, thread, entry, parsed ?? args, attachments)
        return yield* runNestedSteps(side, thread, options, entry, initialize)
      }).pipe(Scope.provide(scope))
      const release = generation.trackPrompt()
      return yield* callback
        .within(
          work.pipe(
            Effect.catchTag(["SetupError", "ProviderFailure", "ResponseRejected", "FileRefused"], (error) =>
              Effect.succeed(toolFailure(outer.redact(error.message))),
            ),
            Effect.tapError((error) => Effect.sync(() => outer.run.failPrompt(error))),
          ),
          options.toolTimeout?.(prompt.qualifiedName) ?? Duration.infinity,
          () => new SetupError({ message: `Prompt tool ${prompt.qualifiedName} timed out` }),
        )
        .pipe(
          Effect.catchTag("SetupError", (e) => Effect.succeed(toolFailure(outer.redact(e.message)))),
          Effect.raceFirst(Effect.as(generation.retired.await, toolFailure("The source agent handed off the thread."))),
          Effect.ensuring(Effect.sync(release)),
          Effect.ensuring(Effect.sync(() => callback.expire())),
        )
    })
}

const historyView = (turn: PromptSideValue, turnStartSeq: number, candidates: SideScope["candidates"]) => {
  const prompt = turn.prompt.value
  return {
    side: turn.side,
    turnStartSeq,
    includeChat: prompt.includeChat === true,
    includePastTools: prompt.includePastTools === true,
    includeReasoning: prompt.reasoning?.include !== false,
    acceptsDetails: acceptsDetailsOf(candidates),
  }
}

// Rule 7: each candidate's provider is set up the first time it succeeds and retried if a prior setup failed.
const candidateProviders = Effect.fnUntraced(function* (
  promptState: ThreadState,
  secrets: ThreadScope["secrets"],
  options: ExecutionOptions,
  initialFailures: Map<PromptSideValue["model"], SetupError>,
) {
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof providerFor>>>()
  const injected = options.provider
  const ready = new Map<PromptSideValue["model"], CallContext["provider"]>()
  const setup = (model: PromptSideValue["model"]) =>
    providerFor(model, promptState, secrets).pipe(
      Effect.flatMap((configured) => {
        if (configured.lifetime === "shared") {
          return Effect.succeed<CallContext["provider"]>(Effect.succeed(configured.provider))
        }
        return Effect.map(configured.build, (initial): CallContext["provider"] => {
          let prefetched: LLMProviderInterface | undefined = initial
          return Effect.suspend(() => {
            if (prefetched !== undefined) {
              const current = prefetched
              prefetched = undefined
              return Effect.succeed(current)
            }
            return configured.build
          })
        })
      }),
      Effect.provideContext(services),
      Effect.tap((provider) => Effect.sync(() => ready.set(model, provider))),
    )
  return (model: PromptSideValue["model"]): ReturnType<SideScope["providerOf"]> => {
    if (injected !== undefined) {
      return Effect.succeed(Effect.succeed(injected))
    }
    return Effect.suspend(() => {
      const initial = initialFailures.get(model)
      if (initial !== undefined) {
        initialFailures.delete(model)
        return Effect.fail(initial)
      }
      const known = ready.get(model)
      return known === undefined ? setup(model) : Effect.succeed(known)
    })
  }
})

// A side whose every compatible candidate fails setup fails before the drain takes its input, reporting the final refusal.
const firstViable = Effect.fnUntraced(function* (
  turn: PromptSideValue,
  candidates: SideScope["candidates"],
  providerOf: SideScope["providerOf"],
  options: ExecutionOptions,
  initialFailures: Map<PromptSideValue["model"], SetupError>,
) {
  let refusal: SetupError | undefined
  let checked = false
  for (const model of candidates) {
    const problem = staticCapabilityProblem(turn, model, options.responseFormat)
    if (problem !== undefined) {
      refusal = new SetupError({ message: problem })
      continue
    }
    checked = true
    const exit = yield* Effect.exit(providerOf(model))
    if (Exit.isSuccess(exit)) {
      return
    }
    const found = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    if (found === undefined) {
      return yield* Effect.failCause(exit.cause)
    }
    refusal = found
    initialFailures.set(model, found)
  }
  if (checked && refusal !== undefined) {
    return yield* refusal
  }
})

export const prepareSide = Effect.fnUntraced(function* (
  thread: ThreadScope,
  turn: PromptSideValue,
  options: ExecutionOptions,
) {
  const { run, history, secrets } = thread
  const { parent } = thread.delivery
  const path = [...(thread.promptPath ?? []), turn.prompt.qualifiedName]
  const { hooks, toolContext } = yield* makeToolScope(
    thread,
    turn,
    yield* promptParentHooks(thread, turn),
    options,
    {
      runPrompt: promptRunner(thread, turn, options, path, yield* Effect.scope),
      deadlineNanos: thread.deadlineNanos,
      promptPath: path,
    },
    parent,
  )
  const write = { ...thread.delivery, hooks }
  const promptState = makeThreadState({
    ...thread,
    execution: { run, history, toolContext, parent, durableHistory: thread.durableHistory },
    hooks,
    scope: promptScope(turn),
    from: turn.prompt,
  })
  const initialFailures = new Map<PromptSideValue["model"], SetupError>()
  const providerOf = yield* candidateProviders(promptState, secrets, options, initialFailures)
  const candidates = yield* modelChain(turn.model, (definition): definition is PromptSideValue["model"] =>
    isLoaded(definition, "model"),
  )
  const before = new Set(secrets.values)
  const persistNewSecrets = Effect.suspend(() => {
    const added = new Set<string>()
    for (const value of secrets.values) {
      if (!before.has(value)) {
        added.add(value)
      }
    }
    return added.size === 0 ? Effect.void : Context.get(thread.services, ThreadStore).classify(thread.thread.id, added)
  })
  yield* firstViable(turn, candidates, providerOf, options, initialFailures).pipe(
    Effect.tapError(() => persistNewSecrets),
  )
  yield* persistNewSecrets
  const scope = {
    turn,
    write,
    toolContext,
    candidates,
    providerOf,
    view: historyView(turn, thread.executionStartSeq, candidates),
    streamed: streamedHooks(write, turn, yield* Effect.context<ScreenServices>()),
  } satisfies SideScope
  return scope
})

// Each accepted response owns its call group, even when concurrent prompt invocations
// share the same parent message, depth, and provider call IDs. The first pending call
// may already have invoked some of its tool_call_done hooks, and those never run twice:
// cleanup resumes the list that position selected (fix rule F2).
const closeTimedOutCalls = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  seq: number,
  pending: readonly ToolCall[],
  done: Progress,
) {
  const { rows } = yield* (thread.durableHistory ?? thread.history).read
  for (const [index, call] of pending.entries()) {
    const stored = rows.find((row) => row.callerSeq === seq && row.message.tool_call_id === call.id)
    let message = stored?.message
    if (!message) {
      const reason = side.toolContext.generation === thread.run.turns.generation ? "timed out" : "handed off"
      const result = failed(
        thread.redact(`Prompt tool ${side.turn.prompt.qualifiedName} ${reason} before this call's result was stored.`),
      )
      const inserted = yield* commitMessage(
        { ...side.write, callerSeq: seq },
        storedResult(side.turn, call, result).message,
      )
      message = inserted.message
      yield* thread.observe({ type: "message", message })
    }
    yield* doneEvent(side.write, call, message.tool_status)
    yield* observeHooks(side.write.hooks, "tool_call_done", [hookCall(call, argumentsOf(call)), resultOf(message)], {
      cleanup: true,
      ...(index === 0 && { progress: done }),
    })
  }
})

// Rule 41 and review R8: a sessionStatus binding's label commits once its tool was entered, before its result is
// stored, so the result's insert and tool_call_done see it. A call kept from entering writes none.
const sessionCall = (
  thread: ThreadScope,
  updates: readonly { readonly key: string; readonly text?: string | undefined }[],
  context: ToolContext<PromptSideValue>,
  call: ToolCall,
) => {
  const labels = updates.flatMap((update) => (update.key === "sessionStatus" && update.text ? [update.text] : []))
  if (labels.length === 0 || thread.thread.parentId === null) {
    return runToolCall(context, call)
  }
  let entered = false
  const onEnter = () => {
    entered = true
  }
  const origin = { kind: "flow", flowId: thread.run.flowId } as const
  const label = (text: string) =>
    SubagentStore.use((store) => store.setStatusText(thread.thread.id, text, origin, thread.secrets))
  const write = Effect.suspend(() =>
    entered ? Effect.forEach(labels, label, { concurrency: 1, discard: true }) : Effect.void,
  )
  // Review finding 4: an abort interrupts an entered call, whose label still commits before the result is synthesized.
  // Fix round 2: the fence's refusal of an ended flow is that flow's outcome, and a storage failure fails the run.
  const interrupted = write.pipe(
    Effect.catchTag("FlowEnded", () => Effect.void),
    Effect.catch((error) => Effect.sync(() => thread.run.recordFailure(error))),
  )
  return runToolCall({ ...context, onEnter }, call).pipe(
    Effect.tap(() => write),
    Effect.onInterrupt(() => interrupted),
  )
}

// Review finding 6: the run records its side A reply as it stores it, so a limit message never infers who wrote a reply.
const persisted = (side: SideScope, thread: ThreadScope, assistant: Message, seq: number, calls: number) => {
  if (side.turn.side === "a" && !thread.promptCallback && assistant.content) {
    thread.run.recordReply({ seq, text: assistant.content })
  }
  return thread.record("persist-response", `${assistant.id}, ${calls} tool calls`)
}

const storeResponse = Effect.fnUntraced(function* (side: SideScope, thread: ThreadScope, response: ModelResponse) {
  const calls = responseCalls(response)
  let completed = 0
  let done: Progress = { invoked: 0 }
  let callerSeq: number | undefined
  const work = Effect.gen(function* () {
    const { toolContext, turn, write } = side
    const { run, record, observe } = thread
    const { message: assistant, seq } = yield* commitMessage(write, responseMessage(turn, response, calls), {
      draft: response.draft,
      onStored:
        thread.promptCallback && calls.length
          ? (seq) => {
              callerSeq = seq
            }
          : undefined,
    })
    yield* persisted(side, thread, assistant, seq, calls.length)
    yield* observe({ type: "message", message: assistant })
    if (calls.length === 0) {
      yield* record("tools", "none")
      yield* record("persist-results", "none")
    }
    const results: ToolResult[] = []
    for (const call of calls) {
      // A call after a stop request never runs. It still gets a result, so that the next request is valid.
      const skipped = !!(run.stopAtBoundary() || run.turns.handoff)
      const updates = skipped ? [] : [...sessionUpdates(turn, call)]
      for (const update of updates) {
        if (update.key !== "sessionStatus") {
          run.turns.sessionTerminal = true
        }
      }
      yield* record("tools", `${call.name} ${call.id}${skipped ? " not run" : ""}`)
      const context = { ...toolContext, callerMessage: assistant, storedCall: { seq, id: call.id } }
      results.push(
        yield* completeCall(side, thread, seq, call, sessionCall(thread, updates, context, call), done, false),
      )
      completed++
      done = { invoked: 0 }
      if (!run.stopAtBoundary()) {
        for (const update of updates) {
          yield* record("session", update.detail)
        }
      }
    }
    return { calls, results }
  })
  // M5-11 fix round 1, finding 4: every call that started and never completed announces its end as an error, whether
  // a deadline's cleanup stores its result or an abort leaves that to the run's settlement.
  const unannounced = (beforeStatus = false) =>
    Effect.suspend(() =>
      Effect.forEach(calls.slice(completed), (call) => doneEvent(side.write, call, "error", beforeStatus), {
        concurrency: 1,
        discard: true,
      }),
    )
  return yield* work.pipe(
    Effect.onInterrupt(() =>
      callerSeq !== undefined &&
      completed < calls.length &&
      (thread.promptCallback?.pastDeadline || side.toolContext.generation !== thread.run.turns.generation)
        ? closeTimedOutCalls(side, thread, callerSeq, calls.slice(completed), done).pipe(
            Effect.tapError((error) => Effect.sync(() => thread.run.failPrompt(error))),
            Effect.ensuring(unannounced(false)),
          )
        : unannounced(true),
    ),
  )
})

export const promptStep = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  initialize?: ReturnType<typeof initMessage>,
) {
  const { turn, streamed } = side
  const { run, counter, record } = thread
  // Concurrent direct calls share slots with the outer loop. A rejected request
  // releases its reservation, and an accepted response counts before its tools run.
  if (run.steps + counter.inFlight >= thread.stepCap) {
    return "max_total_steps" as const
  }
  counter.inFlight++
  const response = yield* Effect.gen(function* () {
    if (initialize) {
      yield* initialize
    }
    if (thread.promptCallback?.pastDeadline) {
      return undefined
    }
    const request = yield* assembleRequest(side, thread)
    if (!request || side.toolContext.generation !== run.turns.generation) {
      return undefined
    }
    const chosen = yield* callCandidates(side, thread, options, request, {
      retries: options.retries ?? 2,
      calls: thread.modelCalls,
      pending: thread.pending,
      scope: side.toolContext.scope,
      step: counter.step,
      stopped: () =>
        run.stopAtBoundary() !== undefined ||
        thread.promptCallback?.pastDeadline === true ||
        side.toolContext.generation !== run.turns.generation,
      waitForStop: run.waitForStop,
      record: (detail: string) => record("call", detail),
      ...(streamed && { streamed }),
      draft: Effect.flatMap(draftRecord(side.write, draftMessage(turn)), (draft) =>
        openDraft(draft, side.write.secrets.values, side.write.threadId),
      ),
    })
    if (side.toolContext.generation !== run.turns.generation) {
      if (chosen && streamed) {
        yield* streamed.abandoned(chosen.response.calls.values())
      }
      yield* chosen?.response.draft?.fail ?? Effect.void
      return undefined
    }
    if (chosen) {
      run.recordStep(turn.side)
    }
    return chosen
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        counter.inFlight--
      }),
    ),
  )
  if (!response) {
    return undefined
  }
  // Rule 36: a response that is never stored ends its draft failed. Once stored, the draft has ended. Rule 7: the
  // winning candidate's model is the one the stored message names.
  const winner = { ...side, turn: response.turn }
  const stored = yield* storeResponse(winner, thread, response.response).pipe(
    Effect.ensuring(response.response.draft?.fail ?? Effect.void),
  )
  return { response: response.response, ...stored }
})
