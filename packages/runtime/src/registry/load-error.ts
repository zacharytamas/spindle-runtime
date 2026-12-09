import { Data, Effect } from "effect"
import type { Path } from "effect"
import { issue } from "#runtime/registry/definition.ts"
import type { Definition, Issue } from "#runtime/registry/definition.ts"
import { describeCause, everyIndex } from "#runtime/untrusted.ts"

export type ImportFile = (
  file: string,
  url: ReturnType<Path.Path["toFileUrl"]>,
) => Effect.Effect<Record<string, unknown>, LoadError>

export interface Discovered extends Omit<Definition, "value"> {
  readonly load: Effect.Effect<unknown, LoadError>
}

export class LoadError extends Data.TaggedError("LoadError")<{ readonly issues: readonly Issue[] }> {}

const TYPESCRIPT_SYNTAX =
  "The file uses TypeScript syntax that Node cannot strip, such as an enum, a namespace, or a constructor parameter property. Node removes type annotations but does not transform code. Rewrite it with erasable syntax, for example a union of string literals in place of an enum."
const NODE_MODULES_TYPESCRIPT =
  "The file is a TypeScript file inside node_modules, and Node does not strip types from files there. Publish the package as JavaScript."

// Authored code can throw from a getter or a proxy trap wherever Spindle reads it, so a defect here becomes an issue.
export const loadValue = ({ load, ...source }: Discovered) =>
  load.pipe(
    Effect.catchDefect((cause) => {
      const message = `The ${source.kind} threw while Spindle loaded it. ${describeCause(cause)}`
      return Effect.fail(
        new LoadError({ issues: [issue("definition_load_failed", source.file, source.path, message)] }),
      )
    }),
    Effect.result,
    Effect.map((result) => ({ source, result })),
  )

export const describeImportFailure = (cause: unknown): string => {
  const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined
  if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
    return TYPESCRIPT_SYNTAX
  }
  if (code === "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING") {
    return NODE_MODULES_TYPESCRIPT
  }
  return `The file failed to load. ${describeCause(cause).split("\n")[0]}`
}

// The definition helpers in @standardagents/spec, such as defineAgent, throw one "<path>: <message>" line per issue.
const FIELD_LINE = /^(?<field>[A-Za-z_$][\w$]*(?:\.[\w$]+|\[\d+\])*): (?<message>.+)$/u

// defineAgent throws an ordinary Error with no issue payload. Check its origin before interpreting authored text.
const fromDefineAgent = (cause: unknown) => {
  try {
    if (!(cause instanceof Error) || typeof cause.stack !== "string") {
      return false
    }
    const firstFrame = cause.stack.split("\n").find((line) => /^\s+at /u.test(line))
    return firstFrame !== undefined && /\bdefineAgent .*[/\\]@standardagents[/\\]spec[/\\]/u.test(firstFrame)
  } catch {
    return false
  }
}

export const loadFailure = (cause: unknown, file: string, path: string, prefix: string, whole: string) => {
  if (!fromDefineAgent(cause)) {
    return new LoadError({ issues: [issue("definition_load_failed", file, path, whole)] })
  }
  const lines = describeCause(cause)
    .split("\n")
    .map((line) => FIELD_LINE.exec(line))
  const issues = everyIndex(lines, (match) => match !== null)
    ? lines.map(([, field, message]) =>
        issue("definition_load_failed", file, [path, field].filter(Boolean).join("."), prefix + message),
      )
    : [issue("definition_load_failed", file, path, whole)]
  return new LoadError({ issues })
}
