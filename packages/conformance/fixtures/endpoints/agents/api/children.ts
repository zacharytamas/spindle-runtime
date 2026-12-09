import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint((_request, state) => Response.json(state.children.map((child) => child.reference)))
