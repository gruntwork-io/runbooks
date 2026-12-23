import { describe, expect, it } from "bun:test"
import { blocksOf } from "@runbooks/blocks-core/registry"
import type { FakeScript } from "@runbooks/core/credential/fake"
import { openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { refusalRows } from "@runbooks/core/test-utils/refusalRows"
import * as fakes from "./fakes.ts"
import * as inProcess from "./inProcess.ts"
import * as registry from "./index.ts"

const fakedProviders = [
  ...new Set(
    Object.keys(registry)
      .flatMap((tag) => blocksOf(registry, tag))
      .flatMap((block) => (block.class === "credential" ? [block.provider] : []))
      .filter((provider) => !Object.keys(inProcess).includes(provider)),
  ),
].sort()

const refusals = async (script: FakeScript) => {
  const { session, configured } = await openFake(script)
  const unconfigured = await openFake(script, { settings: { nope: "1" } })
  if (!("result" in configured)) throw new Error(configured.refusal.message)
  const rows = refusalRows(
    configured.result as Parameters<typeof refusalRows>[0],
    script.notSignedInWords ?? "Sign in first.",
  )
  const answers = rows.map(({ method, params }) => session.call(method, params))
  answers.push(unconfigured.session.call("nope", {}))
  return {
    answered: (await Promise.all(answers)).map(refusalOf),
    expected: [
      ...rows.map(({ kind, message }) => ({ kind, message })),
      { kind: "invalidParams", message: "a credential plugin has no method nope" },
    ],
  }
}

describe("the sign-in fakes' refusal of a request every plugin checks first", () => {
  it("answers in the plugins' words, ahead of each fake's own checks", async () => {
    expect(fakedProviders).not.toEqual([])
    expect(Object.keys(fakes).sort()).toEqual(fakedProviders)
    for (const [provider, script] of Object.entries(fakes)) {
      const { answered, expected } = await refusals(script)
      expect([provider, answered]).toEqual([provider, expected])
    }
  })
})
