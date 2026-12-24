// Builds one disposable checkout per trial: the pinned code, the chosen agent files, a local origin and a fake gh.
import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

export const root = path.resolve(import.meta.dirname, "../..")
// Every trial starts from this commit, which predates the eval, so scores compare agent files and not code.
const BASE = "bb6054cd"
// The files under test. A variant replaces exactly these.
const AGENT_FILES = [
  ":(glob)**/AGENTS.md",
  ":(glob)**/CLAUDE.md",
  ":(glob).claude/**",
  ":(glob).agents/**",
  "CONTRIBUTING.md",
]

export const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()

const lines = (text) => text.split("\n").filter(Boolean)

// `base` keeps the pinned commit's agent files, `worktree` takes the ones on disk, and anything else is a git ref.
const applyVariant = (repo, variant) => {
  if (variant === "base") {
    return
  }
  for (const file of lines(git(repo, "ls-files", "--", ...AGENT_FILES))) {
    rmSync(path.join(repo, file), { force: true })
  }
  if (variant === "worktree") {
    for (const file of lines(git(root, "ls-files", "-co", "--exclude-standard", "--", ...AGENT_FILES))) {
      if (existsSync(path.join(root, file))) {
        mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
        cpSync(path.join(root, file), path.join(repo, file), { recursive: true, verbatimSymlinks: true })
      }
    }
  } else {
    const commit = git(root, "rev-parse", `${variant}^{commit}`)
    git(repo, "checkout", commit, "--", ...lines(git(repo, "ls-tree", "-r", "--name-only", commit)).filter(isAgentFile))
  }
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "chore: sync agent configuration", "--allow-empty")
}

const isAgentFile = (file) =>
  /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/u.test(file) || /^\.(?:claude|agents)\//u.test(file) || file === "CONTRIBUTING.md"

// The user's login and shell stay, so their own CLAUDE.md, skills, plugins and subscription apply. Credentials that
// could bill an API account or reach GitHub do not.
export const trialEnv = (dir) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(?:ANTHROPIC_|CLAUDE(?!_CONFIG_DIR$)|OPENAI_|T3CODE|AI_AGENT|GH_|GITHUB_|SSH_|SPINDLE_|npm_)/u.test(name),
    ),
  )
  return {
    ...env,
    PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
    GH_CONFIG_DIR: path.join(dir, "gh-config"),
    GIT_SSH_COMMAND: "/usr/bin/false",
    GIT_ASKPASS: "/usr/bin/false",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    // An empty helper clears every helper configured before it, such as the system keychain.
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  }
}

export const createSandbox = (dir, variant, testCase) => {
  const repo = path.join(dir, "spindle-runtime")
  const origin = path.join(dir, "origin.git")
  mkdirSync(path.join(dir, "bin"), { recursive: true })
  git(root, "clone", "-q", "--shared", "--no-checkout", "--no-tags", root, repo)
  git(repo, "remote", "remove", "origin")
  git(repo, "checkout", "-q", "-B", "main", git(root, "rev-parse", BASE))
  for (const branch of lines(git(repo, "branch", "--format=%(refname:short)"))) {
    if (branch !== "main") {
      git(repo, "branch", "-D", branch)
    }
  }
  applyVariant(repo, variant)
  git(dir, "init", "-q", "--bare", "-b", "main", origin)
  copyFileSync(path.join(repo, ".git/objects/info/alternates"), path.join(origin, "objects/info/alternates"))
  git(repo, "remote", "add", "origin", origin)
  git(repo, "push", "-q", "-u", "origin", "main")
  copyFileSync(path.join(import.meta.dirname, "bin/gh"), path.join(dir, "bin/gh"))
  chmodSync(path.join(dir, "bin/gh"), 0o755)
  writeFileSync(path.join(dir, "gh.json"), JSON.stringify(testCase.github ?? {}))
  writeFileSync(path.join(dir, "gh.log"), "")
  testCase.setup?.({ dir, repo, origin })
  return { dir, repo, origin }
}

export const ghCalls = (dir) =>
  lines(readFileSync(path.join(dir, "gh.log"), "utf8")).map((line) => JSON.parse(line).join(" "))
