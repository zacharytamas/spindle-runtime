import { defineThreadEndpoint } from "@standardagents/spec"

export const route = (label: string) =>
  defineThreadEndpoint(
    (req, state, params) => Response.json({ label, method: req.method, thread: state.threadId, params }),
    { access: "public" },
  )

export const identity = defineThreadEndpoint(async (_req, state, _params, auth) => {
  await state.setValue("private-called", true)
  return Response.json(auth)
})
