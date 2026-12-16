import type { BlockId, CredentialFailure } from "@runbooks/blocks-core/contract"
import type { GitFailure } from "./failure.ts"
import { TOKEN_NAMES, type TokenProvider } from "./token-host.ts"

const PROVIDER_NAMES = { github: "GitHub", gitlab: "GitLab" } as const

export interface GitAccess {
  readonly provider: TokenProvider
  readonly host: string
  readonly source: BlockId | undefined
}

export interface AccessRefusal {
  readonly text: string
  readonly credential?: CredentialFailure
}

export const accessRefusal = (
  failure: GitFailure,
  { provider, host, source }: GitAccess,
  again: string,
): AccessRefusal | undefined => {
  const name = PROVIDER_NAMES[provider]
  const at = `${name} at ${host}`
  const token = TOKEN_NAMES[provider][0]
  const credential: Pick<AccessRefusal, "credential"> =
    source === undefined ? {} : { credential: { block: source, kind: "accessDenied" } }
  switch (failure.kind) {
    case "authenticationRefused":
      return {
        text: `${at} refused access with this block's token. ${source === undefined ? `Give this block a new ${token}` : "Sign in again"}, then ${again}.`,
        ...credential,
      }
    case "repositoryNotFound":
      return {
        text: `${name} answers "not found" (404) when a token can't see a repository, so check that this block's token can see the repository on ${host}. ${source === undefined ? `Give this block a ${token} that has` : "Sign in with an account that has"} access, then ${again}.`,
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
