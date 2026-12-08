import { Context } from "effect"
import type { Configuration } from "#runtime/execution/config-snapshot.ts"
import type { Facts } from "#runtime/execution/definition-facts.ts"
import type { Definition, Issue, Package } from "#runtime/registry/definition.ts"
import type { Endpoint } from "#runtime/registry/endpoints.ts"
import type { definitionIndex } from "#runtime/registry/resolve.ts"

// The loaded definitions. Code that reads them imports this service. The layer that loads them lives in Registry.ts,
// because it computes the definition facts with that code (design note rule 28).
export class Registry extends Context.Service<
  Registry,
  ReturnType<typeof definitionIndex> & {
    readonly root: string
    readonly definitions: ReadonlyArray<Definition>
    readonly packages: ReadonlyArray<Package>
    // Server design note rules 4 and 17: the thread endpoints, local and packed, one per route key.
    readonly endpoints: ReadonlyArray<Endpoint>
    readonly issues: ReadonlyArray<Issue>
    // Design note rules 26 to 28: the configuration and definition facts read once, when the registry is built.
    readonly configuration: Configuration
    readonly facts: Facts
  }
>()("spindle/Registry") {}
