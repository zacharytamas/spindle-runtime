import { Effect, FileSystem, Layer, Option, Path } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { SqliteLive } from "#platform"
import { fail } from "#runtime/cli/flags.ts"
import type { CommandFailed } from "#runtime/cli/flags.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import type { Configuration } from "#runtime/execution/config-snapshot.ts"
import { databaseKey } from "#runtime/store/sealed.ts"
import { sealedLayer } from "#runtime/store/sqlite.ts"
import type { ProjectBinding, Stores } from "#runtime/store/sqlite.ts"
import { describeCause } from "#runtime/untrusted.ts"

// SQLite says only that it cannot open the file, so the command names a missing directory or a directory first. Design
// note rule 33: the key comes from the settings record a registry-backed command took at startup. A command without a
// registry reads the two settings here, once.
const databaseLayers = (filename: string, settings?: Configuration["settings"], projectRoot?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const problem = (cause: string) => fail(`cannot open the database ${filename}: ${cause}`)
    if (filename !== ":memory:") {
      const info = yield* Effect.option(fs.stat(filename))
      if (Option.isSome(info) && info.value.type === "Directory") {
        return yield* problem("it is a directory")
      }
      const directory = path.dirname(filename)
      if (!(yield* fs.exists(directory))) {
        return yield* problem(`the directory ${directory} does not exist`)
      }
    }
    const key = yield* databaseKey(filename, settings ?? (yield* takeSnapshot([])).settings)
    // Server rule 23: an in-memory database belongs to no project.
    const project = filename === ":memory:" ? undefined : projectRoot
    // Audit finding 10: the stores switch the file to WAL after the open is admitted.
    const refused = (error: SqlError) => problem(describeCause(error.cause.cause ?? error))
    return { sealed: sealedLayer(key, project), sqlite: SqliteLive({ filename, disableWAL: true }), refused }
  })

export const openDatabase = (filename: string, settings?: Configuration["settings"], projectRoot?: string) =>
  Layer.unwrap(
    Effect.map(databaseLayers(filename, settings, projectRoot), ({ sealed, sqlite, refused }) =>
      Layer.provide(sealed, sqlite).pipe(
        Layer.catchTag("SqlError", (error) =>
          Layer.effectContext<Stores | ProjectBinding, CommandFailed, never>(refused(error)),
        ),
      ),
    ),
  )

// The server and spindle key read api_keys through the stores' keyed client. recover reads the server lease through it
// (client API design note rule 2). Other commands never hold it.
export const openKeyedDatabase = (filename: string, settings?: Configuration["settings"], projectRoot?: string) =>
  Layer.unwrap(
    Effect.map(databaseLayers(filename, settings, projectRoot), ({ sealed, sqlite, refused }) =>
      Layer.provideMerge(sealed, sqlite).pipe(
        Layer.catchTag("SqlError", (error) =>
          Layer.effectContext<Stores | ProjectBinding | SqlClient, CommandFailed, never>(refused(error)),
        ),
      ),
    ),
  )
