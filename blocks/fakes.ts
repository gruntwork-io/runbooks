/**
 * The fake credential provider's script for each provider a credential
 * block names, by provider name (`fakeCredentialProviders`): what the
 * app's dev mode and `runbooks` from source sign credential blocks in with
 * when RUNBOOKS_FAKE_CREDENTIALS=1 (`fakeCredentialsOn`), in place of the
 * plugins. Nothing here starts a binary. One line per provider, beside its
 * block:
 *
 *   aws: AWS_FAKE,
 */
import type { FakeScript } from "@runbooks/core/credential/fake"
import { AWS_FAKE } from "./aws-auth/fake.ts"
import { AZURE_FAKE } from "./azure-auth/fake.ts"
import { GOOGLE_FAKE } from "./google-auth/fake.ts"

export const fakeScripts: { readonly [provider: string]: FakeScript } = {
  aws: AWS_FAKE,
  azure: AZURE_FAKE,
  google: GOOGLE_FAKE,
}
