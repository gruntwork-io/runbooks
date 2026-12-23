import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import type { ConfigWarningCode } from "@runbooks/core/document/configError"
import { loadRunbook } from "@runbooks/core/document/load"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"

const ROOT = path.resolve(import.meta.dir, "..")

const RUNBOOKS = ["testdata", "blocks/*/testdata"]
  .flatMap((folder) => [...new Bun.Glob(`${folder}/**/runbook.mdx`).scanSync(ROOT)])
  .sort()

const warned = async (code: ConfigWarningCode): Promise<Record<string, number>> => {
  const counts = await Promise.all(
    RUNBOOKS.map(async (runbook) => {
      const loaded = await Effect.runPromise(
        loadRunbook(path.join(ROOT, runbook), registry, { appVersion: "999.0.0" }).pipe(
          Effect.provide(NodeFileSystemLive),
        ),
      )
      const { warnings } = loaded._tag === "Invalid" ? loaded : loaded.document
      return [runbook, warnings.filter((warning) => warning.code === code).length] as const
    }),
  )
  return Object.fromEntries(counts.filter(([, count]) => count > 0))
}

describe("the warnings at load about where a script would act, on each fixture and sample", () => {
  it("names a sign-in no block names only where a block's own sign-in fixtures hold one", async () => {
    expect(await warned("unusedSignIn")).toEqual({
      "blocks/aws-auth/testdata/misconfigured/runbook.mdx": 1,
      "blocks/azure-auth/testdata/detect/runbook.mdx": 2,
      "blocks/azure-auth/testdata/misconfigured/runbook.mdx": 1,
      "blocks/git-auth/testdata/detect/runbook.mdx": 2,
      "blocks/git-auth/testdata/misconfigured/runbook.mdx": 4,
      "blocks/google-auth/testdata/detect/runbook.mdx": 3,
      "blocks/google-auth/testdata/misconfigured/runbook.mdx": 1,
    })
  })

  it("names a script that reads $REPO_FILES and names no repository only in three samples", async () => {
    expect(await warned("unnamedRepository")).toEqual({
      "testdata/feature-demos/github-pull-request/runbook.mdx": 1,
      "testdata/sample-runbooks/next-app/runbook.mdx": 1,
      "testdata/sample-runbooks/openclaw/runbook.mdx": 5,
    })
  })
})
