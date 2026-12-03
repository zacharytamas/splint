import { defineConfig, evidence, presets } from "../../src/index.js"

export default defineConfig({
  presets: [presets.antiSlopStrict()],
  handlers: [
    {
      id: "sample-app/invoice-unknown-return",
      match: { category: "plugin", message: "exposes `unknown` to its caller" },
      include: ["src/invoiceParser.ts"],
      weight: 3,
      plan: () => ({
        title: "Decode invoices at the parser boundary using `InvoiceSchema`",
        intent:
          "Returning `unknown` from `invoiceParser.ts` forces every route handler to guess the invoice contract.",
        preferred:
          "Decode raw JSON into `Invoice` using `InvoiceSchema` from `src/schemas.ts` inside `parseInvoicePayload`.",
        remediationHint:
          "Return a validated `Invoice` from `parseInvoicePayload` using `src/schemas.ts`.",
        evidence: [
          evidence.enclosingSymbol(),
          evidence.callers({ includeTests: false }),
          evidence.callees({ includeSignatures: true }),
          evidence.moduleExports("src/schemas.ts"),
          evidence.symbol("src/schemas.ts", "Invoice"),
          evidence.exampleImporters("./schemas.js", { limit: 1 }),
        ],
        checklist: [
          "Decode the JSON payload into `Invoice` (see Shared Reference Evidence for `src/schemas.ts`).",
          "Update all 3 route callers to consume the typed `Invoice` directly.",
        ],
      }),
    },
  ],
})
