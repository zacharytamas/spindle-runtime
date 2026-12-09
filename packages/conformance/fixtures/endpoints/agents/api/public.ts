import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint((_req, _state, _params, auth) => Response.json(auth), { access: "public" })
