import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { agents, models, prompts, tools } from "#code-reviewer/index.ts"
import { committed, halved, reviewer } from "#code-reviewer/test/fixture.ts"

const packageRoot = path.resolve(import.meta.dirname, "..")
const runtimeRoot = path.resolve(packageRoot, "../runtime")
const cli = path.join(runtimeRoot, "src/cli/main.ts")
const AGENT = "standardagent-code-reviewer/code_reviewer"
const runtimeVersion: string = JSON.parse(readFileSync(path.join(runtimeRoot, "package.json"), "utf8")).version

const run = (cwd: string, command: string, args: readonly string[]) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const definitionFiles = (kind: string) =>
  readdirSync(path.join(packageRoot, "agents", kind))
    .map((file) => file.replace(/\.ts$/u, ""))
    .toSorted()

describe("the published package", () => {
  let project = ""

  // Pack as the release workflow does: pnpm runs the prepack build and replaces workspace: ranges, which npm pack
  // leaves in place. Then install the archive the way a user would, with its peers beside it.
  beforeAll(() => {
    const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewer-package-")))
    const archive = "reviewer.tgz"
    run(packageRoot, "pnpm", ["pack", "--silent", "--out", path.join(scratch, archive)])
    project = path.join(scratch, "project")
    const installed = path.join(project, "node_modules/standardagent-code-reviewer")
    mkdirSync(installed, { recursive: true })
    mkdirSync(path.join(project, "agents"))
    mkdirSync(path.join(project, "node_modules/@standardagents"))
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ private: true, type: "module" }))
    run(installed, "tar", ["-xzf", path.join(scratch, archive), "--strip-components=1"])
    // The locked workspace supplies the peers offline. spindle-runtime resolves to source under spindle-source.
    for (const name of ["zod", "@standardagents/spec"]) {
      symlinkSync(realpathSync(path.join(packageRoot, "node_modules", name)), path.join(project, "node_modules", name))
    }
    symlinkSync(runtimeRoot, path.join(project, "node_modules/spindle-runtime"))
    return () => rmSync(scratch, { recursive: true, force: true })
  }, 120_000)

  it("registers every definition under agents/", () => {
    expect(Object.keys(agents).toSorted()).toStrictEqual(definitionFiles("agents"))
    expect(Object.keys(prompts).toSorted()).toStrictEqual(definitionFiles("prompts"))
    expect(Object.keys(models).toSorted()).toStrictEqual(definitionFiles("models"))
    expect(Object.keys(tools).toSorted()).toStrictEqual(definitionFiles("tools"))
  })

  it("ships JavaScript, the methodologies and the license, and no TypeScript source", () => {
    const installed = path.join(project, "node_modules/standardagent-code-reviewer")
    const manifest = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf8"))
    expect(manifest.private).toBeUndefined()
    expect(manifest.keywords).toContain("standardagent")
    expect(manifest.standardagent).toStrictEqual({ entryAgents: ["code_reviewer"] })
    // spindle add registers the reviewer from this table.
    expect(manifest.spindle).toStrictEqual({
      tools: {
        review_code: {
          agent: "code_reviewer",
          config_id: "spindle.code_reviewer",
          input: "structured",
          completion: "interactive",
        },
      },
    })
    // npm cannot install a workspace: range, so packing must have replaced every one with a version range.
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, range] of Object.entries<string>(manifest[field] ?? {})) {
        expect(range, `${field}.${name}`).not.toMatch(/^workspace:/u)
      }
    }
    expect(manifest.peerDependencies["spindle-runtime"]).toBe(`^${runtimeVersion}`)
    expect(readdirSync(installed).toSorted()).toStrictEqual([
      "LICENSE",
      "README.md",
      "dist",
      "methodologies",
      "package.json",
    ])
    expect(readdirSync(path.join(installed, "methodologies")).toSorted()).toStrictEqual([
      "NOTICE.md",
      "concurrency",
      "correctness",
      "security",
      "structure",
      "tests",
    ])
    const bundle = readFileSync(path.join(installed, "dist/index.js"), "utf8")
    expect(bundle).toContain('from "spindle-runtime/openai-compatible"')
    expect(bundle).not.toMatch(/(?:from |import\()"(?:#|[^"]*\.ts")/u)
  })

  it("validates as a Standard Agent package with one entry agent", () => {
    const listed = run(project, process.execPath, ["--conditions=spindle-source", cli, "validate", ".", "--list"])
    expect(listed).toContain("0 errors, 0 warnings")
    expect(listed).toMatch(
      new RegExp(`agent\\s+${AGENT}\\s+standardagent-code-reviewer\\s+code_reviewer\\s+entry`, "u"),
    )
    expect(listed).toContain("agents 1, prompts 1, tools 11, models 1")
  }, 60_000)

  it("reviews a change when an operator registers the installed agent", async () => {
    const repo = committed({ "src/average.js": halved })
    const server = await reviewer(
      repo.root,
      [
        { name: "inspect_changes" },
        { name: "load_methodology", args: { name: "correctness" } },
        { name: "read_diff" },
        { name: "record_assessment", args: { summary: "Adds half.", findings: [] } },
        { name: "finish_review", args: { verdict: "approve", summary: "Reviewed.", resolutions: [] } },
      ],
      {},
      { project, agent: AGENT },
    )
    try {
      const final = await server.review()
      // The bundled methodology loaded from the installed package, not from the checkout.
      expect(server.toolResults(2).at(-1)).toContain("# Correctness review")
      expect(final).toMatchObject({ status: "completed", result: { status: "complete", verdict: "approve" } })
    } finally {
      await server.close()
    }
  }, 90_000)
})
