import { parseInvoicePayload } from "../invoiceParser.js"

export function handleAuditLog(rawBody: string): string {
  const parsed = parseInvoicePayload(rawBody)
  return `audit:${String(parsed)}`
}
