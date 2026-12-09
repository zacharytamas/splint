const MAX_CALLEE_DOCSTRING_LENGTH = 240

export const extractCalleeDocstring = (raw: string | null | undefined): string | null => {
  if (raw === undefined || raw === null) {
    return null
  }
  const cleanedLines = raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*\/\*\*?|\*\/\s*$/g, "")
        .replace(/^\s*\*\s?/, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
  if (cleanedLines.length === 0) {
    return null
  }
  const deprecatedLines: Array<string> = []
  let inDeprecatedTag = false
  for (const line of cleanedLines) {
    if (/@deprecated\b/i.test(line)) {
      inDeprecatedTag = true
      deprecatedLines.push(line)
    } else if (inDeprecatedTag) {
      if (/^@[A-Za-z]/.test(line)) {
        inDeprecatedTag = false
      } else {
        deprecatedLines.push(line)
      }
    }
  }
  const selected = deprecatedLines.length > 0 ? deprecatedLines : cleanedLines.slice(0, 2)
  const joined = selected.join(" ")
  return joined.length > MAX_CALLEE_DOCSTRING_LENGTH
    ? `${joined.slice(0, MAX_CALLEE_DOCSTRING_LENGTH - 1)}…`
    : joined
}
