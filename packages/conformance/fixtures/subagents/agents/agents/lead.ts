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
        initAttachmentsProperty: "files",
        initAgentNameProperty: "label",
      },
      {
        agent: "notes",
        as: "work_notes",
        scopedEnv: ["WORK_ID"],
        maxInstances: 1,
        description: "Work notebook",
      },
      {
        agent: "notes",
        as: "home_notes",
        scopedEnv: ["HOME_ID"],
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
      { agent: "standardagent-gate/gate", as: "gate" },
      { agent: "standardagent-gate/gate", as: "second_gate" },
      { agent: "finisher" },
      { agent: "quitter" },
      { agent: "drafter" },
      { agent: "crasher" },
      { agent: "wrecker" },
      { agent: "reporter" },
      { agent: "keeper" },
      { agent: "reviewer", blocking: true, maxInstances: 1, initUserMessageProperty: "topic" },
      { agent: "approver", blocking: true },
      { agent: "signer", blocking: true },
      { agent: "clerk", blocking: true },
      { agent: "planner", blocking: true },
      { agent: "step_limited", blocking: true },
      { agent: "drafter", as: "turn_limited", blocking: true },
      { agent: "broken", as: "broken_wait", blocking: true },
      { agent: "pauser", blocking: true, maxInstances: 1 },
    ],
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs lead",
  hooks: ["record_message", "record_birth", "record_child", "relay_before", "relay_after"],
})
