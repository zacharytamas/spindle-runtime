import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Record the final refund decision and end the turn.",
  args: z.object({
    action: z.enum(["approve_refund", "deny_refund", "escalate"]),
    orderId: z.string().describe("Order ID from the ticket"),
    amountCents: z.number().int().min(0).describe("Refund amount in cents, or 0 when not approved"),
    reason: z.string().describe("Short policy reason for the audit log"),
    customerReply: z.string().describe("Concise reply shown to the customer"),
  }),
  execute: async (state, args) => {
    await state.setValue("decision", {
      action: args.action,
      orderId: args.orderId.trim().toUpperCase(),
      amountCents: args.amountCents,
      reason: args.reason,
    })
    return {
      status: "success",
      result: JSON.stringify({
        action: args.action,
        orderId: args.orderId,
        amountCents: args.amountCents,
        customerReply: args.customerReply,
      }),
    }
  },
})
