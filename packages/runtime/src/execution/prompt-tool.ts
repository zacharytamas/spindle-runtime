import type { AttachmentRef, Message, SubpromptConfig, ToolResult } from "@standardagents/spec"
import { Context, Duration, Effect, Scope } from "effect"
import { providerFor, resolveConfig } from "../providers/config.ts"
import type { HistoryRow } from "../store/model.ts"
import { assembleRequest, promptScope, validatedArguments } from "./assemble.ts"
import { callModel, type ModelResponse } from "./call.ts"
import { Callback } from "./callback.ts"
import { instanceEnv, learnDefaults, learnVariable, registerVariables, type Secrets } from "./env.ts"
import type { History } from "./history.ts"
import { turnHooks } from "./hooks.ts"
import { commitMessage } from "./messages.ts"
import { reasoningSource, responseCalls, responseMessage } from "./response.ts"
import type { ExecutionOptions, SideScope, ThreadScope } from "./step.ts"
import { makeThreadState } from "./thread-state.ts"
import { completeCall, streamedHooks } from "./tool-lifecycle.ts"
import { makeToolScope } from "./tool-scope.ts"
import { runToolCall, scopeFor, type ToolContext, toolFailure } from "./tools.ts"
import { type AgentSides, type AutomatedSide, otherSide, type PromptSideValue, preparePrompt, roleOf } from "./turn.ts"

export const MaxPromptDepth = Context.Reference<number>("spindle/MaxPromptDepth", { defaultValue: () => 8 })

// Sibling invocations may have the same caller, prompt, and depth. Only this
// invocation's writes enter its history. The store still receives every write.
function invocationHistory(source: History, durable: History, inherited: ReadonlySet<number>, depth: number) {
  const ownRows = new Set<number>()
  const read = Effect.map(durable.read, (snapshot) => ({
    ...snapshot,
    rows: snapshot.rows.filter((row) => inherited.has(row.seq) || ownRows.has(row.seq)),
  }))
  const history: History = {
    ...source,
    read,
    since: (seq) =>
      Effect.map(read, ({ rows }) => ({ rows: rows.filter((row) => row.seq >= seq), total: rows.length })),
    inserted: (row) => {
      if (row.message.depth === depth) ownRows.add(row.seq)
      source.inserted(row)
    },
  }
  return history
}

function attachmentRefs(value: unknown, rows: readonly HistoryRow[]): AttachmentRef[] {
  const paths = Array.isArray(value) ? value : [value]
  const known = rows.flatMap((row) => row.message.attachments ?? [])
  return paths
    .filter((p): p is string => typeof p === "string")
    .map(
      (path) =>
        known.find((ref) => ref.path === path) ?? {
          type: "file",
          id: path,
          path,
          name: path.split("/").at(-1) || path,
          mimeType: "application/octet-stream",
          size: 0,
        },
    )
}

function serialize(messages: readonly Message[], entry?: SubpromptConfig) {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role === "tool") {
      if (message.tool_status === "error" ? entry?.includeErrors !== false : entry?.includeToolCalls !== false)
        parts.push(message.content ?? "")
    } else {
      if (entry?.includeTextResponse !== false && message.content && message.prompt) parts.push(message.content)
      if (entry?.includeToolCalls !== false && message.tool_calls) parts.push(message.tool_calls)
    }
  }
  return parts.join("\n")
}

