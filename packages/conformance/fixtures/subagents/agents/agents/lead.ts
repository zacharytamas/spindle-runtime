import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "lead",
  sideA: {
    prompt: "lead",
    stopOnResponse: true,
    subagents: [
      {
        agent: "researcher",
        initUserMessageProperty: "topic",
        initAgentNameProperty: "label",
      },
      {
        agent: "notes",
        as: "work_notes",
        maxInstances: 1,
        description: "Work notebook",
      },
      {
        agent: "notes",
        as: "home_notes",
      },
      {
        agent: "asker",
      },
      {
        agent: "auditor",
        parentCommunication: "explicit",
      },
      {
        agent: "watcher",
        hidden: true,
      },
      {
        agent: "helper",
        optional: "HELPER_ON",
      },
      {
        agent: "broken",
      },
      { agent: "finisher" },
      { agent: "quitter" },
      { agent: "drafter" },
      { agent: "crasher" },
      { agent: "wrecker" },
      { agent: "reporter" },
      { agent: "keeper" },
    ],
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs lead",
  hooks: ["record_child", "relay_before", "relay_after"],
})
