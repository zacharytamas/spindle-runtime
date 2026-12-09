export default {
  hook: "filter_messages",
  id: "limit_history",
  execute: async (_state: unknown, messages: unknown[]) => messages.slice(-20),
}