export function promptRunner(
  outer: ThreadScope,
  owner: AutomatedSide,
  options: ExecutionOptions,
  path: readonly string[],
  scope: Scope.Scope,
): NonNullable<ToolContext["runPrompt"]> {
  return (prompt, entry, args, caller, inherited) =>
    Effect.gen(function* () {
      const depth = (caller.depth ?? 0) + 1
      const limit = yield* MaxPromptDepth
      if (depth > limit) return toolFailure(`Prompt depth ${depth} exceeds the limit of ${limit}`)
      const callback = new Callback(inherited)
      const work = Effect.gen(function* () {
        const turn = yield* preparePrompt(owner.agent, owner.side, { prompt: prompt.qualifiedName }, prompt, entry?.env)
        const secrets = { ...outer.secrets, declaredText: new Set(outer.secrets.declaredText) }
        yield* learnPromptSecrets([turn], secrets, owner.agent)
        const parsed = yield* validatedArguments(prompt, args)
        const { rows } = yield* outer.history.read
        const parentRow = rows.find((row) => row.message.id === caller.id)
        if (!parentRow) return toolFailure("The prompt tool caller is no longer stored")
        const inheritedRows =
          prompt.value.includeChat || prompt.value.includePastTools
            ? rows.filter((row) => row.seq < parentRow.seq && (outer.durableHistory || !row.message.depth))
            : []
        const durable = outer.durableHistory ?? outer.history
        const history = invocationHistory(outer.history, durable, new Set(inheritedRows.map((row) => row.seq)), depth)
        const parent = { parent_id: caller.id, depth }
        const thread: ThreadScope = {
          ...outer,
          durableHistory: durable,
          promptCallback: callback,
          thread: { ...outer.thread, arguments: args },
          secrets,
          history,
          promptPath: path,
          deadlineNanos: callback.deadlineNanos,
          executionStartSeq: parentRow.seq + 1,
          delivery: { ...outer.delivery, history, secrets, parent },
        }
        const side = yield* prepareSide(thread, turn, options)
        const input = parsed ?? args
        const content = entry?.initUserMessageProperty && input[entry.initUserMessageProperty]
        const attachments = attachmentRefs(
          entry?.initAttachmentsProperty && input[entry.initAttachmentsProperty],
          entry?.initAttachmentsProperty ? (yield* durable.read).rows : [],
        )
        if (typeof content === "string" || attachments.length) {
          yield* commitMessage(
            side.write,
            {
              role: roleOf(otherSide(owner.side)),
              content: typeof content === "string" ? content : "",
              attachments,
              status: "completed",
            },
            { fields: ["content", "attachments"] },
          )
        }
        while (!outer.run.stopAtBoundary()) {
          outer.counter.step++
          const step = yield* promptStep(side, thread, options)
          if (step === "max_total_steps") return toolFailure("Execution reached its shared step limit")
          if (!step?.calls.length) break
        }
        const messages = (yield* history.read).rows
          .filter((row) => row.seq > parentRow.seq && row.message.parent_id === caller.id)
          .map((row) => row.message)
        return {
          originalStatus: "success" as const,
          result: { status: "success" as const, result: outer.redact(serialize(messages, entry)) },
        }
      }).pipe(
        Scope.provide(scope),
        Effect.mapError((e) => e.message),
      )
      return yield* callback
        .within(
          work,
          options.toolTimeout?.(prompt.qualifiedName) ?? Duration.infinity,
          () => `Prompt tool ${prompt.qualifiedName} timed out`,
        )
        .pipe(Effect.catch((e) => Effect.succeed(toolFailure(outer.redact(e)))))
    })
}

// Before the first request, and before spindle run prints a line, the execution learns every secret value that the
// turn can resolve: the provider config's, each value of a name marked secret, and the instance value of each
// variable that the prompt or one of its tools declares.
const secretScopes = (turn: PromptSideValue) => [
  { scope: promptScope(turn), variables: turn.prompt.value.variables ?? [] },
  ...[...turn.tools.values()].map(({ tool, entry }) => ({
    scope: scopeFor(turn, entry),
    variables: tool.value.variables ?? [],
  })),
]

const readable = <A, E>(read: Effect.Effect<A | undefined, E>) => Effect.orElseSucceed(read, () => undefined)

export const learnPromptSecrets = Effect.fnUntraced(function* (
  prompts: readonly PromptSideValue[],
  secrets: Secrets,
  agent: AgentSides["agent"],
) {
  const scopes = prompts.flatMap(secretScopes)
  for (const turn of prompts) yield* resolveConfig(turn.model, secrets, (name: string) => readable(instanceEnv(name)))
  for (const { variables } of scopes) registerVariables(secrets, variables)

  learnDefaults(secrets, agent.value.env)
  for (const { variables, scope } of scopes) {
    learnDefaults(secrets, scope.prompt)
    learnDefaults(secrets, scope.toolEntry)
    const names = new Set([...secrets.names, ...variables.map((variable) => variable.name)])
    for (const name of names) yield* learnVariable(scope, name, secrets)
  }
})

