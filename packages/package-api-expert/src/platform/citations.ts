import ts from "typescript"
import type { Installed } from "#expert/platform/declarations.ts"
import { localDeclaration } from "#expert/platform/declarations.ts"

const location = (pkg: Installed, declaration: ts.Node | undefined) => {
  if (!declaration || ts.isSourceFile(declaration)) {
    return undefined
  }
  const file = declaration.getSourceFile()
  const path = localDeclaration(pkg, file.fileName)
  if (path) {
    return `${path}:${file.getLineAndCharacterOfPosition(declaration.getStart(file)).line + 1}`
  }
  return undefined
}

// An export-star edge has no alias symbol. Match the actual symbol, not just its spelling.
const starExport = (checker: ts.TypeChecker, imported: ts.ImportSpecifier, target: ts.Symbol) => {
  const from = imported.parent.parent.parent.moduleSpecifier
  const entry = checker.getSymbolAtLocation(from)?.declarations?.[0]
  if (!entry || !ts.isSourceFile(entry)) {
    return undefined
  }
  return entry.statements.find((statement) => {
    if (!ts.isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) {
      return false
    }
    const module = checker.getSymbolAtLocation(statement.moduleSpecifier)
    return module && checker.getExportsOfModule(module).includes(target)
  })
}

// Follow named re-exports one hop at a time. If the definition lives in a dependency,
// the last local export is the evidence that the requested package exposes it.
const symbolLocation = (pkg: Installed, checker: ts.TypeChecker, identifier: ts.Identifier) => {
  let symbol = checker.getSymbolAtLocation(identifier)
  const imported = symbol?.declarations?.[0]
  let local: string | undefined
  const seen = new Set<ts.Symbol>()
  while (symbol && !seen.has(symbol)) {
    seen.add(symbol)
    const declaration = symbol.declarations?.[0]
    if (declaration && ts.isSourceFile(declaration) && localDeclaration(pkg, declaration.fileName)) {
      return undefined
    }
    local = location(pkg, declaration) ?? local
    if (!(symbol.flags & ts.SymbolFlags.Alias)) {
      break
    }
    symbol = checker.getImmediateAliasedSymbol(symbol)
  }
  if (!local && symbol && imported && ts.isImportSpecifier(imported)) {
    return location(pkg, starExport(checker, imported, symbol))
  }
  return local
}

export const citations = (pkg: Installed, source: ts.SourceFile, checker: ts.TypeChecker) => {
  const locations = new Set<string>()
  const called = new Set<ts.Node>()
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || locations.size >= 6) {
      return
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const signature = location(pkg, checker.getResolvedSignature(node)?.declaration)
      if (signature) {
        // Don't cite the first overload again when visiting the callee's identifier.
        const callee = node.expression
        called.add(ts.isPropertyAccessExpression(callee) ? callee.name : callee)
        locations.add(signature)
      }
    }
    if (ts.isIdentifier(node) && !called.has(node)) {
      const reference = symbolLocation(pkg, checker, node)
      if (reference) {
        locations.add(reference)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...locations]
}
