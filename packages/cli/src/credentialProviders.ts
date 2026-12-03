/**
 * What `runbooks test` and `runbooks mcp` sign credential blocks in with.
 *
 * - The providers in `@runbooks/blocks/inProcess` run in process, GitAuth's
 *   `git` among them. `runbooks test` takes what they find at face value,
 *   as today's test runner; `runbooks mcp` runs them live, as the app:
 *   `git` checks a token with its host, reads gh's and glab's logins, and
 *   offers Sign in with GitHub.
 * - Every other provider is the plugin of its name, from the vendored
 *   plugins (`vendoredPlugins`, `nodeCredentialProviders`), as in the app.
 * - From source, asked for them (`fakeCredentialsOn`), they sign in against the
 *   fakes (`@runbooks/blocks/fakes`) instead, which run in memory and start
 *   no binary, and `runbooks mcp` takes what the in-process ones find at
 *   face value too, as the app's dev mode: for the tests whose runbooks
 *   sign in with the fakes' logins and fake tokens.
 */
import path from "node:path"
import { type Layer, Record as Rec } from "effect"
import * as fakeScripts from "@runbooks/blocks/fakes"
import * as inProcessProviders from "@runbooks/blocks/inProcess"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import type { Environment } from "@runbooks/core/services/Environment"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitHubClient } from "@runbooks/core/services/GitHubClient"
import type { GitLabClient } from "@runbooks/core/services/GitLabClient"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  nodeCredentialProviders,
  type NodeCredentialProvidersConfig,
  type VendoredPlugins,
} from "@runbooks/platform-node/layers/NodeCredentialProviders"
import { isCompiled, type Runbooks } from "./runbooksBinary.ts"

/** The variable that asks a `runbooks` run from source for the fake credential providers. */
export const FAKE_CREDENTIALS = "RUNBOOKS_FAKE_CREDENTIALS"

/**
 * Whether credential blocks sign in against the fakes, as the app's dev
 * mode: only a `runbooks` that is not compiled, run from source by Bun,
 * with RUNBOOKS_FAKE_CREDENTIALS=1. A compiled `runbooks` never does,
 * whatever its environment says.
 */
export const fakeCredentialsOn = (
  runbooks: Runbooks,
  environment: Readonly<Record<string, string>>,
): boolean => !isCompiled(runbooks) && environment[FAKE_CREDENTIALS] === "1"

/**
 * The vendored credential plugins for `runbooks`:
 * a compiled one's beside it, with the lock beside its bin folder, as a
 * packaged app holds both; else `repository`'s resources/bin and
 * resources/plugins.lock (`just fetch-plugins`).
 */
export function vendoredPlugins(runbooks: Runbooks, repository: string): VendoredPlugins {
  const { execPath } = runbooks
  return isCompiled(runbooks)
    ? {
        binDir: path.dirname(execPath),
        lockFile: path.join(path.dirname(execPath), "..", "plugins.lock"),
        whenMissing: "Runbooks is installed with it beside runbooks: reinstall Runbooks.",
      }
    : {
        binDir: path.join(repository, "resources", "bin"),
        lockFile: path.join(repository, "resources", "plugins.lock"),
        whenMissing: "Run `just fetch-plugins` in the repository, which puts it there.",
      }
}

export interface CliCredentialProvidersConfig extends NodeCredentialProvidersConfig {
  /** This `runbooks`: a compiled one's are never the fakes (`fakeCredentialsOn`). */
  readonly runbooks: Runbooks
  /** Its environment: from source, RUNBOOKS_FAKE_CREDENTIALS=1 asks for the fakes. */
  readonly environment: Readonly<Record<string, string>>
}

/** Each command's providers, as the module comment says. */
export const cliCredentialProviders = (
  config: CliCredentialProvidersConfig,
): {
  readonly test: Layer.Layer<CredentialProviders, never, FileSystem>
  readonly mcp: Layer.Layer<
    CredentialProviders,
    never,
    FileSystem | GitHubClient | GitLabClient | ProcessSpawner | Environment
  >
} => {
  const fakes = fakeCredentialsOn(config.runbooks, config.environment)
  const others = fakes ? fakeCredentialProviders(fakeScripts) : nodeCredentialProviders(config)
  const atFaceValue = withInProcess(
    Rec.map(inProcessProviders, ({ faceValue }) => faceValue),
    others,
  )
  return {
    test: atFaceValue,
    mcp: fakes
      ? atFaceValue
      : withInProcess(
          Rec.map(inProcessProviders, ({ live }) => live),
          others,
        ),
  }
}
