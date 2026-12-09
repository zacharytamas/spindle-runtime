import { getEndpointAccess, isThreadEndpoint } from "@standardagents/spec"
import type { EndpointAccess } from "@standardagents/spec"
import { Effect, FileSystem, Path, Result } from "effect"
import { issue } from "#runtime/registry/definition.ts"
import type { Issue, Package } from "#runtime/registry/definition.ts"
import { EXTENSIONS } from "#runtime/registry/load-directory.ts"
import { LoadError } from "#runtime/registry/load-error.ts"
import type { ImportFile } from "#runtime/registry/load-error.ts"
import { routeOf } from "#runtime/server/match.ts"
import type { Route } from "#runtime/server/match.ts"
import { reserved } from "#runtime/server/routes.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Server design note rule 17: an endpoint is a file below agents/api/ or an entry of a package's threadEndpoints. A
// default export that passes isThreadEndpoint is a thread endpoint, and any other function is a Controller.
export interface Endpoint extends Route {
  readonly file: string
  readonly path: string
  readonly value: (...args: readonly unknown[]) => unknown
  readonly controller: boolean
  readonly access: EndpointAccess
  // Server rule 36 and defect 13: the package of a packed endpoint, whose namespace its code resolves names in.
  readonly package: Package | undefined
}

export interface DiscoveredEndpoint {
  readonly file: string
  readonly path: string
  // The file path below agents/api/ without its extension, or the packed key.
  readonly spec: string
  readonly load: Effect.Effect<unknown, LoadError>
  readonly package?: Package
}

const isEndpoint = (value: unknown): value is Endpoint["value"] => typeof value === "function"

export const discoverEndpoints = Effect.fn("discoverEndpoints")(function* (root: string, importFile: ImportFile) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = path.join(root, "agents", "api")
  const issues: Issue[] = []
  const endpoints: DiscoveredEndpoint[] = []
  if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => true)))) {
    return { endpoints, issues }
  }
  const entries = yield* Effect.result(fs.readDirectory(dir, { recursive: true }))
  if (Result.isFailure(entries)) {
    const file = path.relative(root, dir)
    issues.push(issue("definition_load_failed", file, "", `Spindle cannot read ${file}. ${entries.failure.message}`))
    return { endpoints, issues }
  }
  for (const entry of entries.success.toSorted()) {
    const extension = path.extname(entry)
    if (!EXTENSIONS.includes(extension) || /\.d\.m?ts$/u.test(entry) || path.basename(entry).startsWith(".")) {
      continue
    }
    const absolute = path.join(dir, entry)
    const file = path.relative(root, absolute)
    const spec = entry.slice(0, -extension.length).split(path.sep).join("/")
    const load = Effect.map(importFile(file, path.toFileUrl(absolute)), (module) => module.default)
    endpoints.push({ file, path: "", spec, load })
  }
  return { endpoints, issues }
})

const located = (endpoint: { readonly file: string; readonly path: string }) =>
  endpoint.path === "" ? endpoint.file : `${endpoint.file}:${endpoint.path}`

const loaded = (endpoint: DiscoveredEndpoint) =>
  endpoint.load.pipe(
    Effect.catchDefect((cause) =>
      Effect.fail(
        new LoadError({
          issues: [
            issue(
              "definition_load_failed",
              endpoint.file,
              endpoint.path,
              `The endpoint threw while Spindle loaded it. ${describeCause(cause)}`,
            ),
          ],
        }),
      ),
    ),
    Effect.result,
  )

// Rule 4: a route key belongs to one endpoint, local or packed. Client API design note rule 5: a reserved path belongs
// to the runtime.
export const endpointTable = Effect.fn("endpointTable")(function* (
  discovered: readonly DiscoveredEndpoint[],
  issues: Issue[],
) {
  const results = yield* Effect.forEach(discovered, loaded, { concurrency: 16 })
  const owners = new Map<string, string>()
  const endpoints: Endpoint[] = []
  for (const [index, result] of results.entries()) {
    const source = discovered[index] as DiscoveredEndpoint
    const report = (code: Issue["code"], message: string) => issues.push(issue(code, source.file, source.path, message))
    if (Result.isFailure(result)) {
      issues.push(...result.failure.issues)
      continue
    }
    const route = routeOf(source.spec)
    if (route === undefined) {
      report("endpoint_invalid", `${source.spec} is not an endpoint path. A [*] segment must come last.`)
      continue
    }
    const value = result.success
    if (!isEndpoint(value)) {
      report("endpoint_invalid", "The endpoint must export a thread endpoint or a controller function.")
      continue
    }
    const owner = owners.get(route.key)
    if (owner !== undefined || reserved(route.method, route.pattern)) {
      report(
        "endpoint_route_conflict",
        owner === undefined
          ? `${route.key} is a route the runtime reserves`
          : `${route.key} is also the route of ${owner}`,
      )
      continue
    }
    owners.set(route.key, located(source))
    endpoints.push({
      ...route,
      file: source.file,
      path: source.path,
      value,
      controller: !isThreadEndpoint(value),
      access: getEndpointAccess(value),
      package: source.package,
    })
  }
  return endpoints
})
