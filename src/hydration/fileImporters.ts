import { Schema } from "effect"
import { FileImporterEdge, FileImportersEvidence } from "../domain.js"
import { isTestFilePath } from "../scoring.js"

export const DEFAULT_FILE_IMPORTER_LIMIT = 10
const MAX_FILE_IMPORTER_SNIPPETS = 6

export type FileLineReader = (relPath: string) => ReadonlyArray<string> | null

export const RawFileImporterSchema = Schema.Struct({
  filePath: Schema.String,
  importLine: Schema.NullOr(Schema.Int),
  importStatement: Schema.NullOr(Schema.String),
})
export type RawFileImporter = (typeof RawFileImporterSchema)["Type"]

export const RawFileImportersGroupSchema = Schema.Struct({
  filePath: Schema.String,
  importers: Schema.Array(RawFileImporterSchema),
})
export type RawFileImportersGroup = (typeof RawFileImportersGroupSchema)["Type"]

export const readCallerSnippet = (
  relPath: string,
  targetLine: number,
  readFileLines: FileLineReader,
): string | null => {
  const lines = readFileLines(relPath)
  if (lines === null || targetLine < 1 || targetLine > lines.length) {
    return null
  }
  const from = Math.max(1, targetLine - 1)
  const to = Math.min(lines.length, targetLine + 2)
  const width = String(to).length
  const out: Array<string> = []
  for (let i = from; i <= to; i += 1) {
    const marker = i === targetLine ? ">" : " "
    out.push(`${marker} ${String(i).padStart(width, " ")} | ${lines[i - 1] ?? ""}`)
  }
  return out.join("\n")
}

export const mapFileImporters = (params: {
  readonly importers: ReadonlyArray<RawFileImporter> | undefined
  readonly includeTests?: boolean | undefined
  readonly includeSnippets?: boolean | undefined
  readonly limit?: number | undefined
  readonly readFileLines: FileLineReader
}): FileImportersEvidence | undefined => {
  const entries = params.importers ?? []
  if (entries.length === 0) {
    return undefined
  }
  const prod: Array<RawFileImporter> = []
  const tests: Array<RawFileImporter> = []
  for (const entry of entries) {
    if (isTestFilePath(entry.filePath)) {
      tests.push(entry)
    } else {
      prod.push(entry)
    }
  }
  const sortEntries = (a: RawFileImporter, b: RawFileImporter): number =>
    a.filePath.localeCompare(b.filePath) || (a.importLine ?? 0) - (b.importLine ?? 0)
  prod.sort(sortEntries)
  tests.sort(sortEntries)

  const effectiveLimit =
    params.limit !== undefined && params.limit > 0 ? params.limit : DEFAULT_FILE_IMPORTER_LIMIT
  const limitedProd = prod.slice(0, effectiveLimit)
  const limitedTests = params.includeTests === true ? tests.slice(0, effectiveLimit) : []
  const limited = [...limitedProd, ...limitedTests]

  const mapped = limited.map((entry, idx) => {
    const snippet =
      params.includeSnippets === true &&
      idx < MAX_FILE_IMPORTER_SNIPPETS &&
      entry.importLine !== null
        ? readCallerSnippet(entry.filePath, entry.importLine, params.readFileLines)
        : undefined
    return new FileImporterEdge({
      filePath: entry.filePath,
      importLine: entry.importLine,
      importStatement: entry.importStatement,
      snippet,
    })
  })

  return new FileImportersEvidence({
    importers: mapped,
    totalProd: prod.length,
    totalTest: tests.length,
  })
}
