// Spindle's own oxlint rules. oxlint.config.ts scopes each rule to the folders it guards.

const rule = (create) => ({ create })

const isRelative = (value) => typeof value === "string" && /^\.\.?\//u.test(value)

const RELATIVE = "Import a module by its #runtime or #conformance path, so it has one path everywhere."
const COMPUTED =
  "Pass import() a quoted #runtime or #conformance path, a variable, or a variable's property. Lint cannot check a path that an expression builds."

const checkSource = (context, source) => {
  if (source && isRelative(source.value)) {
    context.report({ node: source, message: RELATIVE })
  }
}

const noRelativeImport = rule((context) => ({
  ImportDeclaration: (node) => checkSource(context, node.source),
  ExportNamedDeclaration: (node) => checkSource(context, node.source),
  ExportAllDeclaration: (node) => checkSource(context, node.source),
  TSImportType: (node) => checkSource(context, node.source),
  ImportExpression: (node) => {
    const { source } = node
    if (source.type === "Literal") {
      return checkSource(context, source)
    }
    const named =
      source.type === "Identifier" ||
      (source.type === "MemberExpression" && !source.computed && source.object.type === "Identifier")
    if (!named) {
      context.report({ node: source, message: COMPUTED })
    }
  },
}))

const noHoleSkippingCheck = rule((context) => ({
  CallExpression: (node) => {
    const { callee } = node
    if (callee.type !== "MemberExpression" || callee.computed) {
      return
    }
    if (callee.property.name !== "every" && callee.property.name !== "some") {
      return
    }
    context.report({
      node,
      message:
        "every and some skip the holes of a sparse array, so a check can pass with an element missing. Use everyIndex or someIndex from src/untrusted.ts.",
    })
  },
}))

const THROWN_NAMES = new Set(["cause", "defect", "error", "err", "e", "reason", "thrown"])
const THROWN =
  "Formatting a thrown value can throw again: String() fails for a value with no prototype, and a message getter can throw. Use describeCause from src/untrusted.ts."

const describeThrownValue = rule((context) => {
  const text = (node) => context.sourceCode.getText(node)
  // `value instanceof Error`, returning the checked value's text.
  const errorCheck = (test) =>
    test.type === "BinaryExpression" &&
    test.operator === "instanceof" &&
    test.right.type === "Identifier" &&
    test.right.name === "Error"
      ? text(test.left)
      : undefined
  const isMessageOf = (node, value) =>
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property.name === "message" &&
    value !== undefined &&
    text(node.object) === value
  return {
    CallExpression: (node) => {
      const [argument] = node.arguments
      if (node.callee.type !== "Identifier" || node.callee.name !== "String") {
        return
      }
      if (node.arguments.length !== 1 || argument.type !== "Identifier" || !THROWN_NAMES.has(argument.name)) {
        return
      }
      context.report({ node, message: THROWN })
    },
    ConditionalExpression: (node) => {
      if (isMessageOf(node.consequent, errorCheck(node.test))) {
        context.report({ node, message: THROWN })
      }
    },
    MemberExpression: (node) => {
      if (node.computed || node.property.name !== "message") {
        return
      }
      for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
        if (ancestor.type === "IfStatement" && isMessageOf(node, errorCheck(ancestor.test))) {
          return context.report({ node, message: THROWN })
        }
      }
    },
  }
})

const noNodeSpawn = rule((context) => ({
  CallExpression: (node) => {
    const { callee } = node
    const [command] = node.arguments
    if (callee.type !== "MemberExpression" || callee.computed) {
      return
    }
    if (
      callee.object.type !== "Identifier" ||
      callee.object.name !== "ChildProcess" ||
      callee.property.name !== "make"
    ) {
      return
    }
    if (command?.type !== "Literal" || command.value !== "node") {
      return
    }
    context.report({
      node,
      message:
        "Spawn platformName from #platform instead of the node string literal, because Bun's test runner puts a node shim on PATH that drops --conditions=spindle-source.",
    })
  },
}))

const noUnsafeCast = rule((context) => ({
  TSAsExpression: (node) => {
    const target = node.typeAnnotation.type
    const doubled =
      node.expression.type === "TSAsExpression" && node.expression.typeAnnotation.type === "TSUnknownKeyword"
    if (!doubled && target !== "TSAnyKeyword" && target !== "TSNeverKeyword") {
      return
    }
    context.report({
      node,
      message:
        "Double casts and casts to any or never bypass the type checker. Narrow the source type (for example with toPlainObject, Schema, or a type guard) instead.",
    })
  },
}))

// The built-in typescript/consistent-type-definitions in its "interface" mode, minus the autofix: the agent edit hook
// applies fixes, and an interface lacks the implicit index signature a Record<string, …> constraint needs.
const consistentTypeDefinitions = rule((context) => ({
  TSTypeAliasDeclaration: (node) => {
    if (node.typeAnnotation.type !== "TSTypeLiteral") {
      return
    }
    context.report({
      node: node.id,
      message:
        "Write an object type as an interface. If it must stay a type because it needs an index signature, keep it with a disable comment that gives the reason.",
    })
  },
}))

export default {
  meta: { name: "spindle" },
  rules: {
    "no-relative-import": noRelativeImport,
    "no-hole-skipping-check": noHoleSkippingCheck,
    "describe-thrown-value": describeThrownValue,
    "no-node-spawn": noNodeSpawn,
    "no-unsafe-cast": noUnsafeCast,
    "consistent-type-definitions": consistentTypeDefinitions,
  },
}
