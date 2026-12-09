/** Built-in Oxlint plugin names enabled by Splint's Oxlint presets. */
export type OxlintBuiltinPlugin = "eslint" | "import" | "oxc" | "react" | "typescript"

/**
 * Shareable Oxlint configuration object compatible with `defineConfig({ extends: [...] })` in `oxlint.config.ts`.
 */
export interface OxlintConfigPreset {
  /** Built-in Oxlint plugins enabled by this preset. */
  plugins?: Array<OxlintBuiltinPlugin>
  /** External JS plugin package specifiers (ESLint v9 `{ meta, rules }` format). */
  jsPlugins?: Array<string>
  /** Optional Oxlint runner options (e.g. `typeAware: true` for `oxlint-tsgolint`). */
  options?: {
    typeAware?: boolean
  }
  /** Rule severity configuration keyed by `<plugin>/<rule-name>`. */
  rules: Record<string, "error" | "warn" | "off">
}

const TYPESCRIPT_BOUNDARY_RULES: Readonly<Record<string, "error">> = {
  "typescript/no-explicit-any": "error",
  "typescript/no-non-null-assertion": "error",
  "typescript/no-empty-object-type": "error",
  "typescript/no-wrapper-object-types": "error",
  "typescript/no-unsafe-function-type": "error",
  "typescript/no-unnecessary-type-constraint": "error",
  "typescript/prefer-as-const": "error",
  "typescript/ban-ts-comment": "error",
  "eslint/preserve-caught-error": "error",
  "eslint/no-await-in-loop": "error",
  "eslint/no-useless-catch": "error",
}

const TYPE_AWARE_BOUNDARY_RULES: Readonly<Record<string, "error">> = {
  ...TYPESCRIPT_BOUNDARY_RULES,
  "typescript/no-unsafe-type-assertion": "error",
  "typescript/prefer-reduce-type-parameter": "error",
  "typescript/no-unsafe-return": "error",
  "typescript/no-unsafe-assignment": "error",
  "typescript/no-unsafe-argument": "error",
  "typescript/no-unsafe-call": "error",
  "typescript/no-unsafe-member-access": "error",
  "typescript/no-floating-promises": "error",
  "typescript/no-misused-promises": "error",
  "typescript/switch-exhaustiveness-check": "error",
  "typescript/only-throw-error": "error",
  "typescript/prefer-promise-reject-errors": "error",
  "typescript/no-unnecessary-type-parameters": "error",
  "typescript/no-base-to-string": "error",
  "typescript/restrict-template-expressions": "error",
  "typescript/use-unknown-in-catch-callback-variable": "error",
}

const ANTI_SLOP_CORE_RULES: Readonly<Record<string, "error">> = {
  "anti-slop/no-chained-type-assertions": "error",
  "anti-slop/no-json-parse-assertion": "error",
  "anti-slop/no-module-mocking": "error",
  "anti-slop/no-try-catch-in-effect-gen": "error",
  "anti-slop/no-unknown-returns": "error",
  "anti-slop/no-widen-then-assert": "error",
}

const ARCHITECTURE_RULES: Readonly<Record<string, "error">> = {
  "import/no-cycle": "error",
  "oxc/no-barrel-file": "error",
}

const ARCHITECTURE_TYPE_AWARE_RULES: Readonly<Record<string, "error">> = {
  ...ARCHITECTURE_RULES,
  "typescript/no-deprecated": "error",
}

const REACT_RULES: Readonly<Record<string, "error">> = {
  "react/exhaustive-deps": "error",
  "react/rules-of-hooks": "error",
  "react/set-state-in-effect": "error",
  "react/no-deriving-state-in-effects": "error",
  "react/no-unstable-nested-components": "error",
  "react/no-array-index-key": "error",
}

/** Package export specifier for Splint's Oxlint JS plugin implementing the 6 core `anti-slop` rules. */
export const OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER = "@zacharytamas/splint/oxlint/plugin"

