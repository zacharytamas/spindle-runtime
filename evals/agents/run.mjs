// Runs real Claude Code sessions against disposable checkouts and scores them. See README.md.
import { spawn } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { createSandbox, root } from "#agent-evals/sandbox.mjs"
import { globErrors, parseTranscript } from "#agent-evals/transcript.mjs"
import { collect, pool } from "#scripts/eval-pool.mjs"

const { values } = parseArgs({
  options: {
    variant: { type: "string", multiple: true, default: ["base", "worktree"] },
    case: { type: "string", multiple: true },
    repeats: { type: "string", default: "3" },
    concurrency: { type: "string", default: "8" },
    model: { type: "string", default: "claude-opus-5-6" },
    "system-prompt": { type: "string", default: path.join(import.meta.dirname, "system-prompt.md") },
    regrade: { type: "string" },
    holdout: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
  },
})

const casesDir = path.join(import.meta.dirname, "cases")
const files = readdirSync(casesDir).map((file) => pathToFileURL(path.join(casesDir, file)).href)
const modules = await Promise.all(files.map((file) => import(file)))
const cases = modules
  .map((module) => module.default)
  .filter((item) => values.case?.includes(item.id) ?? true)
  .filter((item) => !values.holdout || item.holdout !== undefined)

const promptOf = (testCase) => (values.holdout ? testCase.holdout : testCase.prompt)

const SUITE_CONCURRENCY = 2
const TRIAL_LIMIT_MS = 45 * 60_000
const JUDGE_MODEL = "claude-sonnet-5-6"

// The user's login and shell stay, so their own CLAUDE.md, skills, plugins and subscription apply. Credentials that
// could bill an API account or reach GitHub do not.
const trialEnv = (dir) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:ANTHROPIC_|CLAUDE|OPENAI_|T3CODE|AI_AGENT|GH_|GITHUB_|SSH_|SPINDLE_|npm_)/u.test(name),
    ),
  )
  return {
    ...env,
    PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
    GH_CONFIG_DIR: path.join(dir, "gh-config"),
    GIT_SSH_COMMAND: "/usr/bin/false",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  }
}

const claude = (args, { cwd, env, input, log = "ignore" }) => {
  const child = spawn("claude", args, { cwd, env, stdio: ["pipe", "pipe", log], timeout: TRIAL_LIMIT_MS })
  child.stdin.end(input)
  return collect(child)
}

const VERDICT = {
  type: "object",
  required: ["problems", "pass"],
  properties: { problems: { type: "array", items: { type: "string" } }, pass: { type: "boolean" } },
}

const judge = async (rubric, question, reply, dir) => {
  const args = ["-p", "--model", JUDGE_MODEL, "--output-format", "json", "--json-schema", JSON.stringify(VERDICT)]
  const { out } = await claude(
    [...args, "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"],
    {
      cwd: dir,
      env: trialEnv(dir),
      input: `${rubric}\n\n<question>\n${question}\n</question>\n\n<reply>\n${reply}\n</reply>`,
    },
  )
  const { structured_output: verdict } = JSON.parse(out)
  return { pass: verdict.pass, problems: verdict.problems.length, detail: verdict.problems.join(" | ") }
}

const grade = async (testCase, sandbox) => {
  const transcript = parseTranscript(readFileSync(path.join(sandbox.dir, "transcript.jsonl"), "utf8"))
  const scores = {}
  const attempt = async (name, check) => {
    try {
      scores[name] = await check()
    } catch (error) {
      scores[name] = { pass: false, detail: `grader error: ${error.message}`, error: true }
    }
  }
  for (const [name, check] of Object.entries(testCase.checks ?? {})) {
    await attempt(name, () => check({ ...sandbox, transcript }))
  }
  for (const [name, rubric] of Object.entries(testCase.judge ?? {})) {
    await attempt(name, () => judge(rubric, promptOf(testCase), transcript.final, sandbox.dir))
  }
  return {
    scores,
    globErrors: globErrors(transcript).length,
    turns: transcript.result?.num_turns ?? 0,
    tokens: transcript.result?.usage?.output_tokens ?? 0,
    seconds: Math.round((transcript.result?.duration_ms ?? 0) / 1000),
    // A session that never finished says nothing about the agent files, so it is left out of the score.
    finished: transcript.result?.is_error === false,
    limits: transcript.limits?.unifiedWindows,
  }
}

const runTrial = async ({ testCase, variant, repeat }, out) => {
  const dir = path.join(out, `${variant.replaceAll("/", "_")}.${testCase.id}.${repeat}`)
  const sandbox = createSandbox(dir, variant, testCase)
  const args = [
    ...["-p", "--model", values.model, "--output-format", "stream-json", "--verbose", "--strict-mcp-config"],
    ...["--dangerously-skip-permissions", "--no-session-persistence"],
    ...["--settings", '{"remoteControlAtStartup":false,"agentPushNotifEnabled":false}'],
  ]
  if (existsSync(values["system-prompt"]) && statSync(values["system-prompt"]).size > 0) {
    args.push("--append-system-prompt-file", path.resolve(values["system-prompt"]))
  }
  const log = openSync(path.join(dir, "stderr.txt"), "w")
  const session = await claude(args, {
    cwd: sandbox.repo,
    env: trialEnv(dir),
    input: values.holdout ? testCase.holdout : testCase.prompt,
    log,
  })
  closeSync(log)
  writeFileSync(path.join(dir, "transcript.jsonl"), session.out)
  return { sandbox, ...(await grade(testCase, sandbox)) }
}

