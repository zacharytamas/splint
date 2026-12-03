import { InvoiceSchema } from "./schemas.js"

export function parseInvoicePayload(raw: string): unknown {
  const decoded = JSON.parse(raw) as { id?: string; amountCents?: number }
  return {
    schema: InvoiceSchema.id,
    payload: decoded
  }
}

export function extractInvoiceAmount(payload: Record<string, unknown>): number {
  const candidate = payload["amountCents"]
  if (typeof candidate === "number") {
    return candidate
  }
  return 0
}
