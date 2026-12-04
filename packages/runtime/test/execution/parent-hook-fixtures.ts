import {
  type AgentDefinition,
  defineAgent,
  defineHook,
  definePrompt,
  type HookExecutionSource,
  type ParentHookRequirement,
  type ThreadHookName,
} from "@standardagents/spec"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { type ExtendedSetup, makeLayer } from "#runtime/test/spindle-driver.ts"

export const need = (hook: string, stage?: ParentHookRequirement["stage"]): ParentHookRequirement => ({
  hook,
  reason: `Record ${hook} on the parent`,
  ...(stage && { stage }),
})
export const child = (name: string, parentHooks: ParentHookRequirement[] = [], config: Partial<AgentDefinition> = {}) =>
  defineAgent({
    name,
    exposeAsTool: true,
    toolDescription: `Run ${name}`,
    sideA: { prompt: "worker", stopOnResponse: true },
    sideB: { human: true },
    parentHooks,
    ...config,
  })
export const page = (name: string, extra: Partial<ReturnType<typeof definePrompt>> = {}) =>
  definePrompt({ name, model: "scripted", prompt: name, toolDescription: name, ...extra })
export const setup = (options: Partial<ExtendedSetup>) =>
  makeLayer({
    provider: new ScriptedProvider([{ text: "done" }]),
    side: { stopOnResponse: true },
    prompts: [page("worker")],
    ...options,
  })
export const sourceName = (s: HookExecutionSource) => (s.kind === "child" ? s.relationshipName : s.kind)
type RecordCall = (position: ThreadHookName, source: HookExecutionSource, detail?: string | null) => void

// Register the same definitions as base and child requirements so the trace distinguishes selection from execution.
const messageHooks = (record: RecordCall) => {
  return [
    defineHook({
      id: "system",
      hook: "after_system_message",
      execute: (_s, text, c) => {
        record("after_system_message", c.source)
        return text
      },
    }),
    defineHook({
      id: "filter",
      hook: "filter_messages",
      execute: async (_s, rows, c) => {
        record("filter_messages", c.source)
        return rows
      },
    }),
    defineHook({
      id: "history",
      hook: "prefilter_llm_history",
      execute: async (_s, rows, c) => {
        record("prefilter_llm_history", c.source)
        return rows
      },
    }),
    defineHook({
      id: "before",
      hook: "before_create_message",
      execute: async (_s, m, c) => {
        record("before_create_message", c.source, m.content)
        return m
      },
    }),
    defineHook({
      id: "after",
      hook: "after_create_message",
      execute: async (_s, m, c) => {
        record("after_create_message", c.source, m.content)
      },
    }),
    defineHook({
      id: "edit",
      hook: "before_update_message",
      execute: async (_s, _id, patch, c) => {
        record("before_update_message", c.source)
        return patch
      },
    }),
    defineHook({
      id: "edited",
      hook: "after_update_message",
      execute: async (_s, m, c) => {
        record("after_update_message", c.source, m.content)
      },
    }),
  ]
}

export function positionHooks(record: RecordCall) {
  return [
    ...messageHooks(record),
    defineHook({
      id: "start",
      hook: "tool_call_started",
      execute: async (_s, call, _p, c) => {
        record("tool_call_started", c.source, call.function.name)
      },
    }),
    defineHook({
      id: "success",
      hook: "after_tool_call_success",
      execute: async (_s, call, r, c) => {
        record("after_tool_call_success", c.source, call.function.name)
        return r
      },
    }),
    defineHook({
      id: "failure",
      hook: "after_tool_call_failure",
      execute: async (_s, call, r, c) => {
        record("after_tool_call_failure", c.source, call.function.name)
        return r
      },
    }),
    defineHook({
      id: "store",
      hook: "before_store_tool_result",
      execute: async (_s, call, r, c) => {
        record("before_store_tool_result", c.source, call.function.name)
        return r
      },
    }),
    defineHook({
      id: "done",
      hook: "tool_call_done",
      execute: async (_s, call, _r, c) => {
        record("tool_call_done", c.source, call.function.name)
      },
    }),
  ]
}
