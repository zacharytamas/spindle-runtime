import type { ModelDefinition, PromptDefinition, PromptToolConfig } from "@standardagents/spec"
import { Effect } from "effect"
import { resolveConfig } from "../providers/config.ts"
import { Registry } from "../registry/Registry.ts"
import { instanceEnv, learnRecord, newSecrets, registerVariables, type Secrets } from "./env.ts"
import {
  type Callable,
  handoffPrompt,
  isAgentTool,
  isFunctionTool,
  type Loaded,
  lookup,
  lookupCallable,
} from "./turn.ts"

// Redaction follows values across owners. Interpolation and envType still use the active owner's declarations.
export const learnRegistrySecrets = Effect.fnUntraced(function* (secrets: Secrets) {
  const { definitions } = yield* Registry
  const models = new Map<Loaded<ModelDefinition>, Set<string>>()
  const prompts = new Map<Loaded<PromptDefinition>, Secrets>()
  const entries: Array<{ owner: Secrets; tool: Callable | undefined; env: NonNullable<PromptToolConfig["env"]> }> = []
  const instanceNames = new Set<string>()
  const readInstance = (name: string) => Effect.orElseSucceed(instanceEnv(name), () => undefined)
  for (const definition of definitions) {
    if (definition.kind === "model") {
      const model = definition as Loaded<ModelDefinition>
      if (!model.value?.provider) continue
      const local = newSecrets(secrets.values)
      yield* resolveConfig(model, local, readInstance)
      models.set(model, local.names)
      for (const name of local.names) secrets.registryNames.add(name)
    } else if (definition.kind === "tool" && isFunctionTool(definition)) {
      for (const variable of definition.value.variables ?? []) {
        instanceNames.add(variable.name)
        if (variable.type === "secret") secrets.registryNames.add(variable.name)
      }
    }
  }
  for (const definition of definitions) {
    if (definition.kind !== "prompt") continue
    const prompt = definition as Loaded<PromptDefinition>
    if (!prompt.value) continue
    const local = newSecrets(secrets.values)
    prompts.set(prompt, local)
    const model = typeof prompt.value.model === "string" && (yield* lookup("model", prompt.value.model, prompt))
    if (model) for (const name of models.get(model) ?? []) local.names.add(name)
    registerVariables(local, prompt.value.variables ?? [])
    for (const entry of prompt.value.tools ?? []) {
      const name = typeof entry === "string" ? entry : entry?.name
      if (typeof name !== "string") continue
      const tool = yield* lookupCallable(name, prompt)
      if (isFunctionTool(tool)) registerVariables(local, tool.value.variables ?? [])
      if (typeof entry === "object" && "env" in entry && entry.env) entries.push({ owner: local, tool, env: entry.env })
    }
    learnRecord(local, "prompt", prompt.value.env)
    for (const name of local.names) secrets.registryNames.add(name)
    for (const name of local.declaredText) instanceNames.add(name)
  }
  for (const definition of definitions) {
    if (!isAgentTool(definition) || !definition.value?.env) continue
    const local = newSecrets(secrets.values)
    for (const side of [definition.value.sideA, definition.value.sideB]) {
      const prompt = side?.prompt && (yield* lookup("prompt", side.prompt, definition))
      const scope = prompt && prompts.get(prompt)
      if (!scope) continue
      for (const name of scope.names) local.names.add(name)
      for (const name of scope.declaredText) local.agentText.add(name)
    }
    learnRecord(local, "agent", definition.value.env)
  }
  for (const { owner, tool, env } of entries) {
    const target = tool && isAgentTool(tool) ? yield* handoffPrompt(tool) : tool
    const scope = isFunctionTool(target) ? owner : target && prompts.get(target)
    learnRecord(scope || newSecrets(secrets.values), "toolEntry", env)
  }
  for (const name of secrets.registryNames) instanceNames.add(name)
  for (const name of instanceNames) {
    const value = yield* readInstance(name)
    if (value !== undefined) secrets.values.add(value)
  }
})
