import type { BlockId, CredentialFailure } from "@runbooks/blocks-core/contract"
import type { GitFailure } from "./failure.ts"
import type { GitProvider } from "./providers.ts"
import { TOKEN_NAMES } from "./token-host.ts"

const PROVIDER_NAMES = { github: "GitHub", gitlab: "GitLab" } as const

export interface GitAccess {
  readonly provider: GitProvider
  readonly host: string
  readonly source: BlockId | undefined
  readonly variable: string | undefined
  readonly own: boolean
}

export interface AccessRefusal {
  readonly text: string
  readonly credential?: CredentialFailure
}

export const accessRefusal = (
  failure: GitFailure,
  { provider, host, source, variable, own }: GitAccess,
  again: string,
  operation: "clone" | "push",
): AccessRefusal | undefined => {
  const name = PROVIDER_NAMES[provider]
  const at = `${name} at ${host}`
  const token = variable ?? TOKEN_NAMES[provider][0]
  const credential: Pick<AccessRefusal, "credential"> =
    source === undefined ? {} : { credential: { block: source, kind: "accessDenied" } }
  const check = `Check that the token's account has access to the repository, and that the token has the permission or scope it needs${operation === "push" ? ", such as write access for a push" : ""}.`
  const setAtStart = "which is set where Runbooks started"
  const refused = (): string => {
    if (own)
      return `${at} refused the token in ${token}, ${setAtStart}. Set a new one there${operation === "push" ? "" : ", or none if the repository is public"}. Then start Runbooks again and ${again}.`
    return `${at} refused access with this block's token. ${source === undefined ? `Give this block a new ${token}` : "Sign in again"}, then ${again}.`
  }
  const forbidden = (): string => {
    if (own)
      return `${at} answered 403: it accepted the token in ${token}, ${setAtStart}, but doesn't let it use the repository. ${check} If you set a new one there${operation === "push" ? "" : ", or none for a public repository"}, start Runbooks again. Then ${again}.`
    return `${at} answered 403: it accepted ${source === undefined ? `the token in ${token}` : "this block's token"}, but doesn't let it use the repository. ${check} Then ${again}.`
  }
  const notFound = (): string => {
    const opening = `${at} answered that the repository wasn't found. Check the repository's URL, and that`
    if (own)
      return `${opening} the token in ${token}, ${setAtStart}, has access to it. If it hasn't, set one there that has, and start Runbooks again. Then ${again}.`
    return `${opening} this block's token has access to it. If it hasn't, ${source === undefined ? `give this block a ${token} that has` : "sign in with an account that has"} access. Then ${again}.`
  }
  switch (failure.kind) {
    case "authenticationRefused":
      return { text: failure.forbidden ? forbidden() : refused(), ...credential }
    case "repositoryNotFound":
      return { text: notFound(), ...credential }
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return undefined
  }
}
