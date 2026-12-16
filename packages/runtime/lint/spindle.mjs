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

const moduleSourceVisitors = (checkStatic, checkDynamic = checkStatic) => ({
  ImportDeclaration: (node) => checkStatic(node.source),
  ExportNamedDeclaration: (node) => checkStatic(node.source),
  ExportAllDeclaration: (node) => checkStatic(node.source),
  TSImportType: (node) => checkStatic(node.source),
  ImportExpression: (node) => checkDynamic(node.source),
})

const noRelativeImport = rule((context) =>
  moduleSourceVisitors(
    (source) => checkSource(context, source),
    (source) => {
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
  ),
)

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

const PLATFORM_BARRELS = new Set(["@effect/platform-node", "@effect/platform-bun"])
const PLATFORM_BARREL_MESSAGE =
  "Import a subpath such as @effect/platform-node/NodeServices or @effect/platform-bun/BunServices instead of the package barrel, so CLI startup and worker loads stay light."

const checkPlatformBarrel = (context, source) => {
  if (source?.type === "Literal" && PLATFORM_BARRELS.has(source.value)) {
    context.report({ node: source, message: PLATFORM_BARREL_MESSAGE })
  }
}

const noPlatformBarrel = rule((context) => moduleSourceVisitors((source) => checkPlatformBarrel(context, source)))

const VI_ISOLATION_METHODS = new Set(["mock", "doMock", "unmock", "doUnmock", "resetModules"])
const SHARED_VI_MOCK_MESSAGE =
  "Shared workers run with isolate: false, so vi.mock and vi.resetModules leak module state across test files. Move this file into the isolated project in vitest.config.ts and exempt it in oxlint.config.ts."

const noSharedViMock = rule((context) => ({
  CallExpression: (node) => {
    const { callee } = node
    if (callee.type !== "MemberExpression" || callee.computed) {
      return
    }
    if (
      callee.object.type !== "Identifier" ||
      callee.object.name !== "vi" ||
      callee.property.type !== "Identifier" ||
      !VI_ISOLATION_METHODS.has(callee.property.name)
    ) {
      return
    }
    context.report({ node, message: SHARED_VI_MOCK_MESSAGE })
  },
}))

const CLI_ALLOWED_IMPORTS = new Set([
  "#runtime/store/model.ts",
  "#runtime/server/defaults.ts",
  "#runtime/execution/command-environment.ts",
])

const CLI_BANNED_IMPORTS = new Set([
  "#runtime/cli/shared.ts",
  "#runtime/cli/database.ts",
  "#runtime/cli/human-answer.ts",
  "#runtime/cli/route-report.ts",
  "#runtime/cli/tool-input.ts",
  "#runtime/cli/validate-package.ts",
])

const CLI_BANNED_PREFIXES = [
  "#runtime/store/",
  "#runtime/registry/",
  "#runtime/providers/",
  "#runtime/server/",
  "#runtime/execution/",
  "#runtime/invocation/",
  "#runtime/operator/",
]

const CLI_HEAVY_MESSAGE =
  "Keep CLI command entry modules free of heavy static imports so --version and --help stay fast. Load the handler lazily with import() inside the command action."

const isTypeOnlyModuleLink = (node) => {
  if (node.importKind === "type" || node.exportKind === "type") {
    return true
  }
  const { specifiers } = node
  if (!Array.isArray(specifiers) || specifiers.length === 0) {
    return false
  }
  for (const specifier of specifiers) {
    if (specifier.importKind !== "type" && specifier.exportKind !== "type") {
      return false
    }
  }
  return true
}

const isHeavyCliImport = (value) => {
  if (typeof value !== "string" || CLI_ALLOWED_IMPORTS.has(value)) {
    return false
  }
  if (CLI_BANNED_IMPORTS.has(value)) {
    return true
  }
  if (value.startsWith("#runtime/cli/") && value.endsWith("-handler.ts")) {
    return true
  }
  for (const prefix of CLI_BANNED_PREFIXES) {
    if (value.startsWith(prefix)) {
      return true
    }
  }
  return false
}

const checkHeavyCliLink = (context, node) => {
  if (!node.source || isTypeOnlyModuleLink(node)) {
    return
  }
  if (isHeavyCliImport(node.source.value)) {
    context.report({ node: node.source, message: CLI_HEAVY_MESSAGE })
  }
}

const noHeavyCliImport = rule((context) => ({
  ImportDeclaration: (node) => checkHeavyCliLink(context, node),
  ExportNamedDeclaration: (node) => checkHeavyCliLink(context, node),
  ExportAllDeclaration: (node) => checkHeavyCliLink(context, node),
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
    "no-platform-barrel": noPlatformBarrel,
    "no-shared-vi-mock": noSharedViMock,
    "no-heavy-cli-import": noHeavyCliImport,
  },
}
