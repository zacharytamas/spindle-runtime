import type { Identifier, Literal, Pattern, Program } from "acorn"

const nameOf = (node: Identifier | Literal) => (node.type === "Identifier" ? node.name : String(node.value))

// The static import and re-export edges of a module, with the names each one takes from its target. star marks an
// export * without a name, which re-exports every name of its target but default.
export const staticEdges = (program: Program) =>
  program.body.flatMap((node) => {
    if (node.type === "ImportDeclaration") {
      const names = node.specifiers.flatMap((specifier) => {
        if (specifier.type === "ImportDefaultSpecifier") {
          return ["default"]
        }
        return specifier.type === "ImportSpecifier" ? [nameOf(specifier.imported)] : []
      })
      return [{ source: node.source, names, star: false }]
    }
    if (node.type === "ExportNamedDeclaration" && node.source) {
      const names = node.specifiers.map((specifier) => nameOf(specifier.local))
      return [{ source: node.source, names, star: false }]
    }
    return node.type === "ExportAllDeclaration" ? [{ source: node.source, names: [], star: !node.exported }] : []
  })

const bound = (pattern: Pattern): string[] => {
  switch (pattern.type) {
    case "Identifier": {
      return [pattern.name]
    }
    case "ObjectPattern": {
      return pattern.properties.flatMap((property) =>
        bound(property.type === "RestElement" ? property.argument : property.value),
      )
    }
    case "ArrayPattern": {
      return pattern.elements.flatMap((element) => (element ? bound(element) : []))
    }
    case "AssignmentPattern": {
      return bound(pattern.left)
    }
    case "RestElement": {
      return bound(pattern.argument)
    }
    default: {
      return []
    }
  }
}

// The names a module exports itself, every name an export * brings in left out.
export const ownExports = (program: Program) =>
  program.body.flatMap((node) => {
    if (node.type === "ExportDefaultDeclaration") {
      return ["default"]
    }
    if (node.type === "ExportAllDeclaration") {
      return node.exported ? [nameOf(node.exported)] : []
    }
    if (node.type !== "ExportNamedDeclaration") {
      return []
    }
    const { declaration } = node
    if (!declaration) {
      return node.specifiers.map((specifier) => nameOf(specifier.exported))
    }
    return declaration.type === "VariableDeclaration"
      ? declaration.declarations.flatMap((declarator) => bound(declarator.id))
      : [declaration.id.name]
  })
