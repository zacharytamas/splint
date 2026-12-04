export interface OxlintConfigPreset {
  readonly plugins?: ReadonlyArray<string> | undefined
  readonly jsPlugins?: ReadonlyArray<string> | undefined
  readonly options?: {
    readonly typeAware?: boolean | undefined
  }
  readonly rules: Readonly<Record<string, "error" | "warn" | "off">>
}

const TYPESCRIPT_BOUNDARY_RULES: Readonly<Record<string, "error">> = {
  "typescript/no-explicit-any": "error",
  "typescript/no-non-null-assertion": "error",
  "typescript/no-empty-object-type": "error",
  "typescript/no-wrapper-object-types": "error",
  "typescript/no-unsafe-function-type": "error",
  "typescript/no-unnecessary-type-constraint": "error",
  "typescript/prefer-as-const": "error",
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
}

const ANTI_SLOP_CORE_RULES: Readonly<Record<string, "error">> = {
  "anti-slop/no-chained-type-assertions": "error",
  "anti-slop/no-json-parse-assertion": "error",
  "anti-slop/no-module-mocking": "error",
  "anti-slop/no-try-catch-in-effect-gen": "error",
  "anti-slop/no-unknown-returns": "error",
}

export const OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER = "@zacharytamas/splint/oxlint/plugin"

export const oxlintConfigs = {
  typescriptBoundary: (): OxlintConfigPreset => ({
    plugins: ["typescript"],
    rules: { ...TYPESCRIPT_BOUNDARY_RULES },
  }),
  typeAware: (): OxlintConfigPreset => ({
    plugins: ["typescript"],
    options: { typeAware: true },
    rules: { ...TYPE_AWARE_BOUNDARY_RULES },
  }),
  antiSlop: (options?: {
    readonly pluginSpecifier?: string | undefined
    readonly typeAware?: boolean | undefined
  }): OxlintConfigPreset => {
    const pluginSpecifier = options?.pluginSpecifier ?? OXLINT_ANTI_SLOP_PLUGIN_SPECIFIER
    if (options?.typeAware === true) {
      return {
        plugins: ["typescript"],
        jsPlugins: [pluginSpecifier],
        options: { typeAware: true },
        rules: {
          ...TYPE_AWARE_BOUNDARY_RULES,
          ...ANTI_SLOP_CORE_RULES,
        },
      }
    }
    return {
      plugins: ["typescript"],
      jsPlugins: [pluginSpecifier],
      rules: {
        ...TYPESCRIPT_BOUNDARY_RULES,
        ...ANTI_SLOP_CORE_RULES,
      },
    }
  },
} as const
