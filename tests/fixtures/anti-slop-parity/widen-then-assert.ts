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

// Additional positive cases — must FLAG
export function recordKeyNarrowing(value: Record<string, unknown>): Record<"id", unknown> {
  const u: Record<string, unknown> = value
  return u as Record<"id", unknown>
}

export function readonlyRecordKeyNarrowing(
  value: Readonly<Record<string, unknown>>,
): Readonly<Record<"id", unknown>> {
  const u: Readonly<Record<string, unknown>> = value
  return u as Readonly<Record<"id", unknown>>
}

export function forLoopWidened(value: string, ok: boolean): Foo | null {
  for (let u: unknown = value; ok; ) {
    return u as Foo
  }
  return null
}

export function switchScopeDoesNotCorruptOuter(value: string, k: number): Foo {
  const u: unknown = value
  switch (k) {
    case 1:
      const u = { id: value }
      void (u as Foo)
      break
  }
  return u as Foo
}

export function staticBlockDoesNotCorruptOuter(value: string): Foo {
  const u: unknown = value
  class Box {
    static {
      const u = { id: value }
      void (u as Foo)
    }
  }
  void Box
  return u as Foo
}

const nsOuterWide: unknown = "outer"
namespace InnerNs {
  const nsOuterWide = { id: "inner" }
  export const shadowed = nsOuterWide as Foo
}
export const nsOuterAfter = nsOuterWide as Foo
void InnerNs

// Additional negative cases — must NOT flag
export function sameRecordKeyBroad(value: Record<string, unknown>): Record<string, unknown> {
  const u: Record<string, unknown> = value
  return u as Record<string, unknown>
}

export function concreteAnnotationWithWideInit(value: string): Foo {
  const x: { readonly id: string } = value as unknown as { readonly id: string }
  const y: { readonly id: string } = value as any
  void x
  return y as Foo
}

export function destructuredObjectShadow(x: string, obj: { readonly u: { readonly id: string } }): Foo {
  const u: unknown = x
  void u
  {
    const { u } = obj
    return u as Foo
  }
}

export function destructuredArrayShadow(x: string, arr: ReadonlyArray<{ readonly id: string }>): Foo {
  const u: unknown = x
  void u
  {
    const [u] = arr
    return u as Foo
  }
}

export function destructuredCatchShadow(x: string): Foo {
  const u: unknown = x
  void u
  try {
    throw { u: { id: x } }
  } catch ({ u }: any) {
    return u as Foo
  }
}

export function destructuredForOfShadow(
  x: string,
  items: ReadonlyArray<{ readonly u: { readonly id: string } }>,
): Foo | null {
  const u: unknown = x
  void u
  for (const { u } of items) {
    return u as Foo
  }
  return null
}

// Hoisted var widening (must FLAG) & function/class declaration shadows (must NOT flag)
export function varHoistedFromBlock(value: string): Foo {
  {
    var u: unknown = value
  }
  return u as Foo
}

export function varHoistedFromFor(value: string): Foo {
  for (var u: unknown = value; false; ) {
    void u
  }
  return u as Foo
}

export function functionDeclShadow(x: string): () => void {
  const u: unknown = x
  void u
  {
    function u() {}
    return u as () => void
  }
}

export function classDeclShadow(x: string): Foo {
  const u: unknown = x
  void u
  {
    class u {}
    return u as Foo
  }
}

export function varInsideStaticBlockDoesNotLeak(u: unknown, value: string): Foo {
  class Box {
    static {
      var u: unknown = value
      void u
    }
  }
  void Box
  return u as Foo
}

export function namedClassExprShadowDoesNotCorruptOuter(value: string): Foo {
  const u: unknown = value
  const C = class u {
    static self = u as Foo
  }
  void C
  return u as Foo
}

export function enumDeclShadow(x: string): Foo {
  const u: unknown = x
  void u
  {
    enum u {
      A = 1,
    }
    return u as unknown as Foo
  }
}

export function enumDeclShadowDirect(x: string): Foo {
  const u: unknown = x
  void u
  {
    enum u {
      A = 1,
    }
    return u as Foo
  }
}

const nsShadowWide: unknown = "outer"
void nsShadowWide
namespace OuterNsShadow {
  namespace nsShadowWide {
    export const id = "a"
  }
  export const shadowedNs = nsShadowWide as Foo
}
void OuterNsShadow

