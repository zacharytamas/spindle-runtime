# spindle-runtime

## 0.2.0

### Minor Changes

- 7d00209: Run a registered agent with `spindle invoke <alias> -m "your question"`. Select a workspace with `--workspace`, set a deadline with `--timeout`, or request a machine-readable answer with `--json`. Agents that opt in through `config_id` receive project settings from the workspace's `agents.toml`.
- 9ba8e7a: Run `spindle mcp --workspace /path/to/repo` to expose registered agents as individual MCP tools over stdio. Codex and Claude Code can discover each tool's input schema and call it with a message or a structured object. The server reads workspace settings on each call.
- 123d9a1: Register agent tool aliases in `~/.config/spindle/config.toml` alongside provider routes. Run `spindle tools list` to inspect the registrations without loading project code.
- 2d49462: Route built-in model providers through your own compatible endpoints in `~/.config/spindle/config.toml`. Inspect the selected connections with `spindle validate --routes`.
- 7ac8f89: Register and list agent tools with `input = "structured"` in the operator file. The runtime validates structured tool arguments together with any workspace settings and sends only the caller’s JSON as the human message. Inspect the public schema with `spindle tools describe <alias> --json` and pass an object with `spindle invoke <alias> --input` inline or from stdin with `--input -`. Message tools still accept `-m`.
- f6f4ed6: Run `spindle validate --package` before publishing an agent to npm. Pass a built package directory or a `.tgz` archive to check the installed definitions, entry agents, and local dependencies.

## 0.1.1

### Patch Changes

- 74f7d19: Use `npm install` in the next steps printed by `spindle init` so the starter works without pnpm.

## 0.1.0

### Minor Changes

- Initial release of Spindle, a self-hosted runtime for Standard Agent Specification 0.2.0 on Node and Bun, with the `spindle` CLI.
