# Spindle

Spindle runs [Standard Agent Specification](https://standardagentspec.org/) 0.2.0 projects on Node and Bun. Run an agent locally or serve conversations over HTTP and WebSocket with SQLite storage.

## Run your first agent

Use Node.js 22.19.0 or later. The sample supplies the model responses, so you can run it without an API key.

```sh
npm install -g spindle-runtime
spindle init demo
cd demo
npm install
spindle validate . --list
spindle run demo --script scripts/sample.json -m "Save status as ready"
```

The agent calls `save_note` and reports `Saved status as ready.`

For a one-off command, use `npx spindle-runtime --help`. The npm package named `spindle` belongs to another project.

See the [project README](https://github.com/zacharytamas/spindle-runtime#readme) for persistence, server setup, and provider configuration.
