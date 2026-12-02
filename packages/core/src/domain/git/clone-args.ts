/**
 * The argv for `git clone`, shared by the Electron IPC clone handler and the
 * `runbooks test` CLI.
 *
 * git reads options anywhere on its command line, so a URL or path passed
 * positionally that begins with `-` would be taken as an option: a clone URL
 * of `--upload-pack=<command>` (or `-u<command>`) makes git run `<command>`
 * through the shell. `--` ends option parsing, so whatever follows is always
 * the repository and the destination. A ref goes in as the value of
 * `--branch`, which consumes the next argument whatever it looks like.
 */
export interface GitCloneArgsOptions {
  /** Branch or tag to check out (`--branch`). */
  readonly ref?: string | undefined
  /** Clone blobless and without a checkout, ready for `git sparse-checkout`. */
  readonly sparse?: boolean
  /**
   * The repository is a checkout on this machine, cloned with no network
   * through git's upload-pack (`--no-local`), as a clone from a URL is:
   * git packs the objects the checkout's refs reach and the clone indexes
   * them, so it never copies, or hard-links, a file of the checkout's.
   * A local clone (`--local`) copies `objects/` as it finds it, which a
   * checkout made to do so turns against the person on a git without the
   * fix for CVE-2024-32021; and a hard link is the same file, so a mode a script in the clone changes, as `chmod -R`
   * does, would change the checkout's too. With no checkout, for the
   * caller to check out with a git that doesn't read the checkout's
   * config. Its remote is named `origin`, whatever the person's
   * `clone.defaultRemoteName`, for the caller to point at the checkout's
   * own origin. It takes every object, never `--filter`: a blobless clone
   * would fetch what it lacks from that origin later. A clone of either
   * kind of a partial clone fetches what it lacks with the checkout's own
   * config, which runs its command on a git without the fix for
   * CVE-2024-32004: the caller refuses a partial clone first.
   */
  readonly local?: boolean | undefined
}

export function gitCloneArgs(
  url: string,
  dest: string,
  options: GitCloneArgsOptions = {},
): string[] {
  const args = ["clone", "--progress"]
  if (options.local) args.push("--no-local", "--origin", "origin")
  else if (options.sparse) args.push("--filter=blob:none")
  if (options.local || options.sparse) args.push("--no-checkout")
  if (options.ref) args.push("--branch", options.ref)
  args.push("--", url, dest)
  return args
}
