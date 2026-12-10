export interface GitCloneArgsOptions {
  readonly ref?: string | undefined
  readonly sparse?: boolean
  /**
   * A clone of a partial clone fetches what it lacks with the checkout's config, whose command
   * runs on a git without the fix for CVE-2024-32004: the caller refuses a partial clone first.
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
