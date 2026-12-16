import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

interface WorkflowSource {
  readonly file: string
  readonly content: string
}

interface ActionRef {
  readonly repo: string
  readonly ref: string
  readonly file: string
  readonly line: number
}

interface ParsedStep {
  readonly file: string
  readonly startLine: number
  readonly uses?: string
  readonly withValues: ReadonlyMap<string, readonly string[]>
  readonly runLines: readonly { readonly line: number; readonly text: string }[]
}

interface ScalarKey {
  readonly key: string
  readonly value: string
}

const ACTION_USES = /^uses:\s*(?<repo>[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9_./-]+)?@(?<ref>[^\s#]+)/u
const STEP_START = /^(?<indent>\s*)-\s+(?<rest>.*)$/u
const STEPS_HEADER = /^(?<indent>\s*)steps:\s*(?:#.*)?$/u
const DOT_SEGMENT = /(?:^|\/)\.[^./\s]/u
const VITEST_COMMAND = /(?:^|[\s"'=])(?:[\w./-]+\/)?(?:vitest(?:\.mjs)?|matrix\.vitest\s*\}\})(?:$|[\s"'])/u
const VITEST_RUN_SUBCOMMAND = /\b(?:vitest(?:\.mjs)?(?:\s*\}\})?|matrix\.vitest\s*\}\})\s+run\b/u
const VITEST_SHARD_FLAG = /(?:^|\s)--shard(?:=|\s)/u
const VITEST_BLOB_REPORTER = /(?:^|\s)--reporter(?:=|\s)blob(?:\s|$)/u

const leadingSpaces = (line: string): number => {
  let count = 0
  while (count < line.length && line.charAt(count) === " ") {
    count++
  }
  return count
}

const stripQuotes = (value: string): string => {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

const stripInlineComment = (value: string): string => {
  let quote: string | undefined
  for (let index = 0; index < value.length; index++) {
    const ch = value.charAt(index)
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === "#" && (index === 0 || value.charAt(index - 1) === " ")) {
      return value.slice(0, index).trimEnd()
    }
  }
  return value.trimEnd()
}

const isIgnorableLine = (line: string): boolean => {
  const trimmed = line.trim()
  return trimmed === "" || trimmed.startsWith("#")
}

const parseScalarKey = (content: string): ScalarKey | undefined => {
  const colon = content.indexOf(":")
  if (colon <= 0) {
    return undefined
  }
  const key = content.slice(0, colon).trim()
  const rest = content.slice(colon + 1)
  if (rest !== "" && !rest.startsWith(" ") && !rest.startsWith("\t")) {
    return undefined
  }
  return { key, value: stripInlineComment(rest.trimStart()) }
}

const collectBlockLines = (
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
): { readonly entries: readonly { readonly line: number; readonly text: string }[]; readonly nextIndex: number } => {
  const entries: { readonly line: number; readonly text: string }[] = []
  let index = startIndex
  while (index < lines.length) {
    const raw = lines[index] ?? ""
    if (raw.trim() === "") {
      index++
      continue
    }
    if (leadingSpaces(raw) <= parentIndent) {
      break
    }
    const text = raw.trim()
    if (!text.startsWith("#")) {
      entries.push({ line: index + 1, text })
    }
    index++
  }
  return { entries, nextIndex: index }
}

const findUsesInStep = (normalized: readonly string[]): string | undefined => {
  for (const raw of normalized) {
    if (isIgnorableLine(raw)) {
      continue
    }
    const parsed = parseScalarKey(raw.trimStart())
    if (parsed?.key === "uses") {
      return parsed.value
    }
  }
  return undefined
}

const readWithEntry = (
  parsed: ScalarKey,
  normalized: readonly string[],
  index: number,
  indent: number,
  withValues: Map<string, string[]>,
): number => {
  const current = withValues.get(parsed.key) ?? []
  if (parsed.value !== "" && !parsed.value.startsWith("|") && !parsed.value.startsWith(">")) {
    current.push(stripQuotes(parsed.value))
    withValues.set(parsed.key, current)
    return index
  }
  const block = collectBlockLines(normalized, index + 1, indent)
  for (const item of block.entries) {
    const clean = item.text.startsWith("- ") ? item.text.slice(2) : item.text
    current.push(stripQuotes(clean))
  }
  withValues.set(parsed.key, current)
  return block.nextIndex - 1
}

const readRunEntry = (
  value: string,
  normalized: readonly string[],
  index: number,
  indent: number,
  startLine: number,
  runLines: { readonly line: number; readonly text: string }[],
): number => {
  if (!value.startsWith("|") && !value.startsWith(">")) {
    if (value !== "") {
      runLines.push({ line: startLine + index, text: stripQuotes(value) })
    }
    return index
  }
  const block = collectBlockLines(normalized, index + 1, indent)
  for (const item of block.entries) {
    runLines.push({ line: startLine + item.line - 1, text: item.text })
  }
  return block.nextIndex - 1
}

const parseStepBody = (
  file: string,
  startLine: number,
  lines: readonly string[],
  firstText: string,
  stepIndent: number,
): ParsedStep => {
  const withValues = new Map<string, string[]>()
  const runLines: { readonly line: number; readonly text: string }[] = []
  const normalized = [firstText, ...lines.slice(1)]
  let withIndent: number | undefined

  for (let index = 0; index < normalized.length; index++) {
    const raw = normalized[index] ?? ""
    if (isIgnorableLine(raw)) {
      continue
    }
    const indent = index === 0 ? stepIndent + 2 : leadingSpaces(raw)
    if (withIndent !== undefined && indent <= withIndent) {
      withIndent = undefined
    }
    const parsed = parseScalarKey(raw.trimStart())
    if (parsed === undefined) {
      continue
    }
    if (withIndent === undefined && parsed.key === "with" && parsed.value === "") {
      withIndent = indent
    } else if (withIndent !== undefined) {
      index = readWithEntry(parsed, normalized, index, indent, withValues)
    } else if (parsed.key === "run") {
      index = readRunEntry(parsed.value, normalized, index, indent, startLine, runLines)
    }
  }

  const uses = findUsesInStep(normalized)
  return { file, startLine, ...(uses === undefined ? {} : { uses }), withValues, runLines }
}

const stepHeaderIndent = (line: string): number | undefined => {
  const header = STEPS_HEADER.exec(line)
  return header?.groups?.indent?.length
}

const extractSteps = (workflow: WorkflowSource): readonly ParsedStep[] => {
  const lines = workflow.content.split("\n")
  const steps: ParsedStep[] = []
  let stepsIndent: number | undefined
  let itemIndent: number | undefined
  let activeStartLine = 0
  let activeFirstText = ""
  let activeLines: string[] = []

  const flush = () => {
    if (activeLines.length > 0 && itemIndent !== undefined) {
      steps.push(parseStepBody(workflow.file, activeStartLine, activeLines, activeFirstText, itemIndent))
      activeLines = []
    }
  }

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? ""
    if (stepsIndent === undefined) {
      stepsIndent = stepHeaderIndent(raw)
      itemIndent = undefined
      continue
    }
    const trimmed = raw.trimStart()
    if (trimmed === "" || trimmed.startsWith("#")) {
      if (activeLines.length > 0) {
        activeLines.push(raw)
      }
      continue
    }
    if (leadingSpaces(raw) <= stepsIndent && !trimmed.startsWith("-")) {
      flush()
      stepsIndent = stepHeaderIndent(raw)
      itemIndent = undefined
      continue
    }
    const match = STEP_START.exec(raw)
    const matchIndent = match?.groups?.indent?.length
    if (matchIndent !== undefined && (itemIndent === undefined || matchIndent === itemIndent)) {
      flush()
      itemIndent = matchIndent
      activeStartLine = index + 1
      activeFirstText = match?.groups?.rest ?? ""
      activeLines = [raw]
    } else if (activeLines.length > 0) {
      activeLines.push(raw)
    }
  }
  flush()
  return steps
}