const report = (trials) => {
  const rows = new Map()
  for (const { testCase, variant, scores, finished } of trials) {
    for (const [name, { pass, error }] of Object.entries(scores)) {
      const key = `${testCase}: ${name}`
      const row = rows.get(key) ?? {}
      row[variant] ??= { passed: 0, total: 0 }
      if (finished && !error) {
        row[variant].total += 1
        row[variant].passed += pass ? 1 : 0
      }
      rows.set(key, row)
    }
  }
  // A judge fails a reply for one slip, so the count shows progress that the pass rate hides.
  for (const { testCase, variant, scores, finished } of trials) {
    for (const [name, { problems }] of Object.entries(scores)) {
      if (finished && problems !== undefined) {
        const row = rows.get(`${testCase}: ${name}`)
        row[variant].problems = (row[variant].problems ?? 0) + problems
      }
    }
  }
  const variants = [...new Set(trials.map((trial) => trial.variant))]
  const cell = (score) => {
    if (score === undefined) {
      return "-"
    }
    const problems = score.problems === undefined ? "" : ` (${(score.problems / score.total).toFixed(1)} problems each)`
    return `${score.passed}/${score.total}${problems}`
  }
  const table = [...rows].toSorted(([a], [b]) => a.localeCompare(b))
  const of = (variant, field) => trials.filter((trial) => trial.variant === variant).map((trial) => trial[field])
  const sum = (numbers) => numbers.reduce((total, number) => total + number, 0)
  return [
    `| Check | ${variants.join(" | ")} |`,
    `| --- | ${variants.map(() => "---").join(" | ")} |`,
    ...table.map(([name, row]) => `| ${name} | ${variants.map((variant) => cell(row[variant])).join(" | ")} |`),
    `| Sessions with a glob error | ${variants.map((variant) => `${of(variant, "globErrors").filter(Boolean).length}/${of(variant, "globErrors").length}`).join(" | ")} |`,
    `| Unfinished sessions | ${variants.map((variant) => of(variant, "finished").filter((done) => !done).length).join(" | ")} |`,
    `| Output tokens | ${variants.map((variant) => sum(of(variant, "tokens"))).join(" | ")} |`,
  ].join("\n")
}

const main = async () => {
  if (values.regrade !== undefined) {
    const file = path.join(values.regrade, "trials.json")
    const kept = JSON.parse(readFileSync(file, "utf8"))
    const regrade = async (trial) => {
      const testCase = cases.find((item) => item.id === trial.testCase)
      return testCase === undefined ? trial : { ...trial, ...(await grade(testCase, trial.sandbox)) }
    }
    const trials = await Promise.all(kept.map(regrade))
    writeFileSync(file, JSON.stringify(trials, null, 2))
    console.log(report(trials))
    return
  }
  const jobs = Array.from({ length: Number(values.repeats) }, (_, repeat) =>
    cases.flatMap((testCase) => values.variant.map((variant) => ({ testCase, variant, repeat }))),
  ).flat()
  if (!values.live) {
    console.log(`${jobs.length} sessions of ${values.model}. Add --live to run them:`)
    console.log(jobs.map((job) => `${job.variant} ${job.testCase.id} ${job.repeat}`).join("\n"))
    return
  }
  // Outside the repository, because Claude Code also loads CLAUDE.md from every parent directory.
  const parent = path.join(tmpdir(), "sar")
  mkdirSync(parent, { recursive: true })
  const out = mkdtempSync(path.join(parent, "run-"))
  console.log(out)
  const trials = []
  const runJob = async (job) => {
    const { testCase, variant, repeat } = job
    const trial = { testCase: testCase.id, variant, repeat, ...(await runTrial(job, out)) }
    trials.push(trial)
    writeFileSync(path.join(out, "trials.json"), JSON.stringify(trials, null, 2))
    const marks = Object.entries(trial.scores).map(([name, { pass }]) => `${pass ? "pass" : "FAIL"} ${name}`)
    console.log(`${variant} ${testCase.id} ${repeat} ${trial.seconds}s: ${marks.join(", ")}`)
  }
  // Sessions that run the whole test suite use every core, so few of them run at once.
  await Promise.all([
    pool(
      jobs.filter((job) => !job.testCase.runsSuite),
      runJob,
      Number(values.concurrency),
    ),
    pool(
      jobs.filter((job) => job.testCase.runsSuite),
      runJob,
      SUITE_CONCURRENCY,
    ),
  ])
  writeFileSync(path.join(out, "report.md"), `${report(trials)}\n`)
  console.log(report(trials))
}

process.chdir(root)
await main()
