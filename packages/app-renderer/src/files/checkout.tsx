/**
 * What the Repository context's header says of a repository's checkout,
 * as today's (RepositoryMetadataBar.tsx and its rows): its name, from
 * `origin`, linked to its web page when the URL names a host; the branch
 * or tag checked out, or the commit when detached; and the commit. With
 * two or more repositories, a dropdown in its place shows another one.
 */
import { FolderGit2, GitBranch, GitCommitHorizontal, Tag } from "lucide-react"
import { markedOneLine, type Repository, type RepositoryInfo } from "@runbooks/core/protocol"
import { ScriptText } from "../scriptText.tsx"
import type { InfoRead } from "./repositories.ts"

/** A folder's last part: what the panel calls a repository with no `origin` it can name. */
const lastPart = (path: string) =>
  path
    .split(/[\\/]/)
    .filter((part) => part !== "")
    .at(-1) ?? path

/** A URL path's repository part, `acme/infra` or `group/sub/infra`, without `.git`. */
const repositoryPart = (path: string) =>
  path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")

// `user@host:path`, as SSH remotes are often written; the host may be a
// bracketed IPv6 literal.
const SCP = /^[^/@:]+@(\[[^\]/]+\]|[^[\]:/@]+):(.+)$/

/**
 * `part` as the path of `web`'s address, percent-encoded as a URL's path is:
 * the path of an origin written `user@host:path` is no URL, so no parser has
 * encoded it, and the author's characters would reach the link as written.
 * Undefined when no URL holds the host.
 */
const encodedLink = (web: string, part: string): string | undefined => {
  const link = URL.parse(web)
  if (link === null) return undefined
  link.pathname = part
  return link.href
}

/**
 * The name the panel gives the repository in `folder`, and the web page
 * it links to: `owner/name` from an `origin` on a host, linked over https
 * (an http(s) origin keeps its own scheme and port), or the last part of
 * a local origin's path, or of the folder, unlinked.
 */
export const repositoryName = (
  folder: string,
  remoteUrl: string | undefined,
): { readonly label: string; readonly href?: string } => {
  if (remoteUrl === undefined) return { label: lastPart(folder) }
  const named = (
    web: string | undefined,
    path: string,
    linkTo = (part: string): string | undefined => `${web}/${part}`,
  ) => {
    const part = repositoryPart(path)
    if (part === "") return { label: lastPart(folder) }
    const href = web === undefined ? undefined : linkTo(part)
    return href === undefined ? { label: part } : { label: part, href }
  }
  const scp = SCP.exec(remoteUrl)
  if (scp !== null && !remoteUrl.includes("://")) {
    const web = `https://${scp[1] ?? ""}`
    return named(web, scp[2] ?? "", (part) => encodedLink(web, part))
  }
  const url = URL.parse(remoteUrl)
  if (url !== null && url.hostname !== "" && url.protocol !== "file:")
    return named(
      url.protocol === "http:" || url.protocol === "https:"
        ? url.origin
        : `https://${url.hostname}`,
      // Left encoded: decoding a malformed escape throws.
      url.pathname,
    )
  // A local origin: a path, or a file URL.
  const part = repositoryPart(lastPart(url?.protocol === "file:" ? url.pathname : remoteUrl))
  return { label: part === "" ? lastPart(folder) : part }
}

/** What the header calls what is checked out: the branch or the tag, or the commit, short. */
export const refText = (info: RepositoryInfo): string =>
  info.refType === "detached" ? (info.commit?.slice(0, 7) ?? info.ref) : info.ref

const REF_WORD = { branch: "Branch", tag: "Tag", detached: "Detached at" } as const

function RefIcon({ refType }: { readonly refType: RepositoryInfo["refType"] }) {
  const label = REF_WORD[refType]
  switch (refType) {
    case "branch":
      return <GitBranch role="img" aria-label={label} />
    case "tag":
      return <Tag role="img" aria-label={label} />
    case "detached":
      return <GitCommitHorizontal role="img" aria-label={label} />
    default: {
      const unhandled: never = refType
      throw new Error(`The panel has no icon for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The header's line for the repository in `folder`: nothing until its checkout is read. */
export function CheckoutLine({
  folder,
  info,
}: {
  readonly folder: string
  readonly info: InfoRead | undefined
}) {
  if (info === undefined) return null
  if (info._tag === "Failed") return <p className="files-note files-checkout">{info.message}</p>
  const { label, href } = repositoryName(folder, info.info.remoteUrl)
  const { commit, refType } = info.info
  return (
    <p className="files-checkout">
      <FolderGit2 aria-hidden />
      {href === undefined ? (
        <span className="files-checkout-name">
          <ScriptText text={label} oneLine />
        </span>
      ) : (
        <a className="files-checkout-name" href={href} target="_blank" rel="noopener noreferrer">
          <ScriptText text={label} oneLine />
        </a>
      )}
      <span className="files-checkout-ref" title={commit}>
        <RefIcon refType={refType} />
        <span>
          <ScriptText text={refText(info.info)} oneLine />
        </span>
      </span>
      {commit === undefined || refType === "detached" ? null : (
        <span className="files-checkout-commit" title={commit}>
          {commit.slice(0, 7)}
        </span>
      )}
    </p>
  )
}

/**
 * What the dropdown calls a repository: its name, what it has checked out,
 * and its folder, as one line with each character a reader doesn't see
 * marked (`markedOneLine`): an option holds text only, and the folder, the
 * origin and the branch are the author's and the remote's.
 */
export const optionText = (repository: Repository, info: InfoRead | undefined): string => {
  const folder = `./${lastPart(repository.folder)}`
  if (info?._tag !== "Read") return markedOneLine(folder)
  const { label } = repositoryName(repository.folder, info.info.remoteUrl)
  return markedOneLine(`${label} (${refText(info.info)}) in ${folder}`)
}

/** The dropdown of the session's repositories: which one the panel shows, and nothing more. */
export function RepositoryChoice({
  repositories,
  infos,
  shown,
  onChoose,
}: {
  readonly repositories: ReadonlyArray<Repository>
  readonly infos: ReadonlyMap<string, InfoRead>
  readonly shown: Repository
  readonly onChoose: (block: Repository["block"]) => void
}) {
  return (
    <label className="files-choice">
      <span>Repository shown</span>
      <select
        value={shown.block}
        onChange={(event) => {
          const next = repositories.find(({ block }) => block === event.currentTarget.value)
          if (next !== undefined) onChoose(next.block)
        }}
      >
        {repositories.map((repository) => (
          <option key={repository.block} value={repository.block}>
            {optionText(repository, infos.get(repository.block))}
          </option>
        ))}
      </select>
    </label>
  )
}
