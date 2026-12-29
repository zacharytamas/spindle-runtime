#!/usr/bin/env node
import { SPEC_VERSION } from "@standardagents/spec"
import { ConfigProvider, Effect } from "effect"
import { Command } from "effect/cli"
import { isMain, PlatformLive, platformName, runMain } from "#platform"
import { addCommand } from "#runtime/cli/add.ts"
import { chatCommand } from "#runtime/cli/chat.ts"
import { packageVersion } from "#runtime/cli/flags.ts"
import { initCommand } from "#runtime/cli/init.ts"
import { invokeCommand } from "#runtime/cli/invoke.ts"
import { keyCommand } from "#runtime/cli/key.ts"
import { mcpCommand } from "#runtime/cli/mcp.ts"
import { runCommand } from "#runtime/cli/run.ts"
import { sendCommand } from "#runtime/cli/send.ts"
import { serveCommand } from "#runtime/cli/serve.ts"
import { skillCommand } from "#runtime/cli/skill.ts"
import { recoverCommand, statusCommand } from "#runtime/cli/status.ts"
import { toolsCommand } from "#runtime/cli/tools.ts"
import { typesCommand } from "#runtime/cli/types.ts"
import { validateCommand } from "#runtime/cli/validate.ts"
import { commandEnvironment } from "#runtime/execution/command-environment.ts"

export const spindle = Command.make("spindle").pipe(
  Command.withSubcommands([
    initCommand,
    addCommand,
    validateCommand,
    runCommand,
    chatCommand,
    sendCommand,
    statusCommand,
    recoverCommand,
    keyCommand,
    skillCommand,
    toolsCommand,
    invokeCommand,
    mcpCommand,
    typesCommand,
    serveCommand,
  ]),
)

if (isMain(import.meta)) {
  Effect.gen(function* () {
    const version = yield* packageVersion
    yield* Command.run(spindle, { version: `${version} (spec ${SPEC_VERSION}, platform ${platformName})` })
  }).pipe(Effect.provide([PlatformLive, ConfigProvider.layer(commandEnvironment)]), runMain)
}