/**
 * Shareable Oxlint configuration preset builders for `oxlint.config.ts`.
 *
 * @example
 * ```ts
 * import { defineConfig } from "oxlint"
 * import { oxlintConfigs } from "@zacharytamas/splint/oxlint/configs"
 *
 * export default defineConfig({
 *   extends: [oxlintConfigs.antiSlop({ typeAware: true })],
 * })
 * ```
 */
export const oxlintConfigs = {
  /**
   * Syntax-only TypeScript boundary rules (`no-explicit-any`, `no-non-null-assertion`, banned object/wrapper types, `prefer-as-const`, `ban-ts-comment`, `preserve-caught-error`, `no-await-in-loop`, `no-useless-catch`).
   * Pairs with `presets.typescriptBoundary()` in `splint.config.ts`.
   */
  typescriptBoundary: (): OxlintConfigPreset => ({
    plugins: ["eslint", "typescript"],
    rules: { ...TYPESCRIPT_BOUNDARY_RULES },
  }),
  /**
   * Native TypeScript boundary rules plus `oxlint-tsgolint` type-aware rules (`no-unsafe-*`, `no-floating-promises`, `switch-exhaustiveness-check`, `no-unnecessary-type-parameters`, `no-base-to-string`, etc.).
   * Requires `oxlint-tsgolint` to be installed.
   */
  typeAware: (): OxlintConfigPreset => ({
    plugins: ["eslint", "typescript"],
    options: { typeAware: true },
    rules: { ...TYPE_AWARE_BOUNDARY_RULES },
  }),
  /**
   * Core `anti-slop` Oxlint preset: TypeScript boundary rules plus Splint's 6 core `anti-slop` JS plugin rules.
   * Pairs with `presets.antiSlop()` in `splint.config.ts`.
   *
   * @param options.typeAware Set to `true` to also enable `oxlint-tsgolint` type-aware boundary rules (default `false`).
   * @param options.pluginSpecifier Override the JS plugin specifier (defaults to `"@zacharytamas/splint/oxlint/plugin"`).
   */
  antiSlop: (options?: {
    readonly pluginSpecifier?: string | undefined
    readonly typeAware?: boolean | undefined
  }): OxlintConfigPreset => {
    const pluginSpecifier = options?.pluginSpecifier ?? OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER
    if (options?.typeAware === true) {
      return {
        plugins: ["eslint", "typescript"],
        jsPlugins: [pluginSpecifier],
        options: { typeAware: true },
        rules: {
          ...TYPE_AWARE_BOUNDARY_RULES,
          ...ANTI_SLOP_CORE_RULES,
        },
      }
    }
    return {
      plugins: ["eslint", "typescript"],
      jsPlugins: [pluginSpecifier],
      rules: {
        ...TYPESCRIPT_BOUNDARY_RULES,
        ...ANTI_SLOP_CORE_RULES,
      },
    }
  },
  /**
   * Module-architecture preset (`import/no-cycle`, `oxc/no-barrel-file`, plus `typescript/no-deprecated` when `typeAware: true`).
   * Pairs with `presets.architecture()` in `splint.config.ts`.
   *
   * @param options.typeAware Set to `true` to also enable `typescript/no-deprecated` via `oxlint-tsgolint` (default `false`).
   */
  architecture: (options?: { readonly typeAware?: boolean | undefined }): OxlintConfigPreset => {
    if (options?.typeAware === true) {
      return {
        plugins: ["import", "oxc", "typescript"],
        options: { typeAware: true },
        rules: { ...ARCHITECTURE_TYPE_AWARE_RULES },
      }
    }
    return {
      plugins: ["import", "oxc"],
      rules: { ...ARCHITECTURE_RULES },
    }
  },
  /**
   * React hooks, effect discipline, and render-stability preset (`exhaustive-deps`, `rules-of-hooks`, `set-state-in-effect`, `no-deriving-state-in-effects`, `no-unstable-nested-components`, `no-array-index-key`).
   * Pairs with `presets.react()` in `splint.config.ts`.
   */
  react: (): OxlintConfigPreset => ({
    plugins: ["react"],
    rules: { ...REACT_RULES },
  }),
} as const
