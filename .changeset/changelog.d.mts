import type changelogGithub from "@changesets/changelog-github"

export declare function stripExcludedThanks(
  line: string,
  excludeThanks: ReadonlyArray<string> | undefined,
): string

declare const changelogFunctions: typeof changelogGithub

export default changelogFunctions
