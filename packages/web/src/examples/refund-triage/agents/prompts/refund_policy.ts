import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "refund_policy",
  toolDescription: "Store refund policy rules",
  model: "default",
  prompt: [
    "Refund policy:",
    "1. Look up the order with lookup_order before deciding.",
    "2. If the order does not exist, deny_refund with amountCents 0.",
    "3. If finalSale is true, deny_refund with amountCents 0.",
    "4. If daysSinceDelivery is greater than 30, deny_refund with amountCents 0.",
    "5. If amountCents is greater than 50000, escalate with amountCents 0.",
    "6. Otherwise, approve_refund for the full order amountCents.",
  ].join("\n"),
})
