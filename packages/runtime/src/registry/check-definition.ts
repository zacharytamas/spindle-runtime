import {
  isHandler,
  parseQualifiedName,
  RESERVED_RELATIONSHIP_NAMES,
  validateAgentDefinition,
} from "@standardagents/spec"
import { Predicate } from "effect"
import { ZodObject } from "zod"
import { issue, namespaceOf } from "#runtime/registry/definition.ts"
import type { Definition, Issue, Kind } from "#runtime/registry/definition.ts"
import type { Resolution } from "#runtime/registry/resolve.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { describeCause, everyIndex, someIndex } from "#runtime/untrusted.ts"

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

const RELATIONSHIP_ONLY_KEYS = new Set([
  "agent",
  "as",
  "maxInstances",
  "immediate",
  "blocking",
  "parentCommunication",
  "scopedEnv",
  "initAgentNameProperty",
  "optional",
  "hidden",
  "resumable",
  "receives_messages",
])

const HUMAN_SIDE_KEYS = new Set(["human", "label"])

const REPORTED_BY_SPEC_PACKAGE = new Set([
  "subagents",
  "stopOnResponse",
  "stopTool",
  "stopToolResponseProperty",
  "maxSteps",
  "sessionStop",
  "sessionFail",
  "sessionStatus",
])

const SNAKE_CASE = /^[a-z][a-z0-9_]*$/u

type Shape = Record<string, unknown>

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value !== ""

const isOneOf = (allowed: readonly string[], value: unknown) => typeof value === "string" && allowed.includes(value)

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && everyIndex(value, (item) => typeof item === "string")

const hasName = <K extends string>(object: Shape, key: K): object is Shape & Record<K, string> =>
  isNonEmptyString(object[key])

const backingOf = (side: Shape) => {
  const present = (["human", "prompt", "handler"] as const).filter((key) => side[key] !== undefined)
  return present.length === 1 ? present[0] : undefined
}

export interface Edge {
  readonly target: Definition
  readonly path: string
}

export const site = (registry: Registry["Service"], issues: Issue[], definition: Definition) => {
  const report = (code: Issue["code"], path: string, message: string, severity: Issue["severity"] = "error"): void => {
    const location =
      definition.path && path && !path.startsWith("[") ? `${definition.path}.${path}` : definition.path + path
    issues.push(issue(code, definition.file, location, message, severity))
  }
  const from = namespaceOf(definition)
  const resolve = (kind: Kind, name: string) => registry.resolve(kind, name, from)
  const describe = (kind: Kind, name: string, resolution: Resolution) =>
    resolution._tag === "Hidden"
      ? `${kind} ${name} is internal to package ${resolution.definition.package?.signature.packageId}, so ${definition.kind} ${definition.qualifiedName} cannot see it`
      : `${kind} ${name} is not defined`
  const snakeCase = () => {
    if (!SNAKE_CASE.test(definition.name)) {
      report(
        "definition_name_not_snake_case",
        "",
        `${definition.kind} name ${definition.name} should use snake_case`,
        "warning",
      )
    }
  }
  const hookList = (field: string, value: unknown) => {
    if (value === undefined) {
      return
    }
    if (!isStringArray(value)) {
      return report("hook_undefined", field, `${field} must be an array of hook ids`)
    }
    for (const [index, id] of value.entries()) {
      const resolution = resolve("hook", id)
      if (resolution._tag === "Found") {
        continue
      }
      if (resolve("handler", id)._tag === "Found") {
        report(
          "hook_reference_is_handler",
          `${field}[${index}]`,
          `${field} names handler ${id}. A handler backs an agent side and cannot be used as a hook.`,
        )
      } else {
        report("hook_undefined", `${field}[${index}]`, describe("hook", id, resolution))
      }
    }
  }
  // The diagnostic reads the authored name again only when lookup fails. It can be a getter.
  const reference = (kind: Kind, read: () => string, code: Issue["code"], path: string, suffix = "") => {
    const found = resolve(kind, read())
    if (found._tag === "Found") {
      return found.definition
    }
    report(code, path, describe(kind, read(), found) + suffix)
  }
  const tool = (name: string, search: "first" | "all", source = from): Resolution => {
    let match: Resolution = { _tag: "Missing" }
    for (const kind of ["tool", "prompt", "agent"] as const) {
      const result = registry.resolve(kind, name, source)
      if (match._tag === "Missing" || (match._tag === "Hidden" && result._tag === "Found")) {
        match = result
      }
      if (match._tag === "Found" && search === "first") {
        break
      }
    }
    return match
  }
  const edgesTo = (targets: readonly (readonly [name: unknown, path: string])[]): readonly Edge[] =>
    targets.flatMap(([name, path]) => {
      if (!isNonEmptyString(name)) {
        return []
      }
      const resolution = registry.resolve(definition.kind, name, namespaceOf(definition))
      return resolution._tag === "Found" ? [{ target: resolution.definition, path }] : []
    })

  const hasPackage = (id: string) => someIndex(registry.packages, (pkg) => pkg.signature.packageId === id)
  // Rule 10: the provider tools the model and every fallback it reaches declare, each fallback resolved from the model
  // that lists it. Validation reads the definitions only and never builds a provider.
  const chainProviderTools = (model: Definition) => {
    const names = new Set<string>()
    const visited = new Set<string>()
    const stack = [model]
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const value: unknown = Object.hasOwn(next, "value") ? (next as { value: unknown }).value : undefined
      if (visited.has(next.qualifiedName) || !Predicate.isObject(value)) {
        continue
      }
      visited.add(next.qualifiedName)
      for (const name of isStringArray(value.providerTools) ? value.providerTools : []) {
        names.add(name)
      }
      for (const name of isStringArray(value.fallbacks) ? value.fallbacks : []) {
        const found = registry.resolve("model", name, namespaceOf(next))
        if (found._tag === "Found") {
          stack.push(found.definition)
        }
      }
    }
    return names
  }
  return {
    definition,
    chainProviderTools,
    report,
    resolve,
    reference,
    tool,
    describe,
    snakeCase,
    hookList,
    edgesTo,
    hasPackage,
  }
}