const collectActionRefs = (workflow: WorkflowSource): readonly ActionRef[] => {
  const refs: ActionRef[] = []
  const lines = workflow.content.split("\n")
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? ""
    if (isIgnorableLine(raw)) {
      continue
    }
    const trimmed = raw.trimStart()
    const body = trimmed.startsWith("- ") ? trimmed.slice(2).trimStart() : trimmed
    const match = ACTION_USES.exec(body)
    const repo = match?.groups?.repo
    const ref = match?.groups?.ref
    if (repo !== undefined && ref !== undefined) {
      refs.push({ repo, ref, file: workflow.file, line: index + 1 })
    }
  }
  return refs
}

const checkUploadArtifactStep = (step: ParsedStep): readonly string[] => {
  if (step.uses?.startsWith("actions/upload-artifact@") !== true) {
    return []
  }
  const findings: string[] = []
  const paths = step.withValues.get("path") ?? []
  const names = step.withValues.get("name") ?? []
  const [includeHidden] = step.withValues.get("include-hidden-files") ?? []
  const [ifNoFilesFound] = step.withValues.get("if-no-files-found") ?? []

  if (paths.some((entry) => DOT_SEGMENT.test(entry)) && includeHidden !== "true") {
    findings.push(`${step.file}:${step.startLine} uploads dot-prefixed path without include-hidden-files: true`)
  }

  const isBlobUpload =
    names.some((entry) => entry.toLowerCase().includes("blob")) ||
    paths.some((entry) => entry.toLowerCase().includes("blob"))
  if (isBlobUpload && ifNoFilesFound !== "error") {
    findings.push(`${step.file}:${step.startLine} uploads blob artifacts without if-no-files-found: error`)
  }
  return findings
}

