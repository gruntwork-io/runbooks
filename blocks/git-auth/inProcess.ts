/**
 * GitAuth's `git` provider, served in process (`blocks/inProcess.ts`): it
 * is TypeScript in the core (`domain/gitAuth`), not a plugin binary, so it
 * has no pin and no fake.
 */
import type { InProcessForms } from "@runbooks/core/credential/inProcess"
import {
  faceValueGitCredentialProvider,
  gitCredentialProvider,
} from "@runbooks/core/domain/gitAuth/live"

export const GIT_IN_PROCESS = {
  live: gitCredentialProvider,
  faceValue: faceValueGitCredentialProvider,
} satisfies InProcessForms<unknown>
