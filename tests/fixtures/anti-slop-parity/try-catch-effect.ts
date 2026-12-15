import { Effect } from "effect"

export const inGen = Effect.gen(function* () {
  try {
    return 1
  } catch {
    return 2
  }
})

export const inNamedFn = Effect.fn("x")(function* () {
  try {
    return 1
  } catch {
    return 2
  }
})

export const inUnnamedFn = Effect.fn(function* () {
  try {
    return 1
  } catch {
    return 2
  }
})

export const inFnUntraced = Effect.fnUntraced(function* () {
  try {
    return 1
  } catch {
    return 2
  }
})

export const nestedTryBoundary = Effect.gen(function* () {
  return yield* Effect.try(() => {
    try {
      return 1
    } catch {
      return 2
    }
  })
})
