import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "refund_triage",
  toolDescription: "Triage customer refund requests against store policy",
  model: "default",
  prompt: [
    {
      type: "text",
      content:
        "You triage customer refund requests. Never guess order details. Always finish by calling record_decision.\n\n",
    },
    { type: "include", prompt: "refund_policy" },
  ],
  tools: ["lookup_order", "record_decision"],
  toolChoice: "required",
  includeChat: true,
})