type Site = ReturnType<typeof site>

const entryToolName = (entry: unknown) => {
  if (typeof entry === "string") {
    return entry
  }
  return Predicate.isObject(entry) ? entry.name : undefined
}

const toolNames = (prompt: unknown): string[] =>
  Predicate.isObject(prompt) && Array.isArray(prompt.tools)
    ? prompt.tools.flatMap((entry) => {
        const name = entryToolName(entry)
        return typeof name === "string" ? [parseQualifiedName(name)[1]] : []
      })
    : []

const checkRelationshipOptions = (at: Site, relationship: Shape, path: string) => {
  const invalid = (key: string, expected: string) =>
    at.report("subagent_relationship_invalid", `${path}.${key}`, `${key} must be ${expected}`)
  for (const key of [
    "description",
    "initUserMessageProperty",
    "initAttachmentsProperty",
    "initAgentNameProperty",
    "optional",
  ]) {
    if (relationship[key] !== undefined && typeof relationship[key] !== "string") {
      invalid(key, "a string")
    }
  }
  for (const key of ["blocking", "hidden"]) {
    if (relationship[key] !== undefined && typeof relationship[key] !== "boolean") {
      invalid(key, "a boolean")
    }
  }
  if (
    relationship.parentCommunication !== undefined &&
    !isOneOf(["implicit", "explicit"], relationship.parentCommunication)
  ) {
    invalid("parentCommunication", "implicit or explicit")
  }
  if (relationship.scopedEnv !== undefined && !isStringArray(relationship.scopedEnv)) {
    invalid("scopedEnv", "an array of strings")
  }
  const { immediate } = relationship
  if (immediate === undefined || typeof immediate === "boolean") {
    return
  }
  if (!Predicate.isObject(immediate)) {
    return invalid("immediate", "a boolean or an object")
  }
  for (const key of ["nameEnv", "descriptionEnv"]) {
    if (immediate[key] !== undefined && typeof immediate[key] !== "string") {
      invalid(`immediate.${key}`, "a string")
    }
  }
  if (immediate.scopedEnv !== undefined && !isStringArray(immediate.scopedEnv)) {
    invalid("immediate.scopedEnv", "an array of strings")
  }
}

