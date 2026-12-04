import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "hub",
  env: { LABEL: "Notebook", ABOUT: "Records work", NEST: "yes" },
  sideA: {
    prompt: "lead",
    stopOnResponse: true,
    subagents: [
      {
        agent: "hub_branch",
        scopedEnv: ["LABEL"],
        immediate: { nameEnv: "LABEL", descriptionEnv: "ABOUT", scopedEnv: ["NEST"] },
      },
      { agent: "hub_leaf", as: "sibling", immediate: true },
    ],
  },
  sideB: { human: true },
  hooks: ["record_start"],
})
