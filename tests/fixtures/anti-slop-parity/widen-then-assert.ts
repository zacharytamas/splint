type Foo = { readonly id: string }

export function constUnknown(value: string): Foo {
  const u: unknown = value
  return u as Foo
}

export function letUnknown(value: string): Foo {
  let u: unknown = value
  return u as Foo
}

export function initAsUnknown(value: string): Foo {
  const u = value as unknown
  return u as Foo
}

export function constAnyParen(value: string): Foo {
  const u: any = value
  return (u) as Foo
}

export function nestedIf(value: string, ok: boolean): Foo | null {
  const u: unknown = value
  if (ok) {
    return u as Foo
  }
  return null
}

export function recordUnknown(value: object): Foo {
  const u: Record<string, unknown> = value as Record<string, unknown>
  return u as Foo
}

const topWide: unknown = "hello"
export const topAsserted = topWide as Foo

export const exportedWide: unknown = "x"
export const exportedCast = exportedWide as Foo

export function angleBracket(value: string): Foo {
  const u: unknown = value
  return <Foo>u
}

export function constObject(value: object): Foo {
  const u: object = value
  return u as Foo
}

export function uninitLet(value: string): Foo {
  let u: unknown
  u = value
  return u as Foo
}

export function innerWidenedShadow(x: string, ok: boolean): Foo | null {
  const u = { id: x }
  if (ok) {
    const u: unknown = x
    return u as Foo
  }
  return u
}

export function catchWidened(): Foo {
  try {
    throw new Error("x")
  } catch (err) {
    const u: unknown = err
    return u as Foo
  }
}

// Negative cases — must NOT flag
export function unknownParam(input: unknown): Foo {
  return input as Foo
}

export function validatedNarrowing(raw: string): string {
  const u: unknown = JSON.parse(raw)
  if (typeof u === "string") {
    return u
  }
  return ""
}

export function otherVar(other: unknown, x: string): Foo {
  const u: unknown = x
  void u
  return other as Foo
}

export function fnA(x: string): void {
  const u: unknown = x
  void u
}

export function fnB(u: unknown): Foo {
  return u as Foo
}

export function shadowedInnerFn(x: string) {
  const u: unknown = x
  void u
  return (u: unknown): Foo => u as Foo
}

export function shadowedInnerBlock(x: string, ok: boolean): Foo | null {
  const u: unknown = x
  void u
  if (ok) {
    const u = { id: x }
    return u as Foo
  }
  return null
}

export function widenOnly(x: string): void {
  const u: unknown = x
  void (u as unknown)
}

export function plainAssert(x: string | Foo): Foo {
  const v = x
  return v as Foo
}

export function sameBroadObject(x: object): object {
  const u: object = x
  return u as object
}

const topSameName: unknown = "top"
void topSameName
export function usesParam(topSameName: unknown): Foo {
  return topSameName as Foo
}

export function siblingBlock(u: unknown, ok: boolean): Foo {
  if (ok) {
    const u: unknown = "inner"
    void u
  }
  return u as Foo
}

declare const ambientUnknown: unknown
export const ambientCast = ambientUnknown as Foo

export function catchParam(): Foo {
  try {
    throw new Error("x")
  } catch (err) {
    return err as Foo
  }
}

export function memberAssert(x: Record<string, unknown>): Foo {
  const u: Record<string, unknown> = x
  return u.foo as Foo
}

export function catchShadow(x: string): Foo {
  const u: unknown = x
  void u
  try {
    throw new Error("x")
  } catch (u) {
    return u as Foo
  }
}

export function forOfShadow(x: string, items: Array<unknown>): Foo | null {
  const u: unknown = x
  void u
  for (const u of items) {
    return u as Foo
  }
  return null
}
