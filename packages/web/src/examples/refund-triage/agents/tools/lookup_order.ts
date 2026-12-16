import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { ORDERS } from "../../data/orders.ts"

export default defineTool({
  description: "Look up an order by ID and return its amount in cents, delivery age, and flags.",
  args: z.object({
    orderId: z.string().describe("Order ID such as ORD-1001"),
  }),
  execute: async (_state, { orderId }) => {
    const order = ORDERS[orderId.trim().toUpperCase()]
    if (order === undefined) {
      return { status: "error", result: `Order ${orderId} not found.` }
    }
    return { status: "success", result: JSON.stringify(order) }
  },
})
