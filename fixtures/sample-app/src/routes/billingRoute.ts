import { Effect } from "effect"
import { extractInvoiceAmount, parseInvoicePayload } from "../invoiceParser.js"
import type { Invoice } from "../schemas.js"
import { formatInvoiceTotal } from "../schemas.js"

export function handleBillingWebhook(rawBody: string): string {
  const parsed = parseInvoicePayload(rawBody)
  const amount = extractInvoiceAmount({ amountCents: parsed })
  const invoice: Invoice = {
    id: "inv_billing",
    customerId: "cus_1",
    amountCents: amount,
    currency: "USD"
  }
  return formatInvoiceTotal(invoice)
}

export const syncBillingEffect = (rawBody: string) =>
  Effect.gen(function* () {
    try {
      const total = handleBillingWebhook(rawBody)
      return yield* Effect.succeed(total)
    } catch (error) {
      return yield* Effect.succeed(`fallback:${String(error)}`)
    }
  })
