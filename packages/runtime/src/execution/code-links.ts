import type { CodeExecutionError } from "@standardagents/spec"
import { prepareModule } from "#runtime/execution/code-transform.ts"
import type { Link, ModuleGraph, PreparedModule } from "#runtime/execution/code-transform.ts"

type Linked = Map<string, PreparedModule> | CodeExecutionError

const isModule = (graph: ModuleGraph, name: string) => Object.hasOwn(graph.modules, name)

// Prepares root and every options.modules module it reaches by a static edge that known lacks, depth first in source
// order, so the first one that fails to prepare is the first QuickJS would load.
const prepareReachable = (
  graph: ModuleGraph,
  root: string,
  source: string,
  known: ReadonlyMap<string, PreparedModule>,
) => {
  const fresh = new Map<string, PreparedModule>()
  const visit = (name: string, text: string): CodeExecutionError | undefined => {
    const prepared = prepareModule(graph, name, text)
    if (!("code" in prepared)) {
      return prepared
    }
    fresh.set(name, prepared)
    for (const { target } of prepared.links) {
      const unseen = isModule(graph, target) && !known.has(target) && !fresh.has(target)
      const refused = unseen ? visit(target, graph.modules[target] ?? "") : undefined
      if (refused) {
        return refused
      }
    }
    return undefined
  }
  return visit(root, source) ?? fresh
}

// Every name a module exports, through each export * but not its default. seen stops a cycle of export * edges.
const exportsOf = (
  graph: ModuleGraph,
  lookup: (name: string) => PreparedModule | undefined,
  link: Link,
  seen: Set<string>,
): Set<string> => {
  if (!isModule(graph, link.target)) {
    return new Set(Object.hasOwn(graph.imports, link.specifier) ? Object.keys(graph.imports[link.specifier] ?? {}) : [])
  }
  const module = lookup(link.target)
  const names = new Set<string>()
  if (module === undefined || seen.has(link.target)) {
    return names
  }
  seen.add(link.target)
  for (const name of module.exports) {
    names.add(name)
  }
  for (const star of module.links.filter((each) => each.star)) {
    for (const name of exportsOf(graph, lookup, star, seen)) {
      if (name !== "default") {
        names.add(name)
      }
    }
  }
  return names
}

// Rule 12: links root and the modules it reaches before QuickJS does, so a name a module does not export fails at the
// quote of the edge that asks for it. Dependencies are checked before their importers, so a re-export of a missing name
// fails in the module that re-exports it. The result is root and every module it reached that known lacked.
export const linkModules = (
  graph: ModuleGraph,
  root: string,
  source: string,
  known: ReadonlyMap<string, PreparedModule>,
): Linked => {
  const fresh = prepareReachable(graph, root, source, known)
  if (!(fresh instanceof Map)) {
    return fresh
  }
  const lookup = (name: string) => known.get(name) ?? fresh.get(name)
  const checked = new Set<string>()
  const check = (name: string): CodeExecutionError | undefined => {
    const module = fresh.get(name)
    if (module === undefined || checked.has(name)) {
      return undefined
    }
    checked.add(name)
    for (const { target } of module.links) {
      const refused = check(target)
      if (refused) {
        return refused
      }
    }
    for (const link of module.links) {
      const exported = exportsOf(graph, lookup, link, new Set())
      const missing = link.names.find((imported) => !exported.has(imported))
      if (missing !== undefined) {
        const { specifier, at } = link
        const message = `The module '${specifier}' does not provide an export named '${missing}'`
        return { name: "SyntaxError", message, specifier, filename: name, ...at }
      }
    }
    return undefined
  }
  return check(root) ?? fresh
}
