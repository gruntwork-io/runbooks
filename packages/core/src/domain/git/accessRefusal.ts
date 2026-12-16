import type { BlockId, CredentialFailure } from "@runbooks/blocks-core/contract"
import type { GitFailure } from "./failure.ts"
import { TOKEN_NAMES, type TokenProvider } from "./token-host.ts"

const PROVIDER_NAMES = { github: "GitHub", gitlab: "GitLab" } as const

export interface GitAccess {
  readonly provider: TokenProvider
  readonly host: string
  readonly source: BlockId | undefined
  readonly variable: string | undefined
}

export interface AccessRefusal {
  readonly text: string
  readonly credential?: CredentialFailure
}

export const accessRefusal = (
  failure: GitFailure,
  { provider, host, source, variable }: GitAccess,
  again: string,
  operation: "clone" | "push",
): AccessRefusal | undefined => {
  const name = PROVIDER_NAMES[provider]
  const at = `${name} at ${host}`
  const token = variable ?? TOKEN_NAMES[provider][0]
  const credential: Pick<AccessRefusal, "credential"> =
    source === undefined ? {} : { credential: { block: source, kind: "accessDenied" } }
  switch (failure.kind) {
    case "authenticationRefused":
      return {
        text: failure.forbidden
          ? `${at} answered 403: it accepted ${source === undefined ? `the token in ${token}` : "this block's token"}, but doesn't let it use the repository. Check that the token's account has access to the repository, and that the token has the permission or scope it needs${operation === "push" ? ", such as write access for a push" : ""}. Then ${again}.`
          : `${at} refused access with this block's token. ${source === undefined ? `Give this block a new ${token}` : "Sign in again"}, then ${again}.`,
        ...credential,
      }
    case "repositoryNotFound":
      return {
        text: `${at} answered that the repository wasn't found. Check the repository's URL, and that this block's token has access to it. If it hasn't, ${source === undefined ? `give this block a ${token} that has` : "sign in with an account that has"} access. Then ${again}.`,
        ...credential,
      }
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "sparseUnsupported":
    case "other":
      return undefined
  }
}
