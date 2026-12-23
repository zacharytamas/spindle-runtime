import ts from "typescript"

const suppression = /@ts-(?:ignore|expect-error|nocheck)\b/iu

const moduleReference = (node: ts.Node) => {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier
  }
  if (ts.isImportTypeNode(node)) {
    return ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument
  }
  if (ts.isExternalModuleReference(node)) {
    return node.expression
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
      return node.arguments[0] ?? node
    }
  }
  return undefined
}

const publicPath = (name: string, specifier: ts.Node) => {
  if (!ts.isStringLiteralLike(specifier)) {
    return false
  }
  const path = specifier.text
  return (
    path === name ||
    (path.startsWith(`${name}/`) &&
      !path.includes("\\") &&
      path
        .slice(name.length + 1)
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."))
  )
}

// Apply restrictions to the submitted module before starting resolution. Dependencies can use their own imports.
export const checkExample = (source: ts.SourceFile, name: string) => {
  const rejected = "Remove any, compiler suppressions and reference directives."
  if (
    source.referencedFiles.length ||
    source.typeReferenceDirectives.length ||
    source.libReferenceDirectives.length ||
    source.hasNoDefaultLib
  ) {
    return rejected
  }
  const imports = `Import from ${name} or its public subpaths only.`
  let imported = false
  const visit = (node: ts.Node): string | undefined => {
    if (
      node.kind === ts.SyntaxKind.AnyKeyword ||
      (ts.isToken(node) && suppression.test(source.text.slice(node.pos, node.getStart(source))))
    ) {
      return rejected
    }
    const specifier = moduleReference(node)
    if (specifier && !publicPath(name, specifier)) {
      return imports
    }
    if (ts.isImportDeclaration(node)) {
      imported = true
    }
    // Include punctuation tokens. A suppression before the dot in a property access
    // belongs to that token, not to the identifier that follows it.
    for (const child of node.getChildren(source)) {
      const error = visit(child)
      if (error) {
        return error
      }
    }
    return undefined
  }
  return visit(source) ?? (imported ? undefined : imports)
}
