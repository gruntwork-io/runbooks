import { FolderGit2, GitBranch, GitCommitHorizontal, Tag } from "lucide-react"
import {
  gitRemoteWebHost,
  markedOneLine,
  type Repository,
  type RepositoryInfo,
} from "@runbooks/core/protocol"
import { ScriptText } from "../scriptText.tsx"
import type { InfoRead } from "./repositories.ts"

const lastPart = (path: string) =>
  path
    .split(/[\\/]/)
    .filter((part) => part !== "")
    .at(-1) ?? path

const repositoryPart = (path: string) =>
  path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")

// git's scp-like `[user@]host:path` remote, read here only with `user@`; its host may be a bracketed IPv6 literal.
const SCP = /^[^/@:]+@(\[[^\]/]+\]|[^[\]:/@]+):(.+)$/

const encodedLink = (web: string, part: string): string | undefined => {
  const link = URL.parse(web)
  if (link === null) return undefined
  link.pathname = part
  return link.href
}

export const repositoryName = (
  folder: string,
  remoteUrl: string | undefined,
): { readonly label: string; readonly href?: string } => {
  if (remoteUrl === undefined) return { label: lastPart(folder) }
  // A blank or control character of the path changes no host, but what stands after one may name one.
  const gitHost = URL.parse(
    `https://${gitRemoteWebHost(remoteUrl.replace(/[\s\p{Cc}]/gu, "_")) ?? ""}`,
  )?.hostname
  const named = (
    web: string | undefined,
    path: string,
    linkTo = (part: string): string | undefined => `${web}/${part}`,
  ) => {
    const part = repositoryPart(path)
    if (part === "") return { label: lastPart(folder) }
    const webHost = web === undefined ? undefined : URL.parse(web)?.hostname
    const href = webHost === undefined || webHost !== gitHost ? undefined : linkTo(part)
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
      url.pathname,
    )
  const part = repositoryPart(lastPart(url?.protocol === "file:" ? url.pathname : remoteUrl))
  return { label: part === "" ? lastPart(folder) : part }
}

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
    <p className="files-checkout" data-testid="files-checkout">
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

export const optionText = (repository: Repository, info: InfoRead | undefined): string => {
  const folder = `./${lastPart(repository.folder)}`
  if (info?._tag !== "Read") return markedOneLine(folder)
  const { label } = repositoryName(repository.folder, info.info.remoteUrl)
  return markedOneLine(`${label} (${refText(info.info)}) in ${folder}`)
}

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
