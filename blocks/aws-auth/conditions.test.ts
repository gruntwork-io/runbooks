import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { serveEngine } from "@runbooks/core/handlers"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  credentialOnce,
  openTrusted,
  type TrustedSession,
} from "@runbooks/core/test-utils/credentialSession"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { awsAuth } from "./block.ts"
import { AWS_FAKE } from "./fake.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const trusted = <A>(
  runbook: string,
  use: (s: TrustedSession) => Effect.Effect<A, unknown>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* use(yield* openTrusted(RUNBOOK))
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, AwsAuth: awsAuth },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(fakeCredentialProviders({ aws: AWS_FAKE })),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])),
        ),
      ),
    ),
  )

const ssoRegionOf = (s: TrustedSession) =>
  Effect.gen(function* () {
    const state = yield* credentialOnce(s, "aws", "SignedOut")
    if (state._tag !== "SignedOut") throw new Error(state._tag)
    return state.methods.find((method) => method.name === "sso")?.defaults?.["ssoRegion"]
  })

describe("AwsAuth's ssoRegion with a condition on a key of a map field", () => {
  const SSO_REGION = "{{ if .inputs.tags.region }}eu-west-1{{ else }}ap-south-1{{ end }}"
  const runbook = [
    '<Form id="cfg">\n```yaml\n- name: tags\n  type: map\n  default: {}\n```\n</Form>',
    `<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} inputsId="cfg" ssoRegion=${JSON.stringify(SSO_REGION)} />`,
  ].join("\n\n")

  it("signs in with the else arm for a key the field lacks, and the then arm once the key is set and submitted", async () => {
    const regions = await trusted(runbook, (s) =>
      Effect.gen(function* () {
        const before = yield* ssoRegionOf(s)
        yield* s.client.SetValues({
          session: s.session,
          block: blockId("cfg"),
          values: { tags: { region: "x" } },
        })
        yield* s.client.RunBlock({ session: s.session, block: blockId("cfg") })
        const after = yield* ssoRegionOf(s)
        return [before, after]
      }),
    )
    expect(regions).toEqual(["ap-south-1", "eu-west-1"])
  })
})
