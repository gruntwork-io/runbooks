import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import { ConfigWarningCode } from "@runbooks/core/document/configError"
import { loadRunbook } from "@runbooks/core/document/load"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"

const ROOT = path.resolve(import.meta.dir, "..")

const warned = async (
  folder: string,
  codes: ReadonlyArray<ConfigWarningCode> = ConfigWarningCode.literals,
): Promise<Record<string, number>> => {
  const runbooks = [...new Bun.Glob(`${folder}/**/runbook.mdx`).scanSync(ROOT)]
  const found = await Promise.all(
    runbooks.map(async (runbook) => {
      const loaded = await Effect.runPromise(
        loadRunbook(path.join(ROOT, runbook), registry, { appVersion: "999.0.0" }).pipe(
          Effect.provide(NodeFileSystemLive),
        ),
      )
      const { warnings } = loaded._tag === "Invalid" ? loaded : loaded.document
      return warnings.flatMap(({ code }) => (codes.includes(code) ? [`${runbook} ${code}`] : []))
    }),
  )
  const counts: Record<string, number> = {}
  for (const warning of found.flat()) counts[warning] = (counts[warning] ?? 0) + 1
  return counts
}

describe("the warnings at load, on each fixture and sample", () => {
  it("are, on a block's fixtures, only the ones listed here", async () => {
    expect(await warned("blocks/*/testdata")).toEqual({
      "blocks/aws-auth/testdata/misconfigured/runbook.mdx unusedSignIn": 1,
      "blocks/azure-auth/testdata/detect/runbook.mdx unusedSignIn": 2,
      "blocks/azure-auth/testdata/misconfigured/runbook.mdx unusedSignIn": 1,
      "blocks/git-auth/testdata/detect/runbook.mdx unusedSignIn": 2,
      "blocks/git-auth/testdata/misconfigured/runbook.mdx unusedSignIn": 4,
      "blocks/git-pull-request/testdata/gitlab-merge-request/runbook.mdx unnamedGitCredential": 1,
      "blocks/google-auth/testdata/detect/runbook.mdx unusedSignIn": 3,
      "blocks/google-auth/testdata/misconfigured/runbook.mdx unusedSignIn": 1,
      "blocks/inputs/testdata/misconfigured/runbook.mdx ignoredSetting": 1,
    })
  })

  it("name no unused sign-in in the samples, and a script with no repository only in three", async () => {
    expect(await warned("testdata", ["unusedSignIn", "unnamedRepository"])).toEqual({
      "testdata/feature-demos/github-pull-request/runbook.mdx unnamedRepository": 1,
      "testdata/sample-runbooks/next-app/runbook.mdx unnamedRepository": 1,
      "testdata/sample-runbooks/openclaw/runbook.mdx unnamedRepository": 5,
    })
  })
})
