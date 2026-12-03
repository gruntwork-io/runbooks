/**
 * The credential providers served in process, by provider name: each entry
 * point serves them in place of a plugin (`withInProcess`). One line per
 * provider, its block's forms of it re-exported under the provider's name:
 *
 *   export { GIT_IN_PROCESS as git } from "./git-auth/inProcess.ts"
 *
 * `import * as inProcessProviders from "@runbooks/blocks/inProcess"` is the
 * provider-to-forms map.
 */
export {}
