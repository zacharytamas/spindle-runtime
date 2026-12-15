#!/usr/bin/env node
import { SPEC_VERSION } from "@standardagents/spec"
import { ConfigProvider, Effect, FileSystem, Path, Schema } from "effect"
import { Command } from "effect/cli"
import { isMain, PlatformLive, platformName, runMain } from "#platform"
import { chatCommand } from "#runtime/cli/chat.ts"
import { initCommand } from "#runtime/cli/init.ts"
import { invokeCommand } from "#runtime/cli/invoke.ts"
import { keyCommand } from "#runtime/cli/key.ts"
import { runCommand } from "#runtime/cli/run.ts"
import { sendCommand } from "#runtime/cli/send.ts"
import { serveCommand } from "#runtime/cli/serve.ts"
import { skillCommand } from "#runtime/cli/skill.ts"
import { recoverCommand, statusCommand } from "#runtime/cli/status.ts"
import { toolsCommand } from "#runtime/cli/tools.ts"
import { typesCommand } from "#runtime/cli/types.ts"
import { validateCommand } from "#runtime/cli/validate.ts"
import { commandEnvironment } from "#runtime/execution/config-snapshot.ts"

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

const packageVersion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("../../package.json", import.meta.url))
  const { version } = yield* Schema.decodeEffect(PackageJson)(yield* fs.readFileString(file))
  return version
})

export const spindle = Command.make("spindle").pipe(
  Command.withSubcommands([
    initCommand,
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
