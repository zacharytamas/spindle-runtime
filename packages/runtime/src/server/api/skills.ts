import { Data, Effect, Schema } from "effect"
import { HttpServerResponse } from "effect/http"
import { takePack } from "#runtime/execution/skills.ts"
import { jsonBody } from "#runtime/server/body.ts"
import type { SkillsRoute } from "#runtime/server/routes.ts"
import { shared, SkillStore } from "#runtime/store/SkillStore.ts"

class SkillRefused extends Data.TaggedError("SkillRefused")<{ readonly code: "invalid_body" | "skill_not_found" }> {}

const installBody = jsonBody(
  Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })) }),
)
const enabledBody = jsonBody(Schema.Struct({ enabled: Schema.Boolean }))

const ok = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { status: 200 })

// M7 design note rule 17: the administrator's shared library. GET lists it, POST installs or replaces a pack by its
// frontmatter name, PATCH {name} enables or disables one, and DELETE {name} removes one. The caller was checked first.
export const sharedSkills = Effect.fnUntraced(function* (
  method: string,
  route: SkillsRoute,
  query: URLSearchParams,
  bytes: Uint8Array,
) {
  const skills = yield* SkillStore
  if (route.kind === "skills") {
    if (method === "GET") {
      return ok({ skills: yield* skills.list(shared, query.get("includeDisabled") === "true") })
    }
    const { files } = yield* installBody(bytes)
    const pack = yield* Effect.mapError(takePack(files), () => new SkillRefused({ code: "invalid_body" }))
    return ok({ skill: yield* skills.install(shared, pack) })
  }
  const { name } = route
  if (method === "PATCH") {
    const { enabled } = yield* enabledBody(bytes)
    if (!(yield* skills.setEnabled(shared, name, enabled))) {
      return yield* new SkillRefused({ code: "skill_not_found" })
    }
    return ok({ name, enabled })
  }
  if (!(yield* skills.remove(shared, name))) {
    return yield* new SkillRefused({ code: "skill_not_found" })
  }
  return ok({ name, removed: true })
})
