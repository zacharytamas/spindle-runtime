import paths from "node:path"
import ts from "typescript"
import { citations } from "#expert/platform/citations.ts"
import type { Installed } from "#expert/platform/declarations.ts"
import { checkExample } from "#expert/platform/example.ts"

const options: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  noUnusedLocals: true,
  types: [],
  module: ts.ModuleKind.NodeNext,
  target: ts.ScriptTarget.ES2023,
}

const diagnosticText = (diagnostic: ts.Diagnostic) => {
  const line = diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")
  return `TS${diagnostic.code} ${line === undefined ? "" : `on line ${line + 1} `}${message.slice(0, 500)}`
}

export const verify = (workspace: string, pkg: Installed, code: string) => {
  const filename = paths.join(workspace, "__package_api_example__.mts")
  const source = ts.createSourceFile(
    filename,
    code,
    {
      languageVersion: ts.ScriptTarget.ES2023,
      impliedNodeFormat: ts.ModuleKind.ESNext,
    },
    true,
  )
  const error = checkExample(source, pkg.importName)
  if (error) {
    return { error }
  }

  const host = ts.createCompilerHost(options)
  const { getSourceFile } = host
  host.getSourceFile = (name, ...args) => (name === filename ? source : getSourceFile(name, ...args))
  const program = ts.createProgram([filename], options, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length) {
    return { error: diagnostics.slice(0, 4).map(diagnosticText).join("\n") }
  }
  const references = citations(pkg, source, program.getTypeChecker())
  if (!references.length) {
    return { error: `Use an API declared by ${pkg.importName} in the example.` }
  }
  return { references }
}
