import { isVisibleInNamespace, parseQualifiedName } from "@standardagents/spec"
import type { NamespaceContext } from "@standardagents/spec"
import { issue } from "#runtime/registry/definition.ts"
import type { Definition, Issue, Kind, Package } from "#runtime/registry/definition.ts"

export type Resolution<K extends Kind = Kind> =
  | { readonly _tag: "Found"; readonly definition: Definition<K> }
  | { readonly _tag: "Hidden"; readonly definition: Definition<K> }
  | { readonly _tag: "Missing" }

// Narrows Definition to Definition<K> alongside the kind-prefixed index key without a type assertion.
const hasKind = <K extends Kind>(definition: Definition, kind: K): definition is Definition<K> =>
  definition.kind === kind

const key = (kind: Kind, packageId: string | undefined, name: string) => `${kind}\u0000${packageId ?? ""}\u0000${name}`

export const indexName = (names: Map<string, Definition>, definition: Definition) => {
  const at = key(definition.kind, definition.package?.signature.packageId, definition.name)
  const earlier = names.get(at)
  if (!earlier) {
    names.set(at, definition)
  }
  return earlier
}

export const definitionIndex = (
  definitions: readonly Definition[],
  packages: readonly Package[],
  issues: Issue[],
  // Fix rule F3: the entry agents that package.json files declare, loaded or not.
  declared: readonly string[] = [],
) => {
  const agents = new Map(packages.map((pkg) => [pkg, new Map<string, Definition<"agent">>()]))
  for (const definition of definitions) {
    if (!hasKind(definition, "agent") || !definition.package) {
      continue
    }
    const exports = agents.get(definition.package)
    if (exports && !exports.has(definition.name)) {
      exports.set(definition.name, definition)
    }
  }
  const entryAgent = (pkg: Package, name: string) => agents.get(pkg)?.get(name)
  for (const pkg of packages) {
    for (const name of pkg.entryAgents) {
      if (!entryAgent(pkg, name)) {
        const message = `${pkg.signature.packageId} lists entry agent ${name}, which it does not export`
        issues.push(issue("package_entry_agent_undefined", pkg.file, "", message))
      }
    }
  }

  // Identifier getters have finished and may have changed the shared package signature.
  const names = new Map<string, Definition>()
  for (const definition of definitions) {
    indexName(names, definition)
  }
  const resolve = <K extends Kind>(kind: K, name: string, from: NamespaceContext): Resolution<K> => {
    const [packageId, shortName] = parseQualifiedName(name)
    const home = from.type === "packed" ? from.packageId : undefined
    const definition = names.get(key(kind, packageId ?? home, shortName))
    if (definition === undefined || !hasKind(definition, kind)) {
      return { _tag: "Missing" }
    }
    const signature = definition.package?.signature
    const isEntryPoint = kind === "agent" && definition.package?.entryAgents.includes(shortName) === true
    return isVisibleInNamespace(signature && { __package: signature }, from, isEntryPoint)
      ? { _tag: "Found", definition }
      : { _tag: "Hidden", definition }
  }
  const declaredEntries: ReadonlySet<string> = new Set(declared)
  return { resolve, entryAgent, declaredEntries }
}
