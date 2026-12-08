import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "bootstrap_parent",
  hooks: ["bootstrap_birth"],
  sideA: {
    prompt: "assistant",
    subagents: [
      {
        agent: "bootstrap_worker",
        as: "work",
        scopedEnv: ["BOOT_VALUE"],
        initUserMessageProperty: "topic",
        initAttachmentsProperty: "files",
        parentCommunication: "explicit",
      },
    ],
  },
  sideB: { human: true },
})
