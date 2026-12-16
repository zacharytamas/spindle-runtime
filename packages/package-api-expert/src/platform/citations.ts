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

const memberAccess = (node: ts.Node) => {
  if (ts.isPropertyAccessExpression(node)) {
    return { base: node.expression, member: node.name }
  }
  if (ts.isQualifiedName(node)) {
    return { base: node.left, member: node.right }
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
    return { base: node.expression, member: node.argumentExpression }
  }
  return undefined
}

// Normalize both "import { x as y }" and "ns.x" to the module and its export.
const referenceAt = (checker: ts.TypeChecker, node: ts.Node) => {
  const symbol = checker.getSymbolAtLocation(node)
  const access = memberAccess(node.parent)
  const qualifier = access?.base === node
  const imported = symbol?.declarations?.[0]
  if (symbol && imported && ts.isImportSpecifier(imported)) {
    return {
      symbol: checker.getImmediateAliasedSymbol(symbol),
      from: imported.parent.parent.parent.moduleSpecifier,
      qualifier,
    }
  }
  return { symbol, from: access?.member === node ? access.base : undefined, qualifier }
}

// An export-star edge has no alias symbol. Look up the exact symbol in the
// module that exposed it, whether referenced by an import or a namespace.
const starExport = (checker: ts.TypeChecker, from: ts.Node, target: ts.Symbol) => {
  const symbol = checker.getSymbolAtLocation(from)
  if (!symbol) {
    return undefined
  }
  const module = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  const entry = module.declarations?.[0]
  if (!entry || !ts.isSourceFile(entry)) {
    return undefined
  }
  return entry.statements.find((statement) => {
    if (!ts.isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) {
      return false
    }
    const dependency = checker.getSymbolAtLocation(statement.moduleSpecifier)
    return dependency && checker.getExportsOfModule(dependency).includes(target)
  })
}

// Follow named re-exports one hop at a time. If the definition lives in a dependency,
// the last local export is the evidence that the requested package exposes it.
const symbolLocation = (pkg: Installed, checker: ts.TypeChecker, node: ts.Node) => {
  const reference = referenceAt(checker, node)
  let { symbol } = reference
  let local: string | undefined
  const seen = new Set<ts.Symbol>()
  while (symbol && !seen.has(symbol)) {
    seen.add(symbol)
    const declaration = symbol.declarations?.[0]
    if (declaration && ts.isSourceFile(declaration) && localDeclaration(pkg, declaration.fileName)) {
      // A namespace used on its own has a public export. When it qualifies
      // a member, let that member or its selected overload supply the citation.
      return reference.qualifier ? undefined : local
    }
    local = location(pkg, declaration) ?? local
    if (!(symbol.flags & ts.SymbolFlags.Alias)) {
      break
    }
    symbol = checker.getImmediateAliasedSymbol(symbol)
  }
  if (!local && reference.from && reference.symbol) {
    return location(pkg, starExport(checker, reference.from, reference.symbol))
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
        called.add(memberAccess(callee)?.member ?? callee)
        locations.add(signature)
      }
    }
    if (
      (ts.isIdentifier(node) || (ts.isStringLiteral(node) && ts.isElementAccessExpression(node.parent))) &&
      !called.has(node)
    ) {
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
