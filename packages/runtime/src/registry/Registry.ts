import { Effect, Layer, Result } from "effect"
import type { FileSystem, Path } from "effect"
import { readDefinition } from "#platform"
import { configured } from "#runtime/execution/definition-facts.ts"
import type { Routes } from "#runtime/providers/routes.ts"
import { issue } from "#runtime/registry/definition.ts"
import type { Definition, Issue, Kind } from "#runtime/registry/definition.ts"
import { discoverEndpoints, endpointTable } from "#runtime/registry/endpoints.ts"
import { loadDirectory } from "#runtime/registry/load-directory.ts"
import { describeImportFailure, loadFailure, loadValue } from "#runtime/registry/load-error.ts"
import type { ImportFile, LoadError } from "#runtime/registry/load-error.ts"
import type { PublicationTarget } from "#runtime/registry/load-packages.ts"
import { loadPackages, packageDirs } from "#runtime/registry/load-packages.ts"
import { definitionIndex, indexName } from "#runtime/registry/resolve.ts"
import { Registry as Service } from "#runtime/registry/service.ts"
import { describeCause } from "#runtime/untrusted.ts"

// Tool discovery stops here. Configuring a registry also probes side A schemas with {} for the Client API.
export const loadProject = Effect.fnUntraced(function* (root: string, publicationTarget?: PublicationTarget) {
  const [local, npm, api] = yield* Effect.all(
    [loadDirectory(root, importFile), packageDirs(root, "npm"), discoverEndpoints(root, importFile)],
    { concurrency: 3 },
  )
  const packed = yield* loadPackages(root, importFile, npm.directories, publicationTarget)
  const found = [...local.definitions, ...packed.definitions]
  const issues = [...local.issues, ...npm.issues, ...api.issues, ...packed.issues]
  const endpoints = yield* endpointTable([...api.endpoints, ...packed.endpoints], issues)
  const results = yield* Effect.forEach(found, loadValue, { concurrency: 16 })
  const loadedNames = new Map<string, Definition>()
  const definitions = results.map(({ source, result }) => {
    const definition = finishLoad(source, result, issues)
    const earlier = Object.hasOwn(definition, "value") ? indexName(loadedNames, definition) : undefined
    if (earlier) {
      const location = earlier.path ? `${earlier.file}:${earlier.path}` : earlier.file
      const message = `${location} also defines the ${definition.kind} ${definition.qualifiedName}`
      issues.push(issue("definition_name_duplicate", definition.file, definition.path, message))
    }
    return definition
  })
  return {
    root,
    definitions,
    issues,
    packages: packed.packages,
    endpoints,
    ...definitionIndex(definitions, packed.packages, issues, packed.declared),
  }
})

// The registry service with the layer that loads it from a project directory.
export class Registry extends Service {
  static readonly layer = (
    root: string,
    routes: Routes = new Map(),
    publicationTarget?: PublicationTarget,
  ): Layer.Layer<Service, never, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(
      Registry,
      Effect.flatMap(loadProject(root, publicationTarget), (project) => configured(project, routes)),
    )
}

// The spec names a definition by these fields. Tools, handlers, and effects have no such field, so their file name or export key names them.
const IDENTIFIER: Partial<Record<Kind, "name" | "id">> = { agent: "name", prompt: "name", model: "name", hook: "id" }

const finishLoad = (source: Definition, result: Result.Result<unknown, LoadError>, issues: Issue[]): Definition => {
  if (Result.isFailure(result)) {
    issues.push(...result.failure.issues)
    return source
  }
  const value = result.success
  const field = IDENTIFIER[source.kind]
  try {
    const declared =
      field !== undefined && typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined
    if (typeof declared !== "string" || declared === "" || declared === source.name) {
      return { ...source, value }
    }
    const origin = source.package === undefined ? "file name" : "export key"
    issues.push(
      issue(
        "definition_name_mismatch",
        source.file,
        [source.path, field].filter((part) => part !== "").join("."),
        `${source.kind} ${declared} has the ${origin} ${source.name}. Spindle finds it by its ${field}, ${declared}. Rename the ${origin} to match.`,
        "warning",
      ),
    )
    return {
      ...source,
      value,
      name: declared,
      qualifiedName: source.package === undefined ? declared : `${source.package.signature.packageId}/${declared}`,
    }
  } catch (error) {
    const message = `The ${source.kind} threw while Spindle read its identifier. ${describeCause(error)}`
    issues.push(issue("definition_load_failed", source.file, source.path, message))
    return source
  }
}

const importFile: ImportFile = (file, url) => {
  const failure = (cause: unknown) =>
    loadFailure(cause, file, "", "The file failed to load. ", describeImportFailure(cause))
  return url.pipe(
    Effect.mapError(failure),
    Effect.flatMap((href) => readDefinition(file, (): Promise<Record<string, unknown>> => import(href.href), failure)),
  )
}
