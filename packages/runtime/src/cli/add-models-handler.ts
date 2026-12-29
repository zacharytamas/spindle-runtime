import { Effect, Predicate } from "effect"
import { isDeclaredModel } from "#runtime/execution/turn.ts"
import { builtinName, routeKey } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { namespaceOf } from "#runtime/registry/definition.ts"
import type { Definition, Package } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"

export type RoutedModel = Pick<Route, "provider" | "model">

const namesIn = (entries: unknown, field: string) =>
  Array.isArray(entries)
    ? entries.flatMap((entry: unknown) => {
        const name = Predicate.isObject(entry) ? entry[field] : entry
        return typeof name === "string" ? [name] : []
      })
    : []

const referencedNames = ({ value }: Definition) => {
  if (!Predicate.isObject(value)) {
    return []
  }
  const sides = [value.sideA, value.sideB].filter(Predicate.isObject)
  return [
    ...sides.flatMap((side) => namesIn(side.subagents, "agent")),
    ...namesIn(value.tools, "name"),
    ...namesIn(value.uses, "name"),
  ]
}

// The built-in models of a package and of the packages whose agents it uses. Another package can offer it only agents.
export const modelsOf = Effect.fnUntraced(function* (start: Package) {
  const { definitions, resolve } = yield* Registry
  const models = new Map<string, RoutedModel>()
  const packages = new Set([start])
  // A set also visits what is added to it during the loop.
  for (const current of packages) {
    for (const definition of definitions.filter((item) => item.package === current)) {
      if (isDeclaredModel(definition) && typeof definition.value.model === "string") {
        const provider = builtinName(definition.value.provider)
        if (provider !== undefined) {
          models.set(routeKey(provider, definition.value.model), { provider, model: definition.value.model })
        }
      }
      for (const name of referencedNames(definition)) {
        const found = resolve("agent", name, namespaceOf(definition))
        if (found._tag === "Found" && found.definition.package !== undefined) {
          packages.add(found.definition.package)
        }
      }
    }
  }
  return models
})