const checkHandoffSurface = (at: Site, agent: Shape, sideKey: string, prompt: Definition) => {
  if (!Predicate.isObject(prompt.value) || !Array.isArray(prompt.value.tools)) {
    return
  }
  const peerKey = sideKey === "sideA" ? "sideB" : "sideA"
  const peer = agent[peerKey]
  for (const entry of prompt.value.tools) {
    const name = typeof entry === "string" ? entry : entry?.name
    if (typeof name !== "string") {
      continue
    }
    const match = at.tool(name, "first", namespaceOf(prompt))
    if (match._tag !== "Found" || match.definition.kind !== "agent" || !Predicate.isObject(match.definition.value)) {
      continue
    }
    const target = match.definition.value[peerKey]
    if (!(Predicate.isObject(peer) && peer.human === true && Predicate.isObject(target) && target.human === true)) {
      at.report("agent_side_invalid", `${sideKey}.prompt`, `Handoff to ${name} requires a matching human side`)
    }
  }
}

const checkSideOptions = (at: Site, side: Shape, sideKey: string, backing: ReturnType<typeof backingOf>) => {
  if (side.label !== undefined && typeof side.label !== "string") {
    at.report("agent_side_invalid", `${sideKey}.label`, "label must be a string")
  }
  if (backing === "prompt") {
    if (side.stopOnResponse !== undefined && typeof side.stopOnResponse !== "boolean") {
      at.report("agent_side_invalid", `${sideKey}.stopOnResponse`, "stopOnResponse must be a boolean")
    }
    if (typeof side.stopTool === "string") {
      const [packageId] = parseQualifiedName(side.stopTool)
      if (packageId !== null && !at.hasPackage(packageId)) {
        at.report(
          "agent_stop_tool_missing",
          `${sideKey}.stopTool`,
          `stopTool names a tool in missing package ${packageId}`,
        )
      }
    }
    for (const key of ["sessionStop", "sessionFail", "sessionStatus"]) {
      const binding = side[key]
      if (!Predicate.isObject(binding) || typeof binding.name !== "string") {
        continue
      }
      const [pkg] = parseQualifiedName(binding.name)
      if (pkg && !at.hasPackage(pkg)) {
        at.report("agent_stop_tool_missing", `${sideKey}.${key}`, `${key} names a tool in missing package ${pkg}`)
      }
    }
  } else if (backing === "human") {
    for (const key of Object.keys(side)) {
      if (HUMAN_SIDE_KEYS.has(key) || REPORTED_BY_SPEC_PACKAGE.has(key)) {
        continue
      }
      at.report(
        "agent_side_option_invalid_for_backing",
        `${sideKey}.${key}`,
        `'${key}' is not legal on a human-backed side. A human side takes only human and label.`,
      )
    }
  }
}

const checkSideSubagents = (
  at: Site,
  side: Shape,
  sideKey: string,
  backing: ReturnType<typeof backingOf>,
  toolsOfSide: readonly string[],
) => {
  if (backing === "human" || !Array.isArray(side.subagents)) {
    return
  }
  for (const [index, relationship] of side.subagents.entries()) {
    if (!Predicate.isObject(relationship) || !hasName(relationship, "agent")) {
      continue
    }
    const path = `${sideKey}.subagents[${index}]`
    checkRelationshipOptions(at, relationship, path)
    at.reference("agent", () => relationship.agent, "subagent_agent_undefined", `${path}.agent`)
    if (isNonEmptyString(relationship.as) && relationship.as.includes("/")) {
      at.report(
        "subagent_relationship_invalid",
        `${path}.as`,
        `Relationship name ${relationship.as} contains a slash. A relationship name is a tool name and cannot contain one.`,
      )
    }
    const name = isNonEmptyString(relationship.as) ? relationship.as : parseQualifiedName(relationship.agent)[1]
    if (toolsOfSide.includes(name)) {
      at.report(
        "subagent_relationship_tool_collision",
        `${path}.as`,
        `Relationship name ${name} collides with a tool of the same name in the prompt of ${sideKey}. Choose another 'as' name.`,
      )
    }
  }
}

