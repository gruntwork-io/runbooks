import type { InProcessForms } from "@runbooks/core/credential/inProcess"
import {
  faceValueGitCredentialProvider,
  gitCredentialProvider,
} from "@runbooks/core/domain/gitAuth/live"

export const GIT_IN_PROCESS = {
  live: gitCredentialProvider,
  faceValue: faceValueGitCredentialProvider,
} satisfies InProcessForms<unknown>
