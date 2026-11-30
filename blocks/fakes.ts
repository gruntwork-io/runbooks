/**
 * The fake credential provider's script for each provider a credential
 * block names, by provider name (`fakeCredentialProviders`): what the
 * app's dev mode and `runbooks` from source sign credential blocks in with
 * when RUNBOOKS_FAKE_CREDENTIALS=1 (`fakeCredentialsOn`), in place of the
 * plugins. Nothing here starts a binary. One line per provider, its block's
 * fake re-exported under the provider's name:
 *
 *   export { AWS_FAKE as aws } from "./aws-auth/fake.ts"
 *
 * `import * as fakeScripts from "@runbooks/blocks/fakes"` is the
 * provider-to-script map.
 */
export { AWS_FAKE as aws } from "./aws-auth/fake.ts"
export { AZURE_FAKE as azure } from "./azure-auth/fake.ts"
export { GOOGLE_FAKE as google } from "./google-auth/fake.ts"