const checkAgentSide = (at: Site, agent: Shape, sideKey: string) => {
  const side = agent[sideKey]
  if (!Predicate.isObject(side)) {
    return
  }
  const backing = backingOf(side)
  checkSideOptions(at, side, sideKey, backing)
  let toolsOfSide: string[] = []
  if (backing === "prompt" && hasName(side, "prompt")) {
    const prompt = at.reference("prompt", () => side.prompt, "agent_prompt_undefined", `${sideKey}.prompt`)
    toolsOfSide = toolNames(prompt?.value)
    if (prompt) {
      checkHandoffSurface(at, agent, sideKey, prompt)
    }
  }
  if (backing === "handler" && hasName(side, "handler")) {
    at.reference("handler", () => side.handler, "agent_handler_undefined", `${sideKey}.handler`)
  }
  checkSideSubagents(at, side, sideKey, backing, toolsOfSide)
}

const checkAgent = (at: Site, agent: unknown) => {
  for (const finding of validateAgentDefinition(agent)) {
    at.report(finding.code, finding.path, finding.message, finding.severity)
  }
  if (!Predicate.isObject(agent)) {
    return
  }
  if (agent.maxSessionTurns === null) {
    at.report("agent_max_session_turns_invalid", "maxSessionTurns", "maxSessionTurns must be a positive number")
  }
  at.snakeCase()
  for (const sideKey of ["sideA", "sideB"]) {
    checkAgentSide(at, agent, sideKey)
  }
  checkAgentHooks(at, agent)
  return immediateEdges(at, agent)
}

// Rule 64 and R4: every immediate relationship of both sides is an edge for the cycle check, optional and hidden ones
// included, resolved in the agent's namespace.
const immediateEdges = (at: Site, agent: Shape) =>
  at.edgesTo(
    ["sideA", "sideB"].flatMap((sideKey) => {
      const side = agent[sideKey]
      if (!Predicate.isObject(side) || side.human === true || !Array.isArray(side.subagents)) {
        return []
      }
      return [...(side.subagents as unknown[])].flatMap((relationship, index) =>
        Predicate.isObject(relationship) && relationship.immediate !== undefined && relationship.immediate !== false
          ? [[relationship.agent, `${sideKey}.subagents[${index}].agent`] as const]
          : [],
      )
    }),
  )

const checkAgentHooks = (at: Site, agent: Shape) => {
  at.hookList("hooks", agent.hooks)
  // validateAgentDefinition reports two equal spellings, so this check reports only another spelling of one hook.
  const spellings = new Map<Definition, string>()
  const required: unknown = agent.parentHooks
  if (Array.isArray(required)) {
    for (const [index, requirement] of [...(required as unknown[])].entries()) {
      // validateAgentDefinition uses forEach, which skips a missing element, so this check reports it.
      if (!(index in required)) {
        at.report("agent_parent_hooks_invalid", `parentHooks[${index}]`, "parentHooks entries must be objects")
        continue
      }
      if (!Predicate.isObject(requirement) || !hasName(requirement, "hook")) {
        continue
      }
      const target = at.reference(
        "hook",
        () => requirement.hook,
        "hook_undefined",
        `parentHooks[${index}].hook`,
        ". A required parent hook must be defined in the agent's own namespace.",
      )
      if (!target) {
        continue
      }
      const earlier = spellings.get(target)
      if (earlier === undefined) {
        spellings.set(target, requirement.hook)
      } else if (earlier !== requirement.hook) {
        at.report(
          "agent_parent_hooks_invalid",
          `parentHooks[${index}].hook`,
          `parentHooks names hook ${earlier} again as ${requirement.hook}`,
        )
      }
    }
  }
}

const checkPromptContent = (at: Site, prompt: Shape) => {
  if (Array.isArray(prompt.prompt)) {
    for (const [index, part] of (prompt.prompt as unknown[]).entries()) {
      const path = `prompt[${index}]`
      const valid =
        Predicate.isObject(part) &&
        ((part.type === "text" && typeof part.content === "string") ||
          (part.type === "include" && hasName(part, "prompt")) ||
          (part.type === "env" && isNonEmptyString(part.property)))
      if (!valid) {
        at.report(
          "prompt_content_invalid",
          path,
          `${path} must be a text part with content, an include part with prompt, or an env part with property`,
        )
        continue
      }
      if (part.type !== "include" || !hasName(part, "prompt")) {
        continue
      }
      at.reference("prompt", () => part.prompt, "prompt_include_undefined", `${path}.prompt`)
    }
  } else if (typeof prompt.prompt !== "string") {
    at.report("prompt_content_invalid", "prompt", "prompt must be a string or an array of prompt parts")
  }
}