const checkVitestCommands = (step: ParsedStep): readonly string[] => {
  const findings: string[] = []
  for (const runLine of step.runLines) {
    if (!VITEST_COMMAND.test(runLine.text)) {
      continue
    }
    if (!VITEST_RUN_SUBCOMMAND.test(runLine.text)) {
      findings.push(`${step.file}:${runLine.line} invokes vitest without the run subcommand`)
    }
    if (VITEST_SHARD_FLAG.test(runLine.text) && !VITEST_BLOB_REPORTER.test(runLine.text)) {
      findings.push(`${step.file}:${runLine.line} uses --shard without --reporter=blob`)
    }
  }
  return findings
}

const auditWorkflows = (workflows: readonly WorkflowSource[]): readonly string[] => {
  const findings: string[] = []
  const byRepo = new Map<string, ActionRef[]>()

  for (const workflow of workflows) {
    for (const ref of collectActionRefs(workflow)) {
      const list = byRepo.get(ref.repo) ?? []
      list.push(ref)
      byRepo.set(ref.repo, list)
    }
    for (const step of extractSteps(workflow)) {
      findings.push(...checkUploadArtifactStep(step), ...checkVitestCommands(step))
    }
  }

  for (const [repo, refs] of byRepo) {
    const distinct = [...new Set(refs.map((entry) => entry.ref))]
    if (distinct.length > 1) {
      const locations = refs.map((entry) => `${entry.file}:${entry.line}@${entry.ref}`).join(", ")
      findings.push(`inconsistent action version for ${repo}: ${locations}`)
    }
  }

  return findings
}

describe("GitHub Actions workflow guardrails", () => {
  it("flags action version drift across workflow files", () => {
    const bad = auditWorkflows([
      {
        file: "a.yml",
        content: "jobs:\n  one:\n    steps:\n      - uses: actions/upload-artifact@v4\n",
      },
      {
        file: "b.yml",
        content: "jobs:\n  two:\n    steps:\n      - uses: actions/upload-artifact@v7\n",
      },
    ])
    expect(bad).toStrictEqual(["inconsistent action version for actions/upload-artifact: a.yml:4@v4, b.yml:4@v7"])
  })

  it("flags dot-prefixed upload paths without include-hidden-files and unguarded blob uploads", () => {
    const bad = auditWorkflows([
      {
        file: "ci.yml",
        content: [
          "jobs:",
          "  test:",
          "    steps:",
          "      - uses: actions/upload-artifact@v7",
          "        with:",
          "          name: vitest-blob-1",
          "          path: .vitest-reports/blob-1.json",
        ].join("\n"),
      },
    ])
    expect(bad).toStrictEqual([
      "ci.yml:4 uploads dot-prefixed path without include-hidden-files: true",
      "ci.yml:4 uploads blob artifacts without if-no-files-found: error",
    ])

    const ok = auditWorkflows([
      {
        file: "ci.yml",
        content: [
          "jobs:",
          "  test:",
          "    steps:",
          "      - uses: actions/upload-artifact@v7",
          "        with:",
          "          name: vitest-blob-1",
          "          path: .vitest-reports/blob-1.json",
          "          include-hidden-files: true",
          "          if-no-files-found: error",
        ].join("\n"),
      },
    ])
    expect(ok).toStrictEqual([])
  })

  it("flags vitest commands missing the run subcommand or sharding without blob reporter", () => {
    const bad = auditWorkflows([
      {
        file: "ci.yml",
        content: [
          "jobs:",
          "  test:",
          "    steps:",
          `      - run: \${{ matrix.vitest }} --shard=1/2`,
          "      - run: bun --bun node_modules/vitest/vitest.mjs --merge-reports=reports",
        ].join("\n"),
      },
    ])
    expect(bad).toStrictEqual([
      "ci.yml:4 invokes vitest without the run subcommand",
      "ci.yml:4 uses --shard without --reporter=blob",
      "ci.yml:5 invokes vitest without the run subcommand",
    ])
  })

  it.effect("passes all checks on every file in .github/workflows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const dir = path.join(root, ".github", "workflows")
      const entries = yield* fs.readDirectory(dir)
      const workflowFiles = entries.filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml")).toSorted()
      const workflows = yield* Effect.forEach(
        workflowFiles,
        (file) =>
          fs
            .readFileString(path.join(dir, file))
            .pipe(Effect.map((content) => ({ file: `.github/workflows/${file}`, content }))),
        { concurrency: "unbounded" },
      )

      expect(workflows.length).toBeGreaterThan(0)
      expect(auditWorkflows(workflows)).toStrictEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
