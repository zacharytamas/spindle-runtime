# Package API expert

Ask how to use the version of an npm package installed in your workspace. The agent searches its declarations and checks a short TypeScript example. Spindle returns a single text answer with the installed version and declaration locations.

For example, ask `{"package":"effect","question":"How do I create a successful effect?"}`. An answer for Effect 4.2.1 can look like this.

> effect@4.2.1
>
> Use Effect.succeed to wrap a value in a successful effect.
>
> ```ts
> import { Effect } from "effect"
> export const answer = Effect.succeed(42)
> ```
>
> dist/Effect.d.ts:1555

## Package and runtime

This is a Standard Agent with a Node-compatible filesystem requirement. The build bundles the Anthropic provider from this workspace and the Effect helpers it uses. The installed agent depends on `@standardagents/spec`, TypeScript and Zod. It has no runtime or peer dependency on `spindle-runtime`. The compiler loads only when the agent submits an example.

A host must supply the absolute workspace path as `workspace`, the project settings as `config` (an empty object works), and the caller's request as `input`. It should send the JSON request as the initial user message and read the session result. The tool alias, TOML files and MCP commands below are Spindle's way of supplying that contract.

## Try the unpublished package

Start at the repository root with Node 22.19 or later, npm and pnpm. Use a Spindle CLI that supports structured invocation. If you need the CLI from this checkout, run `pnpm build` after installing dependencies and use `node packages/runtime/dist/cli/main.js` in place of `spindle` from the repository root.

```sh
pnpm install --frozen-lockfile
host=$(mktemp -d)
mkdir "$host/agents"
echo '{"private":true}' > "$host/package.json"
(cd packages/package-api-expert && npm pack --pack-destination "$host")
(cd "$host" && npm install --ignore-scripts ./standardagent-package-api-expert-*.tgz)
spindle validate --package "$host"/standardagent-package-api-expert-*.tgz --list
```

The following creates an isolated operator file for this shell. For a lasting installation, choose a persistent directory and copy the registration into your operator configuration, normally `~/.config/spindle/config.toml`. Use the absolute path to the project containing `node_modules` as `project`.

```sh
cat > "$host/config.toml" <<EOF_CONFIG
[tools.ask_package]
project = "$host"
agent = "standardagent-package-api-expert/package_api_expert"
config_id = "package_api_expert"
input = "structured"
completion = "session"
EOF_CONFIG
export SPINDLE_CONFIG="$host/config.toml"
spindle tools describe ask_package --json
```

Discovery needs no API key. Invocations use Claude Haiku 4.5 via Anthropic and can incur charges. Supply `ANTHROPIC_API_KEY` in the environment or add a route for `anthropic` and `claude-haiku-4-5` to the selected operator file. The model can see your question, declaration excerpts and diagnostics. Use trusted workspaces and packages.

Run this from a repository with Effect installed, or change the package and question. The workspace is independent of the expert installation.

```sh
spindle invoke ask_package --workspace "$PWD" \
  --input '{"package":"effect","question":"How do I create a successful effect?"}'
```

For Codex or Claude Code, launch `spindle mcp --workspace /absolute/project/path` as a stdio server. Pass the same operator file and provider environment to the server. It exposes `ask_package` with the same arguments as the CLI.

## Customize an answer

Use a bare package name such as `effect` or `@scope/name`. If you installed `validation@npm:zod@4.6.7`, ask for `validation`. Examples import from `validation` and the answer identifies `zod@4.6.7 (installed as validation)`. Mention subpaths in the question. Set `include_examples` to `false` to omit the code block. The compiler still checks the example.

The registration's `config_id` binds the workspace. Optionally include this table in the workspace root's `agents.toml` for additional explanation. The default is `"brief"`.

```toml
[agents.package_api_expert]
format = "explained"
```

## What verification covers

- The tools look for the nearest matching package in `node_modules` from the workspace upward. They reuse one package inventory per execution. Search returns one-based file, line and column locations for matches, including those on long lines. They follow package links such as pnpm installations and search bundled `.d.ts`, `.d.mts` and `.d.cts` files. Separate `@types` packages and Yarn Plug'n'Play are outside this example.
- The finishing tool checks the submitted example in memory using TypeScript 6, strict NodeNext ESM settings, no emit and `skipLibCheck`. It sends diagnostics back to the agent for another attempt. Module references in the example must name the requested package or its subpaths. The tool cites resolved call signatures and follows re-exports, using a public export location when the definition belongs to a dependency. The renderer adds the checked example separately from the single-line prose fields.
- No example is executed. Type checking cannot prove the model's explanation, runtime behavior or compatibility with a custom tsconfig. Missing packages or missing bundled declarations produce an availability message. Exhausting the 16-step budget can leave the caller without a result.

Run `pnpm exec vitest run packages/package-api-expert` from the repo root for offline tests. The integration test packs the agent, links only its production dependencies, and runs the source CLI against a scripted local Anthropic endpoint.
