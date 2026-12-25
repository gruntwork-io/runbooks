import { describe, expect, it } from "bun:test"
import { Effect, Result } from "effect"
import type { ForgeApiError, ForgeClientShape } from "../services/ForgeClient.ts"

export type ForgeScene = "opened" | "alreadyOpen" | "refused" | "labelsRefused" | "noSuchBase"

export interface ForgeClientSubject {
  readonly client: () => ForgeClientShape<ForgeApiError>
  /** Has the forge answer as it does in this case from here on. */
  readonly arrange: (scene: ForgeScene) => void
  /** Whether the forge takes labels apart from the request, and so can refuse them alone. */
  readonly labelsAlone: boolean
}

export function forgeClientContract(name: string, subject: ForgeClientSubject): void {
  const open = (scene: ForgeScene) => {
    subject.arrange(scene)
    return Effect.runPromise(
      Effect.result(
        subject.client().createPullRequest("fake-forge-token", {
          owner: "acme",
          repo: "infra",
          title: "Add the VPC",
          baseBranch: "main",
          headBranch: "add-vpc",
          labels: ["infra"],
        }),
      ),
    )
  }

  describe(`${name} createPullRequest contract`, () => {
    it("answers with the request it opened", async () => {
      const opened = Result.getOrThrow(await open("opened"))
      expect(opened).toMatchObject({ number: 7, branch: "add-vpc" })
      expect(opened.url).toStartWith("https://")
      expect(opened.labelsRefused).toBeUndefined()
    })

    it("says a request is open already with its own error, in the forge's words", async () => {
      const failure = Result.getOrThrow(Result.flip(await open("alreadyOpen")))
      expect(failure).toMatchObject({
        _tag: "OpenRequestExists",
        refusal: expect.stringContaining("already exists"),
      })
    })

    it.each([
      ["a token that may not open one", "refused"],
      ["a base branch that isn't there", "noSuchBase"],
    ] as const)("fails with the API's error for %s", async (_, scene) => {
      const failure = Result.getOrThrow(Result.flip(await open(scene)))
      expect(failure._tag).toEndWith("ApiError")
    })

    if (subject.labelsAlone)
      it("answers with the request it opened, and why, when its labels are refused", async () => {
        const opened = Result.getOrThrow(await open("labelsRefused"))
        expect(opened.number).toBe(7)
        expect(opened.labelsRefused).toBeString()
      })
  })
}
