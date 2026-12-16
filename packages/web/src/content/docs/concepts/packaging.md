---
title: Packaging and distribution
description: Package reusable Standard Agent libraries for npm or local agents/packed folders, control visibility with entryAgents, and verify archives before publishing.
---

Standard Agent Specification 0.2.0 lets teams publish agents, prompts, tools, hooks, handlers, and effects as installable npm packages or local bundled folders. Spindle resolves packaged definitions cleanly alongside local project files without colliding names.

## How Spindle discovers packages

Spindle discovers packages from two locations when loading a project:

1. **Local packed folders** under `agents/packed/<pkg>/` inside the project directory.
2. **Installed npm dependencies** whose `package.json` includes `"standardagent"` inside its `"keywords"` array.

Each package exports compiled definitions together with metadata describing its package identity and public entry points.

## Visibility and namespace isolation

Packaged definitions live in their package's namespace rather than polluting the root project's global names.

- **`global`** applies to definitions authored directly inside the project's own `agents/` folder.
- **`entry`** applies to agents listed in the package's `entryAgents` metadata (`standardagent.entryAgents` in `package.json` matching `__meta.entryAgents`). Entry agents can be started directly, used by parent agents via qualified names (`pkg/agent` or `@scope/pkg/agent`), and discovered in `spindle validate --list`.
- **`internal`** applies to helper prompts, tools, models, hooks, handlers, effects, and non-entry agents inside a package. Internal items remain invisible outside their package so two packages can both define a prompt named `summarizer` or a tool named `fetch_doc` without conflict.

When a package agent sets `exposeAsTool: true` and appears in `entryAgents`, host prompts can reference it in `tools` using its qualified name (`pkg/agent` or `@scope/pkg/agent`).

:::note[Visibility follows `entryAgents`]
In `@standardagents/spec`, the doc comment on `isVisibleInNamespace` describes its boolean argument as `exposeAsTool`. Per Standard Agent Specification 0.2.0, Spindle ties package visibility strictly to `__meta.entryAgents`, and treats `exposeAsTool` as the separate opt-in for calling an agent as a tool.
:::

## Pre-publish checks with `spindle validate --package`

Missing build files, unbundled workspace dependencies, and `package.json` mismatches are common packaging bugs that local monorepo imports often hide. Run `spindle validate --package` before publishing to npm or sharing a tarball:

```sh
spindle validate --package ./dist --list
spindle validate --package ./standardagent-demo-1.0.0.tgz --json
```

When given a directory, Spindle runs `npm pack`, installs the generated `.tgz` archive into an isolated temporary project with lifecycle scripts disabled, and loads its definitions as an installed dependency.

Every packaged distribution must satisfy three portability rules:

1. `standardagent.entryAgents` in `package.json` must match `__meta.entryAgents` exactly. A mismatch triggers a warning during ordinary validation and fails `--package` validation with exit code `1`.
2. Required local dependencies (and transitive dependencies of bundled packages) must be bundled or published to a registry rather than pointing to `workspace:*` or `file:` links. Peer dependencies marked optional in `peerDependenciesMeta` are exempt.
3. All definition files and imports referenced at load time must be included in `package.json`'s `"files"` list.

:::caution[Only validate trusted packages]
Spindle sets `--ignore-scripts` and overrides the npm script shell with `/usr/bin/true` during temporary installation. However, definition validation still imports the package's JavaScript modules and runs their definition builders in-process.
:::
