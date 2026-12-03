export function formatDebugSnapshot(input: string): string {
  const coerced = (input as unknown) as number
  return `debug:${coerced}`
}