const ambientShadowOuter: unknown = "outer"
void ambientShadowOuter
namespace AmbientNsShadow {
  export declare const ambientShadowOuter: Foo
  export const y = ambientShadowOuter as Foo
}
void AmbientNsShadow

declare var ambientVarUnknown: unknown
export const ambientVarCast = ambientVarUnknown as Foo

export function paramDefaultShadowInInnerFn(value: string): void {
  const u: unknown = value
  void u
  function inner(u: Foo, v = u as Foo) {
    return v
  }
  const obj = {
    method(u: Foo, v = u as Foo) {
      return v
    },
  }
  void inner
  void obj
}

export function computedMethodKeyUsesOuterScope(value: string) {
  const u: unknown = value
  class C {
    [u as string]() {}
  }
  void C
  return {
    [u as string]() {},
  }
}

export function hoistedFunctionShadowBeforeDecl(value: string): () => void {
  const u: unknown = value
  void u
  {
    const fn = u as () => void
    function u() {}
    return fn
  }
}

export function switchDiscriminantUsesOuterScope(value: string): Foo {
  const u: unknown = value
  switch (u as string) {
    case "x":
      break
    default: {
      const u = { id: "inner" }
      return u as Foo
    }
  }
  switch (u as string) {
    case "y":
      break
    default:
      const u = { id: "bare" }
      return u as Foo
  }
}

export function broadTypeWideningsAllowed(value: Record<string, unknown>, literalRec: Record<"id", unknown>) {
  const r: Record<string, unknown> = value
  const a = r as object
  const b = r as Readonly<Record<string, unknown>>
  const c = r as Record<PropertyKey, unknown>
  const d: Record<"id", unknown> = literalRec
  const e = d as Record<string, unknown>
  return { a, b, c, e }
}

export function enumMemberShadowDoesNotCorruptOuter(value: string): Foo {
  const u: unknown = value
  enum E {
    u = 1,
    v = u as number,
  }
  void E
  return u as Foo
}

export function varRedeclarationPreservesWidening(raw: string): Foo {
  var u: unknown = raw
  var u
  return u as Foo
}

export function switchDiscriminantNotWidenedByCase(u: string | number): void {
  switch (u as string) {
    default:
      const u: unknown = 1
      void u
  }
}

export function hoistedVarShadowInStaticBlock(value: string): void {
  const u: unknown = value
  void u
  class C {
    static {
      void (u as string | undefined)
      {
        var u: string | undefined
      }
    }
  }
  void C
}

export function parenWideningAndTargetParity(
  value: string,
  rec: Record<string, unknown>,
): { readonly a: Foo; readonly b: Foo; readonly c: Foo } {
  const u: (unknown) = value
  const a = ((u)) as Foo
  const w = ((value as (unknown)))
  const b = w as Foo
  const r: Record<string, (unknown)> = rec
  const c = r as Foo
  // Non-narrowing parenthesized targets — must NOT flag
  void (u as (unknown))
  void (r as (Record<((string)), ((unknown))>))
  void (r as (object))
  return { a, b, c }
}

export function nestedBareVarRedeclarationPreservesWidening(raw: string): Foo {
  var u: unknown = raw
  {
    var u
    return u as Foo
  }
}

export function forVarShadowInStaticBlock(value: string, items: Array<Foo>): void {
  const u: unknown = value
  void u
  class C {
    static {
      for (var u of items) {
        void (u as Foo)
      }
    }
  }
  void C
}

const nsForVarOuter: unknown = "outer"
void nsForVarOuter
namespace ForVarShadowNs {
  for (var nsForVarOuter of [{ id: "1" }]) {
    void (nsForVarOuter as Foo)
  }
}
void ForVarShadowNs

const paramDefaultOuter: Foo = { id: "1" }
export function paramDefaultNotWidenedByBodyVar(v = paramDefaultOuter as Foo) {
  var paramDefaultOuter: unknown = 123
  return [v, paramDefaultOuter]
}

const dottedNsOuter: unknown = "outer"
namespace DottedParent.dottedNsOuter {
  export const x = 1
}
export const dottedNsCast = dottedNsOuter as Foo
void DottedParent

export class ForwardClassFieldRef {
  p = forwardClassFieldWide as Foo
}
const forwardClassFieldWide: unknown = "outer"
