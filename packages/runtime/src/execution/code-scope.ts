import type { AnyNode, Pattern, Program } from "acorn"

// Every name a destructuring pattern binds.
const patternNames = (pattern: Pattern | null, names: Set<string>): void => {
  switch (pattern?.type) {
    case "Identifier": {
      names.add(pattern.name)
      return
    }
    case "ObjectPattern": {
      for (const property of pattern.properties) {
        patternNames(property.type === "RestElement" ? property.argument : property.value, names)
      }
      return
    }
    case "ArrayPattern": {
      for (const element of pattern.elements) {
        patternNames(element, names)
      }
      return
    }
    case "AssignmentPattern": {
      patternNames(pattern.left, names)
      return
    }
    case "RestElement": {
      patternNames(pattern.argument, names)
      break
    }
    default:
  }
}

// The statements nested in a statement that a var inside them hoists out of. Functions, classes, and static blocks end
// the walk, since a var inside one belongs to it.
const nested = (node: AnyNode | null | undefined): readonly (AnyNode | null | undefined)[] => {
  switch (node?.type) {
    case "BlockStatement": {
      return node.body
    }
    case "IfStatement": {
      return [node.consequent, node.alternate]
    }
    case "ForStatement": {
      return [node.init, node.body]
    }
    case "ForInStatement":
    case "ForOfStatement": {
      return [node.left, node.body]
    }
    case "WhileStatement":
    case "DoWhileStatement":
    case "LabeledStatement":
    case "WithStatement": {
      return [node.body]
    }
    case "SwitchStatement": {
      return node.cases.flatMap((switchCase) => switchCase.consequent)
    }
    case "TryStatement": {
      return [node.block, node.handler?.body, node.finalizer]
    }
    default: {
      return []
    }
  }
}

// Each var declared in node or in the blocks nested in it.
const hoistedVars = (node: AnyNode | null | undefined, names: Set<string>): void => {
  if (node?.type === "VariableDeclaration") {
    if (node.kind === "var") {
      for (const declarator of node.declarations) {
        patternNames(declarator.id, names)
      }
    }
    return
  }
  for (const child of nested(node)) {
    hoistedVars(child, names)
  }
}

// A top-level declaration's bindings. Anything else contributes only the vars nested in it.
const declared = (statement: AnyNode, names: Set<string>): void => {
  switch (statement.type) {
    case "ImportDeclaration": {
      for (const specifier of statement.specifiers) {
        names.add(specifier.local.name)
      }
      return
    }
    case "VariableDeclaration": {
      for (const declarator of statement.declarations) {
        patternNames(declarator.id, names)
      }
      return
    }
    case "FunctionDeclaration":
    case "ClassDeclaration": {
      if (statement.id) {
        names.add(statement.id.name)
      }
      return
    }
    case "ExportNamedDeclaration": {
      if (statement.declaration) {
        declared(statement.declaration, names)
      }
      return
    }
    case "ExportDefaultDeclaration": {
      if (
        (statement.declaration.type === "FunctionDeclaration" || statement.declaration.type === "ClassDeclaration") &&
        statement.declaration.id
      ) {
        names.add(statement.declaration.id.name)
      }
      return
    }
    default: {
      hoistedVars(statement, names)
    }
  }
}

// Code execution design note rule 17: the names a module binds at its top level, a var hoisted out of a nested block
// included, so a global of the same name stays out of that module's scope.
export const moduleScope = (program: Program): ReadonlySet<string> => {
  const names = new Set<string>()
  for (const statement of program.body) {
    declared(statement, names)
  }
  return names
}
