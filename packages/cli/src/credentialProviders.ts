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

export const FAKE_CREDENTIALS = "RUNBOOKS_FAKE_CREDENTIALS"

export const fakeCredentialsOn = (
  runbooks: Runbooks,
  environment: Readonly<Record<string, string>>,
): boolean => !isCompiled(runbooks) && environment[FAKE_CREDENTIALS] === "1"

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
  readonly runbooks: Runbooks
  readonly environment: Readonly<Record<string, string>>
  readonly runFolders: Set<string>
}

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
