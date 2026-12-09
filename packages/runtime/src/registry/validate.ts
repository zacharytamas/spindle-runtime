import { Effect, Predicate } from "effect"
import { checks, site } from "#runtime/registry/check-definition.ts"
import type { Edge } from "#runtime/registry/check-definition.ts"
import { issue, KINDS } from "#runtime/registry/definition.ts"
import type { Definition, Issue, Kind } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import { describeCause, everyIndex } from "#runtime/untrusted.ts"

type Edges = ReadonlyMap<Definition, readonly Edge[]>

const cyclesOf = (edges: Edges) => {
  const cycles: { definition: Definition; cycle: readonly Definition[]; path: string }[] = []
  const done = new Set<Definition>()
  const visit = (definition: Definition, trail: readonly Definition[]) => {
    if (done.has(definition)) {
      return
    }
    const start = trail.indexOf(definition)
    if (start !== -1) {
      const cycle = trail.slice(start)
      const edge = edges.get(definition)?.find((e) => e.target === (cycle[1] ?? definition))
      cycles.push({ definition, cycle, path: edge?.path ?? "" })
      return
    }
    for (const edge of edges.get(definition) ?? []) {
      visit(edge.target, [...trail, definition])
    }
    done.add(definition)
  }
  for (const definition of [...edges.keys()].toSorted((a, b) => a.qualifiedName.localeCompare(b.qualifiedName))) {
    visit(definition, [])
  }
  return cycles
}

// A caller reads inherited fields too, so keys come from for...in.
const keysOf = (value: Record<string, unknown>) => {
  const keys: string[] = []
  // oxlint-disable-next-line guard-for-in -- intentionally collects inherited enumerable properties
  for (const key in value) {
    keys.push(key)
  }
  return keys
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && everyIndex(a, (item, i) => sameValue(item, b[i]))
    )
  }
  if (Predicate.isObject(a) && Predicate.isObject(b)) {
    const keys = keysOf(a)
    const other = keysOf(b)
    return keys.length === other.length && everyIndex(keys, (key) => other.includes(key) && sameValue(a[key], b[key]))
  }
  return Object.is(a, b)
}

const listed = (names: readonly string[]) => `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

export interface Validation {
  readonly definitions: readonly Definition[]
  readonly issues: readonly Issue[]
}

const checkDisclosures = (registry: Registry["Service"], issues: Issue[]) => {
  for (const pkg of registry.packages) {
    try {
      const sources = [
        ["__meta", "parentHooks", pkg.meta.parentHooks, pkg.file],
        [
          "package.json",
          "standardagent.parentHooks",
          Predicate.isObject(pkg.manifest.standardagent) ? pkg.manifest.standardagent.parentHooks : undefined,
          pkg.manifestFile,
        ],
      ] as const
      for (const [label, field, value, file] of sources) {
        const copies = Predicate.isObject(value) ? value : {}
        const disclosed = keysOf(copies)
        for (const name of new Set([...pkg.entryAgents, ...disclosed])) {
          const definition = pkg.entryAgents.includes(name) ? registry.entryAgent(pkg, name) : undefined
          // An entry agent that failed to load has its own issue, and its parentHooks cannot be compared.
          if (definition !== undefined && definition.value === undefined) {
            continue
          }
          const entry = definition?.value
          const hooks = Predicate.isObject(entry) ? entry.parentHooks : undefined
          if (hooks === undefined ? !disclosed.includes(name) : sameValue(copies[name], hooks)) {
            continue
          }
          const message =
            hooks === undefined
              ? `${label} discloses parentHooks for ${name}, which has no entry-agent declaration to reproduce`
              : `${pkg.signature.packageId} must reproduce the parentHooks of entry agent ${name} in ${label}`
          issues.push(issue("package_parent_hooks_mismatch", file, `${field}.${name}`, message))
        }
      }
    } catch (error) {
      issues.push(
        issue(
          "package_invalid",
          pkg.file,
          "",
          `${pkg.signature.packageId} threw while Spindle compared its parentHooks disclosures. ${describeCause(error)}`,
        ),
      )
    }
  }
}

const order = (entry: Issue) => `${entry.file}\u0000${entry.path}\u0000${entry.code}`

export const validate = Effect.map(Registry, (registry): Validation => {
  const issues = [...registry.issues]
  const edges = new Map<Definition, readonly Edge[]>()
  for (const definition of registry.definitions) {
    if (!Object.hasOwn(definition, "value")) {
      continue
    }
    const at = site(registry, issues, definition)
    try {
      const targets = checks[definition.kind](at, definition.value)
      if (targets) {
        edges.set(definition, targets)
      }
    } catch (error) {
      at.report(
        "definition_load_failed",
        "",
        `The ${definition.kind} threw while Spindle checked it. ${describeCause(error)}`,
      )
    }
  }
  for (const { definition, cycle, path } of cyclesOf(edges)) {
    const names = cycle.map((d) => d.qualifiedName)
    const at = site(registry, issues, definition)
    if (definition.kind === "prompt") {
      at.report(
        "prompt_include_circular",
        path,
        cycle.length === 1
          ? `Prompt ${names[0]} includes itself`
          : `Prompts ${listed(names)} include each other (${[...names, names[0]].join(" -> ")})`,
      )
    } else if (definition.kind === "agent") {
      at.report(
        "subagent_immediate_cycle",
        path,
        cycle.length === 1
          ? `Agent ${names[0]} spawns itself as an immediate child, so its creation does not end`
          : `Agents ${listed(names)} spawn each other as immediate children (${[...names, names[0]].join(" -> ")}), so their creation does not end`,
      )
    } else if (cycle.length > 1) {
      at.report(
        "model_fallback_circular",
        path,
        `Models ${listed(names)} name each other as fallbacks (${[...names, names[0]].join(" -> ")}). A fallback chain that returns to its first model does not end.`,
        "warning",
      )
    }
  }
  checkDisclosures(registry, issues)
  issues.sort((a, b) => order(a).localeCompare(order(b)))
  return { definitions: registry.definitions, issues }
})

export const counts = (definitions: readonly Definition[]) =>
  Object.fromEntries(KINDS.map((kind) => [kind, definitions.filter((d) => d.kind === kind).length])) as Record<
    Kind,
    number
  >
