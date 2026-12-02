export default {
  name: "relay",
  sideA: { human: true },
  sideB: { handler: "relay_child", subagents: [{ agent: "researcher", initUserMessageProperty: "topic" }] },
}
