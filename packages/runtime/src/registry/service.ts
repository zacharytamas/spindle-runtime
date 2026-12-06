import { Context } from "effect"
import type { Definition, Issue, Package } from "#runtime/registry/definition.ts"
import type { definitionIndex } from "#runtime/registry/resolve.ts"

// The loaded definitions. Code that reads them imports this service. The layer that loads them lives in Registry.ts,
// so that it can run that code over what it loaded.
export class Registry extends Context.Service<
  Registry,
  ReturnType<typeof definitionIndex> & {
    readonly root: string
    readonly definitions: ReadonlyArray<Definition>
    readonly packages: ReadonlyArray<Package>
    readonly issues: ReadonlyArray<Issue>
  }
>()("spindle/Registry") {}
