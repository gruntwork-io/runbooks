/**
 * The module source that code a <TfModule> block writes into a repository
 * uses. The form, the template and the module must come from the same
 * release, so that code points at a tag:
 *
 * - A `source` that's a folder beside the runbook names a module in the
 *   runbook's own repository. The code uses that repository's URL at the
 *   newest tag whose copy of the module is the one on disk: the tag the
 *   runbook was opened at, or the module's last release when it was opened
 *   at a branch.
 * - A remote `source` names its own `?ref=`, which must be a tag.
 */
import { Effect } from "effect"
import { TfModuleError } from "../../errors/index.ts"
import { gitLines } from "./git.ts"
import { moduleSourceInfo } from "./moduleSource.ts"

const fail = (message: string) => new TfModuleError({ message })

/** The first line git printed, trimmed, or nothing. */
const first = (lines: readonly string[] | undefined) => lines?.[0]?.trim() || undefined

/**
 * A remote's URL as an OpenTofu Git source address, without credentials:
 * `git::https://host/owner/repo.git`, or `git::ssh://git@host/owner/repo.git`
 * for an scp-like address such as `git@host:owner/repo.git`.
 */
export function gitSourceAddress(url: string): string | undefined {
  const scp = /^([\w.-]+)@([\w.-]+):(?!\/\/)(.+)$/.exec(url)
  if (scp) return `git::ssh://${scp[1]}@${scp[2]}/${scp[3]}`
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return undefined
  if (parsed.protocol === "https:") {
    parsed.username = ""
    parsed.password = ""
  } else {
    parsed.password = ""
  }
  return `git::${parsed.toString().replace(/\/$/, "")}`
}

/** What HEAD is, for a message: its branch, or its short commit. */
const describeHead = (dir: string) =>
  Effect.gen(function* () {
    const branch = first(yield* gitLines(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
    if (branch) return `the branch ${branch}`
    const commit = first(yield* gitLines(dir, ["rev-parse", "--short", "HEAD"]))
    return commit ? `the commit ${commit}` : "no commit"
  })

/** How many releases, newest first, to compare a module's folder against. */
const MAX_RELEASES_COMPARED = 50

/**
 * Whether `tag` is a name code can carry in `?ref=` and git can't read as an
 * option: letters, digits and `.`, `_`, `-`, `+`, `/`, not starting with `-`.
 * A tag named otherwise is skipped.
 */
export const isPlainTag = (tag: string): boolean => /^[A-Za-z0-9._+/][A-Za-z0-9._+/-]*$/.test(tag)

/**
 * The newest tag whose copy of the module's folder is the folder as it is on
 * disk, uncommitted changes included: the release that holds the module the
 * form shows. A tag at HEAD comes first. Nothing when no tag holds it, or the
 * folder has files git doesn't track.
 */
const matchingRelease = (moduleDir: string) =>
  Effect.gen(function* () {
    const atHead = yield* gitLines(moduleDir, ["tag", "--points-at", "HEAD", "--sort=-v:refname"])
    const merged = yield* gitLines(moduleDir, ["tag", "--merged", "HEAD", "--sort=-v:refname"])
    const tags = [
      ...new Set([...(atHead ?? []), ...(merged ?? [])].map((t) => t.trim()).filter(isPlainTag)),
    ]
    const latest = tags[0]
    const untracked = yield* gitLines(moduleDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--",
      ".",
    ])
    if (untracked === undefined) return { tag: undefined, latest }
    const newFiles = untracked.map((line) => line.trim()).filter(Boolean)
    if (newFiles.length > 0) return { tag: undefined, latest, newFiles }
    for (const tag of tags.slice(0, MAX_RELEASES_COMPARED)) {
      // Exits 0, printing nothing, when the folder at the tag is the folder on disk.
      const diff = yield* gitLines(moduleDir, ["diff", "--quiet", `refs/tags/${tag}`, "--", "."])
      if (diff !== undefined) return { tag, latest }
    }
    return { tag: undefined, latest }
  })

/**
 * The source for a module in a folder of a Git checkout: the checkout's
 * `origin` at the newest tag whose copy of the module is the one on disk.
 * The checkout needn't be at that tag: on a branch whose module hasn't
 * changed since its last release, that release is the module the form shows.
 * Fails, naming the latest release, when no tag holds the module as it is.
 */
export const localModuleSource = (moduleDir: string) =>
  Effect.gen(function* () {
    const top = first(yield* gitLines(moduleDir, ["rev-parse", "--show-toplevel"]))
    if (!top) {
      return yield* fail(
        "The module isn't in a Git repository, so code in a repository has no release of it to point at. Open the runbook from its repository at a tag.",
      )
    }
    const { tag, latest, newFiles } = yield* matchingRelease(moduleDir)
    if (!tag) {
      const head = yield* describeHead(moduleDir)
      if (newFiles) {
        const named = newFiles.slice(0, 3).join(", ") + (newFiles.length > 3 ? ", …" : "")
        return yield* fail(
          `The module's folder has files Git doesn't track (${named}), so no release holds the module as it is. Commit or remove them, then tag a release.`,
        )
      }
      return yield* fail(
        latest
          ? `The module has changed since its latest release, ${latest}: no release holds the module as it is at ${head}, so code can't point at one. Tag a release that includes the changes, or open the runbook at ${latest}.`
          : `The runbook's repository has no release of the module: no tag at ${head} or before it includes it. Tag a release, such as v1.0.0, so code can point at it.`,
      )
    }
    // The module's folder from the repository's root, as git spells it, with a trailing slash.
    const prefix = yield* gitLines(moduleDir, ["rev-parse", "--show-prefix"])
    const folder = (first(prefix) ?? "").replace(/\/$/, "")
    const origin = first(yield* gitLines(moduleDir, ["remote", "get-url", "origin"]))
    const address = origin ? gitSourceAddress(origin) : undefined
    if (!address) {
      return yield* fail(
        "The runbook's repository has no origin remote that code elsewhere can fetch the module from.",
      )
    }
    return `${address}${folder ? `//${folder}` : ""}?ref=${tag}`
  })

/**
 * Checks that a remote source's `?ref=` is a tag in its clone at `moduleDir`,
 * and returns the source as given.
 */
export const remoteModuleSource = (source: string, moduleDir: string) =>
  Effect.gen(function* () {
    const { ref } = moduleSourceInfo(source)
    if (!ref) {
      return yield* fail(
        "The source has no ?ref=, so code that uses it would follow the module's default branch. Pin it to a tag, such as ?ref=v1.2.0.",
      )
    }
    const tags = yield* gitLines(moduleDir, ["tag", "--points-at", "HEAD"])
    if (!isPlainTag(ref) || !tags?.map((tag) => tag.trim()).includes(ref)) {
      return yield* fail(
        `The source's ref, ${ref}, isn't a tag. Code that uses the module points at a release, so pin it to a tag, such as ?ref=v1.2.0.`,
      )
    }
    return source
  })
