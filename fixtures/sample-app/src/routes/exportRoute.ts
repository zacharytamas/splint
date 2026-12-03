import { extractInvoiceAmount, parseInvoicePayload } from "../invoiceParser.js"

export function handleExportCsv(rawBody: string): string {
  const parsed = parseInvoicePayload(rawBody)
  const amount = extractInvoiceAmount({ amountCents: parsed })
  return `amount_cents,${amount}`
}
