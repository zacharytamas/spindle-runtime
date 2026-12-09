import { defineThreadEndpoint } from "@standardagents/spec"

export default defineThreadEndpoint(
  async (_req, state) => {
    const { messages } = await state.getMessages({ order: "asc" })
    return Response.json({
      exportedAt: new Date().toISOString(),
      thread: { id: state.threadId, agent: state.agentId, user: state.userId, createdAt: state.createdAt },
      messages,
    })
  },
  { access: "public" },
)
