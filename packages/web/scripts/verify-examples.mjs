import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { typecheckSnippet } from "#web/examples/package-api-expert/lib/typecheck.ts"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")
const EXAMPLES_DIR = path.join(WEB_ROOT, "src", "examples")
const CLI_MAIN = path.join(REPO_ROOT, "packages", "runtime", "dist", "cli", "main.js")
const SPEC_DTS = path.join(
  REPO_ROOT,
  "packages",
  "runtime",
  "node_modules",
  "@standardagents",
  "spec",
  "dist",
  "index.d.ts",
)
const HERO_PATH = path.join(WEB_ROOT, "src", "components", "SpindleHero.astro")
const BUILDERS_DOC = path.join(WEB_ROOT, "src", "content", "docs", "reference", "spec-builders.md")
const THREAD_STATE_DOC = path.join(WEB_ROOT, "src", "content", "docs", "reference", "thread-state.md")

const runCli = (args, options = {}) => {
  const result = spawnSync(process.execPath, [CLI_MAIN, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(
      `Command failed (exit ${result.status}): spindle ${args.join(" ")}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    )
  }
  return result
}

const assertContainsAll = (text, needles, context) => {
  for (const needle of needles) {
    if (!text.includes(needle)) {
      throw new Error(`${context}: expected output to include "${needle}", got:\n${text}`)
    }
  }
}

const verifySnippetTypes = (failures) => {
  for (const code of ["type API = any", "type API = Record<string, any>", "type API = string | any"]) {
    const result = typecheckSnippet(code)
    const [diagnostic] = result.diagnostics
    if (result.ok || diagnostic?.column !== code.indexOf("any") + 1 || !diagnostic.message.includes("Explicit `any`")) {
      failures.push(`Expected an explicit any diagnostic at the type in ${code}`)
    }
  }
  const valid = typecheckSnippet('const any = { any: "any" } // type API = any')
  if (!valid.ok) {
    failures.push("Only an any type should fail, not identifiers, property names, literals or comments")
  }
}

const verifyPackageGrader = (dir, env, failures) => {
  const fixture = path.join(dir, "scripts/effect-context-service.json")
  const { responses } = JSON.parse(readFileSync(fixture, "utf8"))
  const script = path.join(dir, "grade.json")
  const grade = (steps) => {
    writeFileSync(script, JSON.stringify({ responses: steps }))
    return spawnSync(process.execPath, ["eval/run.mjs", "."], {
      cwd: dir,
      env: {
        ...process.env,
        ...env,
        EVAL_AGENT: "package_api_expert",
        EVAL_PACKAGE: "effect",
        EVAL_SCRIPT: script,
        SPINDLE_BIN: CLI_MAIN,
      },
      encoding: "utf8",
    })
  }

  const calls = responses.flatMap((step) => step.toolCalls)
  // A single assistant message can request the lookup, verification, and answer in order.
  const combined = grade([{ toolCalls: calls }])
  if (combined.status !== 0) {
    failures.push(`Same-step checks should pass: ${combined.error ?? combined.stderr}`)
  }

  // An inverted range must not supply successful lookup evidence for a later answer.
  const read = calls.find((call) => call.name === "read_declaration")
  read.arguments.endLine = read.arguments.startLine - 1
  const inverted = grade(responses)
  if (inverted.status !== 1 || !inverted.stderr.includes("expected a declaration lookup for effect")) {
    failures.push(`Inverted declaration range should fail grading: ${inverted.error ?? inverted.stderr}`)
  }
}

const verifyJsonArrayFile = (filePath) => {
  const parsed = JSON.parse(readFileSync(filePath, "utf8"))
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`Expected non-empty JSON array in ${filePath}`)
  }
}

const verifyExampleProjects = (failures) => {
  const checks = [
    {
      name: "first-tool",
      expectedAgents: ["converter"],
      runs: [
        {
          agent: "converter",
          script: "scripts/convert-20c.json",
          message: "Convert 20C to Fahrenheit",
          expectStdout: ["68"],
        },
      ],
      jsonFiles: [],
    },
    {
      name: "subagent-demo",
      expectedAgents: ["lead", "researcher"],
      runs: [
        {
          agent: "lead",
          script: "scripts/parent-child.json",
          message: "Summarize lunar tides",
          expectStdout: ["lunar and solar gravitational cycles"],
        },
      ],
      jsonFiles: [],
    },
    {
      name: "refund-triage",
      expectedAgents: ["refund_triage"],
      runs: [
        {
          agent: "refund_triage",
          script: "scripts/approve-ord-1001.json",
          message: "Customer asks for a refund on order ORD-1001.",
          expectStdout: ["ORD-1001", "approved"],
        },
      ],
      jsonFiles: ["eval/cases.json", "eval/models.json"],
    },
    {
      name: "package-api-expert",
      expectedAgents: ["package_api_expert", "effect_v4_expert"],
      env: { TARGET_REPO: path.join(REPO_ROOT, "packages", "runtime") },
      runs: [
        {
          agent: "package_api_expert",
          script: "scripts/effect-context-service.json",
          message: "How do I define a service in effect?",
          expectStdout: ["Context.Service"],
        },
        {
          agent: "package_api_expert",
          script: "scripts/reject-unverified-then-fix.json",
          message: "How do I define a service in effect?",
          expectStdout: ["Context.Service"],
        },
      ],
      jsonFiles: ["eval/cases.json", "eval/models.json"],
    },
  ]

  const tempStageRoot = mkdtempSync(path.join(os.tmpdir(), "spindle-web-examples-"))
  const stagedExamplesDir = path.join(tempStageRoot, "examples")
  const stagedNodeModules = path.join(tempStageRoot, "node_modules")
  let runCount = 0

  try {
    cpSync(EXAMPLES_DIR, stagedExamplesDir, { recursive: true })
    mkdirSync(stagedNodeModules, { recursive: true })
    symlinkSync(
      path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
      path.join(stagedNodeModules, "@standardagents"),
      "dir",
    )
    symlinkSync(
      path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"),
      path.join(stagedNodeModules, "zod"),
      "dir",
    )
    symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(stagedNodeModules, "spindle-runtime"), "dir")

    symlinkSync(path.join(WEB_ROOT, "node_modules", "typescript"), path.join(stagedNodeModules, "typescript"), "dir")

    for (const example of checks) {
      const dir = path.join(stagedExamplesDir, example.name)
      try {
        const validateRes = runCli(["validate", dir, "--list"], { env: example.env })
        assertContainsAll(validateRes.stdout, example.expectedAgents, `${example.name} validate`)
        for (const run of example.runs) {
          const scriptPath = path.join(dir, run.script)
          const runRes = runCli(["run", run.agent, "--dir", dir, "--script", scriptPath, "-m", run.message], {
            env: example.env,
          })
          assertContainsAll(runRes.stdout, run.expectStdout, `${example.name} run (${run.script})`)
          runCount += 1
        }
        if (example.name === "package-api-expert") {
          verifyPackageGrader(dir, example.env, failures)
        }
        for (const relJson of example.jsonFiles) {
          verifyJsonArrayFile(path.join(dir, relJson))
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
  } finally {
    rmSync(tempStageRoot, { recursive: true, force: true })
  }
  return { exampleCount: checks.length, runCount }
}

const verifyHeroMatchesInit = (failures) => {
  const heroSource = readFileSync(HERO_PATH, "utf8")
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "spindle-web-hero-"))
  try {
    runCli(["init", "demo"], { cwd: tempRoot })
    const demoDir = path.join(tempRoot, "demo")
    const templateFiles = ["agents/agents/demo.ts", "agents/prompts/demo.ts", "agents/tools/save_note.ts"]
    for (const relFile of templateFiles) {
      const expected = readFileSync(path.join(demoDir, relFile), "utf8").trim()
      if (!heroSource.includes(expected)) {
        failures.push(`${HERO_PATH}: does not match current \`spindle init demo\` output for ${relFile}`)
      }
    }

    const demoNm = path.join(demoDir, "node_modules")
    mkdirSync(demoNm, { recursive: true })
    symlinkSync(
      path.join(REPO_ROOT, "packages", "runtime", "node_modules", "@standardagents"),
      path.join(demoNm, "@standardagents"),
      "dir",
    )
    symlinkSync(path.join(REPO_ROOT, "packages", "runtime", "node_modules", "zod"), path.join(demoNm, "zod"), "dir")
    symlinkSync(path.join(REPO_ROOT, "packages", "runtime"), path.join(demoNm, "spindle-runtime"), "dir")

    const runRes = runCli(["run", "demo", "--script", "scripts/sample.json", "-m", "Save status as ready"], {
      cwd: demoDir,
    })
    for (const line of runRes.stdout.trim().split(/\r?\n/u)) {
      if (!heroSource.includes(`# ${line}`)) {
        failures.push(`${HERO_PATH}: offline terminal block missing real CLI stdout line "${line}"`)
      }
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

const extractDocSymbols = (markdownPath) => {
  const content = readFileSync(markdownPath, "utf8")
  const symbols = new Set()
  const lines = content.split(/\r?\n/u)
  let inTable = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith("## ")) {
      for (const match of trimmed.matchAll(/`(?<token>[A-Za-z_][A-Za-z0-9_]*)(?:\([^`]*\))?`/gu)) {
        const { token } = match.groups ?? {}
        if (token) {
          symbols.add(token)
        }
      }
    }

    if (!trimmed.startsWith("|")) {
      inTable = false
      continue
    }

    if (/^\|\s*---/u.test(trimmed)) {
      inTable = true
      continue
    }

    if (!inTable) {
      continue
    }

    const cells = trimmed.split("|")
    const firstCell = cells[1] ?? ""
    for (const match of firstCell.matchAll(/`(?<token>[A-Za-z_][A-Za-z0-9_]*)(?:\([^`]*\))?`/gu)) {
      const { token } = match.groups ?? {}
      if (token) {
        symbols.add(token)
      }
    }
  }

  return [...symbols].toSorted()
}

const verifySpecSymbols = (failures) => {
  const dts = readFileSync(SPEC_DTS, "utf8")
  const extraSymbols = ["providerEnv", "providerValue", "providerConst"]
  const docPaths = [BUILDERS_DOC, THREAD_STATE_DOC]
  let checkedCount = 0

  for (const docPath of docPaths) {
    for (const symbol of extractDocSymbols(docPath)) {
      checkedCount += 1
      const pattern = new RegExp(`\\b${symbol}\\b`, "u")
      if (!pattern.test(dts)) {
        failures.push(`${docPath}: documented symbol "${symbol}" not found in ${SPEC_DTS}`)
      }
    }
  }

  for (const symbol of extraSymbols) {
    checkedCount += 1
    const pattern = new RegExp(`\\b${symbol}\\b`, "u")
    if (!pattern.test(dts)) {
      failures.push(`Extra builder helper "${symbol}" not found in ${SPEC_DTS}`)
    }
  }

  return checkedCount
}

const verifyDelegationTranscript = (failures) => {
  const scriptPath = path.join(WEB_ROOT, "scripts", "capture-delegation-transcript.mjs")
  const result = spawnSync(process.execPath, [scriptPath, "--self-test"], {
    cwd: WEB_ROOT,
    encoding: "utf8",
  })
  if (result.error) {
    failures.push(`Delegation transcript self-test failed to start: ${result.error.message}`)
    return
  }
  if (result.status !== 0) {
    failures.push(`Delegation transcript self-test failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`)
  }
}

const main = () => {
  if (!existsSync(CLI_MAIN)) {
    console.error(`FAIL: Missing compiled CLI at ${CLI_MAIN}. Run pnpm build in the repository root first.`)
    process.exitCode = 1
    return
  }
  if (!existsSync(SPEC_DTS)) {
    console.error(`FAIL: Missing @standardagents/spec declarations at ${SPEC_DTS}.`)
    process.exitCode = 1
    return
  }

  const failures = []
  verifySnippetTypes(failures)
  const { exampleCount, runCount } = verifyExampleProjects(failures)
  verifyHeroMatchesInit(failures)
  verifyDelegationTranscript(failures)
  const symbolCount = verifySpecSymbols(failures)

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`FAIL: ${failure}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `verify-examples: OK (${exampleCount} projects validated, ${runCount} scripted runs passed, package grader checks passed, delegation transcript self-test passed, hero matches init demo, ${symbolCount} spec symbols verified)`,
  )
}

main()
