export type BillingTier = "starter" | "growth" | "enterprise"

export interface Customer {
  readonly id: string
  readonly email: string
  readonly tier: BillingTier
}

export interface Invoice {
  readonly id: string
  readonly customerId: string
  readonly amountCents: number
  readonly currency: "USD" | "EUR"
}

export const CustomerSchema = {
  id: "string",
  email: "string",
  tier: ["starter", "growth", "enterprise"] as const
}

export const InvoiceSchema = {
  id: "string",
  customerId: "string",
  amountCents: "number",
  currency: ["USD", "EUR"] as const
}

export function formatInvoiceTotal(invoice: Invoice): string {
  return `${invoice.currency} ${(invoice.amountCents / 100).toFixed(2)}`
}
