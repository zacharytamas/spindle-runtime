import type { PackedMeta } from "@standardagents/spec"

// The packed entry point from the Standard Agent packaging format. Each loader imports the same definition file that
// Spindle loads from agents/ in a checkout, so both ways of running the reviewer share one definition.
export const agents = {
  code_reviewer: async () => (await import("#code-reviewer/agents/agents/code_reviewer.ts")).default,
}

export const prompts = {
  code_reviewer: async () => (await import("#code-reviewer/agents/prompts/code_reviewer.ts")).default,
}

export const models = {
  code_reviewer: async () => (await import("#code-reviewer/agents/models/code_reviewer.ts")).default,
}

export const tools = {
  ask_host: async () => (await import("#code-reviewer/agents/tools/ask_host.ts")).default,
  file_history: async () => (await import("#code-reviewer/agents/tools/file_history.ts")).default,
  finish_review: async () => (await import("#code-reviewer/agents/tools/finish_review.ts")).default,
  follow_up: async () => (await import("#code-reviewer/agents/tools/follow_up.ts")).default,
  inspect_changes: async () => (await import("#code-reviewer/agents/tools/inspect_changes.ts")).default,
  load_methodology: async () => (await import("#code-reviewer/agents/tools/load_methodology.ts")).default,
  read_diff: async () => (await import("#code-reviewer/agents/tools/read_diff.ts")).default,
  read_file: async () => (await import("#code-reviewer/agents/tools/read_file.ts")).default,
  record_assessment: async () => (await import("#code-reviewer/agents/tools/record_assessment.ts")).default,
  search_code: async () => (await import("#code-reviewer/agents/tools/search_code.ts")).default,
  stop_review: async () => (await import("#code-reviewer/agents/tools/stop_review.ts")).default,
}

export const hooks = {}

export const handlers = {}

// scripts/build.ts replaces both names with literals. Run from source, neither is defined.
declare const __PACKAGE_VERSION__: string | undefined
declare const __PACKED_AT__: number | undefined

export const __meta: PackedMeta = {
  packageId: "standardagent-code-reviewer",
  version: typeof __PACKAGE_VERSION__ === "string" ? __PACKAGE_VERSION__ : "0.0.0",
  entryAgents: ["code_reviewer"],
  packedAt: typeof __PACKED_AT__ === "number" ? __PACKED_AT__ : 0,
}