const checkPromptOptions = (at: Site, prompt: Shape) => {
  if (prompt.requiredSchema !== undefined && !(prompt.requiredSchema instanceof ZodObject)) {
    at.report("prompt_content_invalid", "requiredSchema", "requiredSchema must be a Zod object schema")
  }
  if (prompt.includeChat !== undefined && typeof prompt.includeChat !== "boolean") {
    at.report("prompt_content_invalid", "includeChat", "includeChat must be a boolean")
  }
  if (prompt.toolChoice !== undefined && !isOneOf(["auto", "none", "required"], prompt.toolChoice)) {
    at.report("prompt_tool_choice_invalid", "toolChoice", "toolChoice must be one of auto, none, or required")
  }
  if (prompt.reasoning !== undefined) {
    const level = Predicate.isObject(prompt.reasoning) ? prompt.reasoning.level : undefined
    if (
      !Predicate.isObject(prompt.reasoning) ||
      (level !== undefined && !(typeof level === "number" && level >= 0 && level <= 100))
    ) {
      at.report("prompt_reasoning_level_invalid", "reasoning.level", "reasoning.level must be a number from 0 to 100")
    }
  }
  const threshold = prompt.recentImageThreshold
  if (threshold !== undefined && !(typeof threshold === "number" && Number.isInteger(threshold) && threshold > 0)) {
    at.report(
      "prompt_recent_image_threshold_invalid",
      "recentImageThreshold",
      "recentImageThreshold must be a positive integer",
    )
  }
}

const checkPromptTools = (at: Site, prompt: Shape, model: Definition | undefined) => {
  const providerTools = model === undefined ? new Set<string>() : at.chainProviderTools(model)
  if (prompt.tools !== undefined && !Array.isArray(prompt.tools)) {
    at.report("prompt_tool_undefined", "tools", "tools must be an array")
  }
  if (Array.isArray(prompt.tools)) {
    for (const [index, entry] of (prompt.tools as unknown[]).entries()) {
      const path = `tools[${index}]`
      if (Predicate.isObject(entry)) {
        const keys = Object.keys(entry).filter((key) => RELATIONSHIP_ONLY_KEYS.has(key))
        if (keys.length > 0) {
          at.report(
            "prompt_tool_subagent_relationship",
            path,
            `${path} configures a subagent relationship (${keys.join(", ")}). Declare relationships in the subagents array of the agent side that owns them.`,
          )
          continue
        }
      }
      const name = entryToolName(entry)
      if (!isNonEmptyString(name)) {
        at.report("prompt_tool_undefined", path, `${path} must be a tool name or an object with a name`)
        continue
      }
      if ((RESERVED_RELATIONSHIP_NAMES as readonly string[]).includes(parseQualifiedName(name)[1])) {
        at.report(
          "tool_name_reserved",
          path,
          `${path} names ${name}, which is reserved for the injected lifecycle tools (${RESERVED_RELATIONSHIP_NAMES.join(", ")})`,
        )
        continue
      }
      const tool = at.tool(name, "first")
      if (tool._tag === "Found") {
        const target = tool.definition.value
        if (tool.definition.kind === "agent" && Predicate.isObject(target) && target.exposeAsTool !== true) {
          at.report(
            "prompt_tool_agent_not_exposed",
            path,
            `${path} names agent ${name}, which does not set exposeAsTool: true`,
          )
        }
        continue
      }
      if (providerTools.has(name)) {
        continue
      }
      if (at.resolve("handler", name)._tag === "Found") {
        at.report(
          "prompt_tool_is_handler",
          path,
          `${path} names handler ${name}. A handler backs an agent side and cannot be a prompt tool.`,
        )
        continue
      }
      at.report("prompt_tool_undefined", path, at.describe("tool", name, tool))
    }
  }
}

