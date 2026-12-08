import changelogGithub from "@changesets/changelog-github"

const HEADER_THANKS_PATTERN =
  /^(\n*-)((?: \[#\d+\]\([^)]+\))?(?: \[`[0-9a-f]+`\]\([^)]+\))?) Thanks (\[@[^\]]+\]\([^)]+\)(?:, \[@[^\]]+\]\([^)]+\))*)! - /

const USER_LINK_PATTERN = /^\[@([^\]]+)\]\([^)]+\)$/

/**
 * Strips excluded GitHub handles from the `Thanks [@user](...)!` prefix
 * produced by `@changesets/changelog-github`, preserving PR/commit links and
 * any remaining co-authors.
 *
 * @param {string} line
 * @param {readonly string[] | undefined} excludeThanks
 * @returns {string}
 */
export function stripExcludedThanks(line, excludeThanks) {
  if (!Array.isArray(excludeThanks) || excludeThanks.length === 0) {
    return line
  }

  const excluded = new Set(
    excludeThanks.map((handle) => handle.trim().replace(/^@/, "").toLowerCase()),
  )
  if (excluded.size === 0) {
    return line
  }

  return line.replace(HEADER_THANKS_PATTERN, (_match, bullet, refPrefix, usersChunk) => {
    const remainingUsers = usersChunk.split(", ").filter((userLink) => {
      const handleMatch = USER_LINK_PATTERN.exec(userLink)
      if (!handleMatch) {
        return true
      }
      return !excluded.has(handleMatch[1].toLowerCase())
    })

    if (remainingUsers.length > 0) {
      return `${bullet}${refPrefix} Thanks ${remainingUsers.join(", ")}! - `
    }

    return refPrefix ? `${bullet}${refPrefix} - ` : `${bullet} `
  })
}

/**
 * @param {Record<string, unknown> | null} options
 * @returns {{ excludeThanks: readonly string[] | undefined, githubOptions: Record<string, unknown> | null }}
 */
function splitOptions(options) {
  if (!options) {
    return { excludeThanks: undefined, githubOptions: options }
  }
  const { excludeThanks, ...githubOptions } = options
  return {
    excludeThanks: Array.isArray(excludeThanks)
      ? excludeThanks.filter((entry) => typeof entry === "string")
      : undefined,
    githubOptions,
  }
}

const changelogFunctions = {
  getDependencyReleaseLine: async (changesets, dependenciesUpdated, options) => {
    const { githubOptions } = splitOptions(options)
    return changelogGithub.getDependencyReleaseLine(
      changesets,
      dependenciesUpdated,
      githubOptions,
    )
  },

  getReleaseLine: async (changeset, type, options) => {
    const { excludeThanks, githubOptions } = splitOptions(options)
    const line = await changelogGithub.getReleaseLine(changeset, type, githubOptions)
    return stripExcludedThanks(line, excludeThanks)
  },
}

export default changelogFunctions
