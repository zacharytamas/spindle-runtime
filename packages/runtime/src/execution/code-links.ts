import type { CodeExecutionError } from "@standardagents/spec"
import { prepareModule } from "#runtime/execution/code-transform.ts"
import type { ModuleGraph, PreparedModule } from "#runtime/execution/code-transform.ts"

type Linked = Map<string, PreparedModule> | CodeExecutionError

type Resolution =
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "binding"; readonly module: string; readonly name: string }

const isModule = (graph: ModuleGraph, name: string) => Object.hasOwn(graph.modules, name)

const sameBinding = (left: Resolution, right: Resolution) =>
  left.kind === "binding" && right.kind === "binding" && left.module === right.module && left.name === right.name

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

// ECMA-262 ResolveExport through indirect re-exports and export * edges. seen stops cycles by (module, exportName).
const resolveExport = (
  graph: ModuleGraph,
  lookup: (name: string) => PreparedModule | undefined,
  target: string,
  exportName: string,
  seen: Set<string>,
): Resolution => {
  const importsPrefix = `${graph.prefix}import/`
  if (target.startsWith(importsPrefix)) {
    const imported = Object.values(graph.imports)[Number(target.slice(importsPrefix.length))]
    return imported !== undefined && Object.keys(imported).includes(exportName)
      ? { kind: "binding", module: target, name: exportName }
      : { kind: "missing" }
  }
  const visitKey = JSON.stringify([target, exportName])
  if (seen.has(visitKey)) {
    return { kind: "missing" }
  }
  seen.add(visitKey)
  const module = lookup(target)
  if (module === undefined) {
    return { kind: "missing" }
  }
  const own = module.exports.get(exportName)
  if (own !== undefined) {
    if (own.kind === "local") {
      return { kind: "binding", module: target, name: own.name }
    }
    const edge = module.links[own.edge]
    return edge === undefined ? { kind: "missing" } : resolveExport(graph, lookup, edge.target, own.imported, seen)
  }
  if (exportName === "default") {
    return { kind: "missing" }
  }
  let starResolution: Resolution | undefined
  for (const star of module.links) {
    if (!star.star) {
      continue
    }
    const candidate = resolveExport(graph, lookup, star.target, exportName, seen)
    if (candidate.kind === "ambiguous") {
      return candidate
    }
    if (candidate.kind === "missing") {
      continue
    }
    if (starResolution !== undefined && !sameBinding(starResolution, candidate)) {
      return { kind: "ambiguous" }
    }
    starResolution = candidate
  }
  return starResolution ?? { kind: "missing" }
}

// Rule 12: links root and the modules it reaches before QuickJS does, so a name a module does not export fails at the
// quote of the edge that asks for it. Dependencies are checked before their importers, so a re-export of a missing or
// ambiguous name fails in the module that re-exports it. The result is root and every module it reached that known lacked.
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
      for (const imported of link.names) {
        const resolved = resolveExport(graph, lookup, link.target, imported, new Set())
        if (resolved.kind === "missing" || resolved.kind === "ambiguous") {
          const { specifier, at } = link
          const message =
            resolved.kind === "ambiguous"
              ? `The module '${specifier}' contains conflicting star exports for name '${imported}'`
              : `The module '${specifier}' does not provide an export named '${imported}'`
          return { name: "SyntaxError", message, specifier, filename: name, ...at }
        }
      }
    }
    return undefined
  }
  return check(root) ?? fresh
}
