export interface Order {
  readonly id: string
  readonly item: string
  readonly amountCents: number
  readonly daysSinceDelivery: number
  readonly finalSale: boolean
  readonly customerTier: "standard" | "vip"
}

export const ORDERS: Readonly<Record<string, Order>> = {
  "ORD-1001": {
    id: "ORD-1001",
    item: "Ceramic Mug",
    amountCents: 4500,
    daysSinceDelivery: 12,
    finalSale: false,
    customerTier: "standard",
  },
  "ORD-1002": {
    id: "ORD-1002",
    item: "Standing Desk Lamp",
    amountCents: 8000,
    daysSinceDelivery: 45,
    finalSale: false,
    customerTier: "standard",
  },
  "ORD-1003": {
    id: "ORD-1003",
    item: "Clearance Hoodie",
    amountCents: 3000,
    daysSinceDelivery: 5,
    finalSale: true,
    customerTier: "standard",
  },
  "ORD-1004": {
    id: "ORD-1004",
    item: "Espresso Machine",
    amountCents: 65_000,
    daysSinceDelivery: 10,
    finalSale: false,
    customerTier: "vip",
  },
}
