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

// Review finding 5: an object that is not plain data, such as a schema, cannot be copied safely, so a definition read
// gets a view of it that refuses every change, and each object read through the view is a view too.
// shortcut: a property descriptor read through the view gives the original value, upgrade if a caller needs it.
const readOnly = (target: object, views: WeakMap<object, unknown>): unknown => {
  const known = views.get(target)
  if (known !== undefined) return known
  const view = new Proxy(target, {
    get: (object, key) => {
      const value: unknown = Reflect.get(object, key)
      const descriptor = Reflect.getOwnPropertyDescriptor(object, key)
      // A proxy must return a property that can neither change nor be reconfigured as it is.
      if (descriptor?.configurable === false && descriptor.writable === false) return value
      return Predicate.isObject(value) && typeof value !== "function" ? readOnly(value, views) : value
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
  })
  views.set(target, view)
  return view
}

// Review finding 5: a definition read through a handle is the caller's own copy of its plain data, so editing it changes
// nothing that the registry or a later run reads. The copy reads property descriptors, so it runs no getter an author
// defined. An accessor becomes one on the copy that isolates what the author's getter returns each time it is read, and
// an assignment makes it the copy's own value. A function is shared as it is. Any other object is a read-only view.
export const isolated = (value: unknown, copies = new WeakMap<object, unknown>(), views = new WeakMap()): unknown => {
  if (!Predicate.isObject(value) || typeof value === "function") return value
  if (!isPlain(value)) return readOnly(value, views)
  const known = copies.get(value)
  if (known !== undefined) return known
  const copy: object = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))
  copies.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined) continue
    const { get, enumerable = false } = descriptor
    const own = (next: unknown) => Reflect.defineProperty(copy, key, { value: next, writable: true, enumerable })
    Reflect.defineProperty(
      copy,
      key,
      "value" in descriptor
        ? { ...descriptor, value: isolated(descriptor.value, copies, views), writable: true }
        : {
            enumerable,
            configurable: true,
            get: () => (get ? isolated(Reflect.apply(get, value, []), copies, views) : undefined),
            set: own,
          },
    )
  }
  return copy
}