export const prepareSide = Effect.fnUntraced(function* (
  thread: ThreadScope,
  turn: PromptSideValue,
  options: ExecutionOptions,
) {
  const { run, history, secrets } = thread
  const parent = thread.delivery.parent
  const path = [...(thread.promptPath ?? []), turn.prompt.qualifiedName]
  const { hooks, toolContext } = yield* makeToolScope(
    thread,
    turn,
    yield* turnHooks(turn),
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
  const configured =
    options.provider === undefined
      ? yield* providerFor(turn.model, promptState, secrets)
      : { lifetime: "shared" as const, provider: options.provider }
  const provider = configured.lifetime === "shared" ? Effect.succeed(configured.provider) : configured.build
  const scope = {
    turn,
    write,
    toolContext,
    provider,
    view: historyView(turn, thread.executionStartSeq),
    streamed: streamedHooks(hooks, turn),
  } satisfies SideScope
  return scope
})

function historyView(turn: PromptSideValue, turnStartSeq: number) {
  const source = reasoningSource(turn)
  const acceptsDetails = (message: Message) => {
    const stored = message.metadata?.reasoning_source as Partial<typeof source> | null | undefined
    return stored?.definition === source.definition && stored?.model === source.model
  }
  const prompt = turn.prompt.value
  return {
    side: turn.side,
    turnStartSeq,
    includeChat: prompt.includeChat === true,
    includePastTools: prompt.includePastTools === true,
    includeReasoning: prompt.reasoning?.include !== false,
    acceptsDetails,
  }
}

const storeResponse = Effect.fnUntraced(function* (side: SideScope, thread: ThreadScope, response: ModelResponse) {
  const { toolContext, turn, write } = side
  const { run, record, observe } = thread
  const calls = responseCalls(response)
  const { message: assistant, seq } = yield* commitMessage(write, responseMessage(turn, response, calls))
  yield* record("persist-response", `${assistant.id}, ${calls.length} tool calls`)
  yield* observe({ type: "message", message: assistant })
  if (calls.length === 0) {
    yield* record("tools", "none")
    yield* record("persist-results", "none")
  }
  const results: Array<ToolResult> = []
  for (const call of calls) {
    // A call after a stop request never runs. It still gets a result, so that the next request is valid.
    const skipped = run.stopAtBoundary()
    yield* record("tools", `${call.name} ${call.id}${skipped ? " not run" : ""}`)
    results.push(
      yield* completeCall(side, thread, seq, call, runToolCall({ ...toolContext, callerMessage: assistant }, call)),
    )
  }
  return { calls, results }
})

export const promptStep = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
) {
  const { turn, provider, streamed } = side
  const { run, counter, record } = thread
  // Concurrent direct calls share slots with the outer loop. A rejected request
  // releases its reservation, and an accepted response counts before its tools run.
  if (run.steps + counter.inFlight >= (options.stepCap ?? 1000)) return "max_total_steps" as const
  counter.inFlight++
  const response = yield* Effect.gen(function* () {
    const request = yield* assembleRequest(side, thread)
    if (!request) return undefined
    const completed = yield* callModel(
      {
        provider,
        retries: options.retries ?? 2,
        calls: thread.modelCalls,
        pending: thread.pending,
        scope: side.toolContext.scope,
        step: counter.step,
        stopped: () => run.stopAtBoundary() !== undefined,
        waitForStop: run.waitForStop,
        record: (detail: string) => record("call", detail),
        toolChoice: turn.prompt.value.toolChoice,
        ...(streamed && { streamed }),
      },
      request,
    )
    if (completed) run.recordStep(turn.side)
    return completed
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        counter.inFlight--
      }),
    ),
  )
  if (!response) return undefined
  return { response, ...(yield* storeResponse(side, thread, response)) }
})