const checkPrompt = (at: Site, prompt: unknown) => {
  if (!Predicate.isObject(prompt)) {
    return at.report("prompt_content_invalid", "", "A prompt definition must be an object")
  }
  if (!isNonEmptyString(prompt.name)) {
    at.report("prompt_name_missing", "name", "name must be a non-empty string")
  }
  at.snakeCase()
  if (!isNonEmptyString(prompt.toolDescription)) {
    at.report("prompt_tool_description_missing", "toolDescription", "toolDescription must be a non-empty string")
  }
  let model: Definition | undefined
  if (hasName(prompt, "model")) {
    model = at.reference("model", () => prompt.model, "prompt_model_undefined", "model")
  } else {
    at.report("prompt_model_undefined", "model", "model must name a defined model")
  }
  checkPromptContent(at, prompt)
  checkPromptOptions(at, prompt)
  checkPromptTools(at, prompt, model)
  at.hookList("hooks", prompt.hooks)
  if (!Predicate.isObject(prompt)) {
    return
  }
  return at.edgesTo(
    Array.isArray(prompt.prompt)
      ? prompt.prompt.map(
          (part: unknown, i) =>
            [
              Predicate.isObject(part) && part.type === "include" ? part.prompt : undefined,
              `prompt[${i}].prompt`,
            ] as const,
        )
      : [],
  )
}

const checkCapabilities = (at: Site, capabilities: unknown) => {
  if (capabilities === undefined) {
    return
  }
  const invalid = (field: string, expected: string) =>
    at.report("model_property_invalid", `capabilities.${field}`, `${field} must be ${expected}`)
  if (!Predicate.isObject(capabilities)) {
    return at.report("model_property_invalid", "capabilities", "capabilities must be an object")
  }
  for (const field of ["supportsImages", "supportsToolCalls", "supportsStreaming", "supportsJsonMode"]) {
    if (capabilities[field] !== undefined && typeof capabilities[field] !== "boolean") {
      invalid(field, "a boolean")
    }
  }
  for (const field of ["maxContextTokens", "maxOutputTokens"]) {
    if (capabilities[field] !== undefined && typeof capabilities[field] !== "number") {
      invalid(field, "a number")
    }
  }
  const levels = capabilities.reasoningLevels
  if (levels === undefined) {
    return
  }
  if (!Predicate.isObject(levels)) {
    return invalid("reasoningLevels", "an object of reasoning levels")
  }
  for (const [level, value] of Object.entries(levels)) {
    if (level.trim() === "" || !Number.isFinite(Number(level))) {
      invalid(`reasoningLevels.${level}`, "keyed by a number")
    } else if (typeof value !== "string" && value !== null) {
      invalid(`reasoningLevels.${level}`, "a string or null")
    }
  }
}

const checkModelFallbacks = (at: Site, fallbacks: unknown) => {
  if (!isStringArray(fallbacks)) {
    return
  }
  for (const [index, name] of fallbacks.entries()) {
    const target = at.reference("model", () => name, "model_fallback_undefined", `fallbacks[${index}]`)
    if (target === at.definition) {
      at.report(
        "model_fallback_self",
        `fallbacks[${index}]`,
        `fallbacks names model ${name} itself. A fallback must name another model.`,
      )
    }
  }
}

const checkModelProviderOptions = (at: Site, model: Shape) => {
  if (model.providerOptions === undefined) {
    return
  }
  const schema =
    typeof model.provider === "function" ? (model.provider as { providerOptions?: unknown }).providerOptions : undefined
  // The provider's schema decides the type of providerOptions, which may be a scalar. Without one, it is an object.
  if (Predicate.isObject(schema) && typeof schema.safeParse === "function") {
    const parsed: unknown = schema.safeParse(model.providerOptions)
    if (Predicate.isObject(parsed) && parsed.success === false) {
      at.report(
        "model_provider_options_invalid",
        "providerOptions",
        `providerOptions do not match the provider's schema: ${describeCause(parsed.error)}`,
      )
    }
  } else if (!Predicate.isObject(model.providerOptions)) {
    at.report("model_property_invalid", "providerOptions", "providerOptions must be an object")
  }
}

