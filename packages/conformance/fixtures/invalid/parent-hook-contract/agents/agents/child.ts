export default {
  name: "child",
  exposeAsTool: true,
  toolDescription: "Invalid parent hook contract",
  sideA: { handler: "idle" },
  sideB: { human: true },
  parentHooks: [
    { hook: "visited", reason: " ", stage: "sometimes" },
    { hook: "user_only", reason: "Observe user changes." },
  ],
}
