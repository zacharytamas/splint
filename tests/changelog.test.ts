import { describe, expect, it } from "vitest"
import changelogFunctions, { stripExcludedThanks } from "../.changeset/changelog.mjs"

describe(".changeset/changelog.mjs", () => {
  it("exports getReleaseLine and getDependencyReleaseLine", () => {
    expect(changelogFunctions.getReleaseLine).toBeTypeOf("function")
    expect(changelogFunctions.getDependencyReleaseLine).toBeTypeOf("function")
  })

  it("removes Thanks clause for an excluded maintainer while keeping PR and commit links", () => {
    const input =
      "\n\n- [#42](https://github.com/zacharytamas/splint/pull/42) [`a1b2c3d`](https://github.com/zacharytamas/splint/commit/a1b2c3d) Thanks [@zacharytamas](https://github.com/zacharytamas)! - Add feature\n"

    expect(stripExcludedThanks(input, ["zacharytamas"])).toBe(
      "\n\n- [#42](https://github.com/zacharytamas/splint/pull/42) [`a1b2c3d`](https://github.com/zacharytamas/splint/commit/a1b2c3d) - Add feature\n",
    )
  })

  it("removes the dangling separator when no PR or commit link precedes an excluded maintainer", () => {
    const input = "\n\n- Thanks [@zacharytamas](https://github.com/zacharytamas)! - Add feature\n"

    expect(stripExcludedThanks(input, ["zacharytamas"])).toBe("\n\n- Add feature\n")
  })

  it("keeps external contributors untouched", () => {
    const input =
      "\n\n- [#42](https://github.com/zacharytamas/splint/pull/42) [`a1b2c3d`](https://github.com/zacharytamas/splint/commit/a1b2c3d) Thanks [@octocat](https://github.com/octocat)! - Fix bug\n"

    expect(stripExcludedThanks(input, ["zacharytamas"])).toBe(input)
  })

  it("strips only excluded handles on co-authored changesets", () => {
    const input =
      "\n\n- [#42](https://github.com/zacharytamas/splint/pull/42) Thanks [@zacharytamas](https://github.com/zacharytamas), [@octocat](https://github.com/octocat)! - Pair work\n"

    expect(stripExcludedThanks(input, ["zacharytamas"])).toBe(
      "\n\n- [#42](https://github.com/zacharytamas/splint/pull/42) Thanks [@octocat](https://github.com/octocat)! - Pair work\n",
    )
  })

  it("matches handles case-insensitively and ignores leading @", () => {
    const input =
      "\n\n- [`a1b2c3d`](https://github.com/zacharytamas/splint/commit/a1b2c3d) Thanks [@ZacharyTamas](https://github.com/ZacharyTamas)! - Refactor\n"

    expect(stripExcludedThanks(input, ["@zacharytamas"])).toBe(
      "\n\n- [`a1b2c3d`](https://github.com/zacharytamas/splint/commit/a1b2c3d) - Refactor\n",
    )
  })

  it("preserves continuation lines and ignores Thanks text inside the summary", () => {
    const input =
      "\n\n- [#42](https://github.com/zacharytamas/splint/pull/42) - Mentions Thanks [@zacharytamas](https://github.com/zacharytamas)! - in prose\n  Continuation line\n"

    expect(stripExcludedThanks(input, ["zacharytamas"])).toBe(input)
  })

  it("delegates to @changesets/changelog-github and filters excluded authors in getReleaseLine", async () => {
    const options = { repo: "zacharytamas/splint", excludeThanks: ["zacharytamas"] }

    const maintainerLine = await changelogFunctions.getReleaseLine(
      {
        id: "test-1",
        summary: "Internal cleanup",
        releases: [],
        metadata: { author: "zacharytamas" },
      },
      "patch",
      options,
    )
    expect(maintainerLine).toBe("\n\n- Internal cleanup\n")

    const contributorLine = await changelogFunctions.getReleaseLine(
      {
        id: "test-2",
        summary: "Community fix",
        releases: [],
        metadata: { author: "octocat" },
      },
      "patch",
      options,
    )
    expect(contributorLine).toBe(
      "\n\n- Thanks [@octocat](https://github.com/octocat)! - Community fix\n",
    )

    const coAuthoredLine = await changelogFunctions.getReleaseLine(
      {
        id: "test-3",
        summary: "Shared work",
        releases: [],
        metadata: { author: ["zacharytamas", "octocat"] },
      },
      "minor",
      options,
    )
    expect(coAuthoredLine).toBe(
      "\n\n- Thanks [@octocat](https://github.com/octocat)! - Shared work\n",
    )
  })
})
