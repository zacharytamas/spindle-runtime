import { Console, Effect, Path, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { routeReport } from "#runtime/cli/route-report.ts"
import type { RouteRow } from "#runtime/cli/route-report.ts"
import { CommandFailed, commandErrors, commandRegistry, loadTimeoutFlag, plural } from "#runtime/cli/shared.ts"
import { preparePackage } from "#runtime/cli/validate-package.ts"
import { ToolConfigError } from "#runtime/operator/config.ts"
import { issue as makeIssue, KINDS, pluralKind } from "#runtime/registry/definition.ts"
import type { Definition, Issue } from "#runtime/registry/definition.ts"
import { counts, validate } from "#runtime/registry/validate.ts"
import type { Validation } from "#runtime/registry/validate.ts"
import { someIndex } from "#runtime/untrusted.ts"

const location = (issue: Issue) => (issue.path === "" ? issue.file : `${issue.file}:${issue.path}`)

const ESCAPES: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\u2028": "\\u2028", "\u2029": "\\u2029" }

const oneLine = (text: string) =>
  text.replaceAll(/[\n\r\u2028\u2029]/gu, (separator) => ESCAPES[separator] ?? separator)

const visibilityOf = (definition: Definition) => {
  if (definition.package === undefined) {
    return "global"
  }
  return definition.kind === "agent" && definition.package.entryAgents.includes(definition.name) ? "entry" : "internal"
}

const listRow = (definition: Definition) => [
  definition.kind,
  definition.qualifiedName,
  definition.package?.signature.packageId ?? "-",
  definition.name,
  visibilityOf(definition),
]

const routeRow = ({ kind, definition, provider, model, connection, origin, credentials }: RouteRow) =>
  [kind, definition, provider, model, connection, origin, credentials].map((cell) => oneLine(cell ?? "-"))

const table = (rows: readonly (readonly string[])[]) => {
  const widths: number[] = []
  for (const row of rows) {
    for (const [index, cell] of row.entries()) {
      widths[index] = Math.max(widths[index] ?? 0, cell.length)
    }
  }
  return rows.map((row) =>
    row
      .map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)))
      .join("  ")
      .trimEnd(),
  )
}

const formatText = ({ definitions, issues }: Validation, options: { readonly list: boolean }) => {
  const lines: string[] = []
  if (options.list) {
    const sorted = definitions.toSorted(
      (a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.qualifiedName.localeCompare(b.qualifiedName),
    )
    lines.push(...table([["KIND", "QUALIFIED NAME", "PACKAGE", "NAME", "VISIBILITY"], ...sorted.map(listRow)]))
  }
  for (const issue of issues) {
    lines.push(oneLine(`${issue.code} ${issue.severity} ${location(issue)} ${issue.message}`))
  }
  const count = counts(definitions)
  lines.push(KINDS.map((kind) => `${pluralKind(kind)} ${count[kind]}`).join(", "))
  const errors = issues.filter((issue) => issue.severity === "error").length
  lines.push(`${plural(errors, "error")}, ${plural(issues.length - errors, "warning")}`)
  return lines
}

const formatJson = (
  { definitions, issues }: Validation,
  options: { readonly list: boolean },
  routes: readonly RouteRow[] | undefined,
) => {
  const plain = issues.map(({ code, severity, message, file, path }) => ({ code, severity, message, file, path }))
  if (!options.list) {
    return JSON.stringify(routes ? { issues: plain, routes } : plain, null, 2)
  }
  const rows = definitions.map((definition) => {
    const [kind, qualifiedName, packageId, name, visibility] = listRow(definition)
    return { kind, qualifiedName, packageId: packageId === "-" ? null : packageId, name, visibility }
  })
  return JSON.stringify({ definitions: rows, issues: plain, routes }, null, 2)
}

export const validateCommand = Command.make(
  "validate",
  {
    loadTimeout: loadTimeoutFlag,
    dir: Argument.String("dir").pipe(
      Argument.withDescription(
        "The project directory that holds agents/, or with --package a package directory or .tgz",
      ),
      Argument.withDefault("."),
    ),
    json: Flag.Boolean("json").pipe(Flag.withDescription("Print the issues as JSON"), Flag.withDefault(false)),
    routes: Flag.Boolean("routes").pipe(
      Flag.withDescription("Inspect model connections without making provider requests"),
      Flag.withDefault(false),
    ),
    list: Flag.Boolean("list").pipe(
      Flag.withDescription("Print every definition by kind and qualified name"),
      Flag.withDefault(false),
    ),
    package: Flag.Boolean("package").pipe(
      Flag.withDescription(
        "Pack the directory, or take the .tgz, install it in a clean project, and validate it there",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ dir, json, list, routes, loadTimeout, package: packaged }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const inspect = Effect.gen(function* () {
        const validation = yield* validate
        const report =
          routes && !someIndex(validation.issues, (item) => item.severity === "error") ? yield* routeReport : undefined
        return { validation, report }
      })
      const load = Effect.gen(function* () {
        if (!packaged) {
          return yield* inspect.pipe(Effect.provide(commandRegistry(path.resolve(dir), loadTimeout)))
        }
        const prepared = yield* Effect.result(preparePackage(dir))
        if (Result.isFailure(prepared)) {
          return { validation: { definitions: [], issues: [prepared.failure] }, report: undefined }
        }
        const { root, publicationTarget } = prepared.success
        return yield* inspect.pipe(Effect.provide(commandRegistry(root, loadTimeout, publicationTarget)))
      }).pipe(
        Effect.scoped,
        Effect.catchIf(
          () => json,
          (error) => {
            const issue =
              error instanceof ToolConfigError
                ? makeIssue("tool_config_invalid", "", "", error.message)
                : makeIssue("provider_config_invalid", "", "", error)
            return Effect.succeed({ validation: { definitions: [], issues: [issue] }, report: undefined })
          },
        ),
      )
      const { validation: result, report } = yield* json
        ? Effect.acquireUseRelease(
            Effect.sync(() => {
              const { log, info, debug } = console
              console.log = console.error
              console.info = console.error
              console.debug = console.error
              return { log, info, debug }
            }),
            () => load,
            (saved) =>
              Effect.sync(() => {
                Object.assign(console, saved)
              }),
          )
        : load
      if (json) {
        yield* Console.log(formatJson(result, { list }, report ?? (routes ? [] : undefined)))
      } else {
        if (routes && !report) {
          yield* Console.log("Skipped provider inspection because the project has validation errors.")
        }
        if (report) {
          yield* Console.log("Provider configuration (connectivity not tested)")
          for (const line of table([
            ["KIND", "DEFINITION", "PROVIDER", "MODEL", "CONNECTION", "ORIGIN", "CREDENTIALS"],
            ...report.map(routeRow),
          ])) {
            yield* Console.log(line)
          }
        }
        for (const line of formatText(result, { list })) {
          yield* Console.log(line)
        }
      }
      const errors = result.issues.filter((issue) => issue.severity === "error").length
      if (errors > 0) {
        return yield* new CommandFailed()
      }
    }).pipe(commandErrors()),
).pipe(Command.withDescription("Load the definitions in a project and report every issue"))
