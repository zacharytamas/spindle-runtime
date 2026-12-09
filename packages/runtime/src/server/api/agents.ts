import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { backingOf } from "#runtime/execution/creatable.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { Registry } from "#runtime/registry/service.ts"
import { Unpublishable } from "#runtime/server/api/thread.ts"

// Client API section 5 and design note rule 15: the creatable set, or its primary agents for primary=true. title falls
// back to the name, and primary is false only when the definition sets primary: false. Rule 13: no thread reads the
// list, so its labels are projected with the registry's declared secrets, and a stable identifier that one would change
// refuses the whole list.
export const agentList = (primaryOnly: boolean) =>
  Effect.gen(function* () {
    const known = newSecrets()
    yield* learnRegistrySecrets(known)
    const text = redactor(known.values)
    const agents = []
    for (const [id, agent] of (yield* Registry).facts.creatable) {
      const { name, title, description, icon, primary, sideA, sideB } = agent.value
      if (primaryOnly && primary === false) {
        continue
      }
      if (text(id) !== id || text(name) !== name) {
        return yield* new Unpublishable()
      }
      agents.push({
        id,
        name,
        title: text(title ?? name),
        description: typeof description === "string" ? text(description) : null,
        icon: typeof icon === "string" ? text(icon) : null,
        primary: primary !== false,
        side_a_backing: backingOf(sideA),
        side_b_backing: backingOf(sideB),
      })
    }
    return HttpServerResponse.jsonUnsafe({ agents }, { status: 200 })
  })
