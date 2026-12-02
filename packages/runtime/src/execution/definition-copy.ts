import { Effect, Predicate } from "effect"
import { isPlain } from "#runtime/execution/redact.ts"
import { isFunctionTool, type Loaded, lookup } from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"

// Design note rule C4 and review findings 3 and 5: a copy of a definition's plain data, read through property
// descriptors, so no accessor an author defined runs. An accessor is left out. A function, or an object that is not
// plain data such as a schema, is kept as it is, because classification reads none of its members.
// shortcut: a proxy's descriptor and prototype traps still run, upgrade when the registry rejects proxied definitions.
export const inert = (value: unknown, copies = new WeakMap<object, unknown>()): unknown => {
  if (!Predicate.isObject(value) || typeof value === "function" || !isPlain(value)) return value
  const known = copies.get(value)
  if (known !== undefined) return known
  const copy: Record<PropertyKey, unknown> = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))
  copies.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
    if (descriptor !== undefined && "value" in descriptor) copy[key] = inert(descriptor.value, copies)
  }
  return copy
}

export const inertLoaded = <A>(definition: Loaded<A>): Loaded<A> => ({
  ...definition,
  value: inert(definition.value) as A,
})

// The callable a name resolves to, found as lookupCallable finds it, as an inert copy.
export const inertCallable = Effect.fnUntraced(function* (name: string, from: Definition) {
  const tool = yield* lookup("tool", name, from)
  const copy = tool && inertLoaded(tool)
  if (isFunctionTool(copy)) return copy
  const prompt = yield* lookup("prompt", name, from)
  if (prompt) return inertLoaded(prompt)
  const agent = yield* lookup("agent", name, from)
  return agent && inertLoaded(agent)
})
