import type { Identifier, Literal, Pattern, Program } from "acorn"

const nameOf = (node: Identifier | Literal) => (node.type === "Identifier" ? node.name : String(node.value))

export interface ModuleEdge {
  readonly source: Literal
  readonly names: readonly string[]
  readonly star: boolean
}

export type ModuleExport =
  | { readonly kind: "local"; readonly name: string }
  | { readonly kind: "indirect"; readonly edge: number; readonly imported: string }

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

// Records a module's static edges in source order alongside each export's originating local or indirect binding,
// matching QuickJS-NG's module linker so diamond star exports agree on one binding while conflicts fail where asked.
export const moduleBindings = (program: Program) => {
  const edges: ModuleEdge[] = []
  const exports = new Map<string, ModuleExport>()

  for (const node of program.body) {
    if (node.type === "ImportDeclaration") {
      const names = node.specifiers.flatMap((specifier) => {
        if (specifier.type === "ImportDefaultSpecifier") {
          return ["default"]
        }
        return specifier.type === "ImportSpecifier" ? [nameOf(specifier.imported)] : []
      })
      edges.push({ source: node.source, names, star: false })
    } else if (node.type === "ExportDefaultDeclaration") {
      exports.set("default", { kind: "local", name: "*default*" })
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      const edge = edges.length
      const names = node.specifiers.map((specifier) => nameOf(specifier.local))
      edges.push({ source: node.source, names, star: false })
      for (const specifier of node.specifiers) {
        exports.set(nameOf(specifier.exported), { kind: "indirect", edge, imported: nameOf(specifier.local) })
      }
    } else if (node.type === "ExportNamedDeclaration" && node.declaration) {
      const { declaration } = node
      const names =
        declaration.type === "VariableDeclaration"
          ? declaration.declarations.flatMap((declarator) => bound(declarator.id))
          : [declaration.id.name]
      for (const name of names) {
        exports.set(name, { kind: "local", name })
      }
    } else if (node.type === "ExportNamedDeclaration") {
      for (const specifier of node.specifiers) {
        exports.set(nameOf(specifier.exported), { kind: "local", name: nameOf(specifier.local) })
      }
    } else if (node.type === "ExportAllDeclaration") {
      edges.push({ source: node.source, names: [], star: !node.exported })
      if (node.exported) {
        const exported = nameOf(node.exported)
        exports.set(exported, { kind: "local", name: `*namespace*:${exported}` })
      }
    }
  }

  return { edges, exports }
}