const checkModel = (at: Site, model: unknown) => {
  if (!Predicate.isObject(model)) {
    return at.report("model_property_invalid", "", "A model definition must be an object")
  }
  if (!isNonEmptyString(model.name) || /\s/u.test(model.name)) {
    at.report("model_name_invalid", "name", "name must be a non-empty string without spaces")
  }
  if (typeof model.provider !== "function") {
    at.report("model_provider_invalid", "provider", "provider must be a provider factory function")
  }
  if (!isNonEmptyString(model.model)) {
    at.report("model_id_missing", "model", "model must be a non-empty string")
  }
  for (const field of ["inputPrice", "outputPrice", "cachedPrice"]) {
    const price = model[field]
    if (price !== undefined && !(typeof price === "number" && price >= 0)) {
      at.report("model_property_invalid", field, `${field} must be a non-negative number`)
    }
  }
  for (const field of ["includedProviders", "providerTools", "fallbacks"]) {
    if (model[field] !== undefined && !isStringArray(model[field])) {
      at.report("model_property_invalid", field, `${field} must be an array of strings`)
    }
  }
  checkCapabilities(at, model.capabilities)
  checkModelFallbacks(at, model.fallbacks)
  checkModelProviderOptions(at, model)
  return at.edgesTo(
    isStringArray(model.fallbacks) ? model.fallbacks.map((name, i) => [name, `fallbacks[${i}]`] as const) : [],
  )
}

const checkTool = (at: Site, tool: unknown) => {
  at.snakeCase()
  if ((RESERVED_RELATIONSHIP_NAMES as readonly string[]).includes(at.definition.name)) {
    at.report(
      "tool_name_reserved",
      "",
      `Tool name ${at.definition.name} is reserved for the injected lifecycle tools (${RESERVED_RELATIONSHIP_NAMES.join(", ")})`,
    )
  }
  if (!Predicate.isObject(tool)) {
    return at.report("tool_invalid", "", "A tool definition must be an object from defineTool()")
  }
  if (typeof tool.execute !== "function") {
    at.report("tool_invalid", "execute", "execute must be a function")
  }
  if (typeof tool.description !== "string") {
    at.report("tool_invalid", "description", "description must be a string")
  }
  if (Predicate.isNotNullish(tool.args) && !(tool.args instanceof ZodObject)) {
    at.report("tool_invalid", "args", "args must be a Zod object schema or null")
  }
  if (tool.uses === undefined || tool.uses === null) {
    return
  }
  if (!isStringArray(tool.uses)) {
    return at.report("tool_invalid", "uses", "uses must be an array of names")
  }
  for (const [index, name] of tool.uses.entries()) {
    const target = at.tool(name, "all")
    if (target._tag !== "Found") {
      at.report("tool_uses_undefined", `uses[${index}]`, at.describe("tool", name, target))
    }
  }
}

const checkHook = (at: Site, hook: unknown) => {
  if (!Predicate.isObject(hook)) {
    return at.report("hook_type_invalid", "", "A hook definition must be an object from defineHook()")
  }
  if (!isOneOf(THREAD_HOOKS, hook.hook)) {
    at.report("hook_type_invalid", "hook", `hook must be one of ${THREAD_HOOKS.join(", ")}`)
  }
  if (!isNonEmptyString(hook.id) || !SNAKE_CASE.test(hook.id)) {
    at.report("hook_id_invalid", "id", "id must be a snake_case string")
  }
  if (typeof hook.execute !== "function") {
    at.report("hook_execute_missing", "execute", "execute must be a function")
  }
}

const checkHandler = (at: Site, handler: unknown) => {
  if (!Predicate.isObject(handler)) {
    return at.report("handler_invalid", "", "A handler definition must be an object from defineHandler()")
  }
  if (typeof handler.execute !== "function") {
    at.report("handler_invalid", "execute", "execute must be a function")
  } else if (!isHandler(handler)) {
    at.report("handler_invalid", "", "A handler definition must be branded by defineHandler()")
  }
  if (handler.description !== undefined && typeof handler.description !== "string") {
    at.report("handler_invalid", "description", "description must be a string")
  }
}

const checkEffect = (at: Site, effect: unknown) => {
  at.snakeCase()
  const valid =
    Array.isArray(effect) && effect.length === 3 && typeof effect[0] === "string" && typeof effect[2] === "function"
  if (!valid) {
    at.report(
      "effect_invalid",
      "",
      "An effect must be the [description, args, handler] tuple that defineEffect() returns",
    )
  } else if (effect[1] !== null && !(effect[1] instanceof ZodObject)) {
    at.report("effect_invalid", "[1]", "Effect arguments must be a Zod object schema or null")
  }
}

export const checks = {
  agent: checkAgent,
  prompt: checkPrompt,
  tool: checkTool,
  model: checkModel,
  hook: checkHook,
  handler: checkHandler,
  effect: checkEffect,
} satisfies Record<Kind, (at: Site, value: unknown) => unknown>
