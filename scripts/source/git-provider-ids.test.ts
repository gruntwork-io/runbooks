import { describe, expect, it } from "bun:test"
import { GIT_PROVIDERS } from "@runbooks/core/domain/git/providers"
import { GIT_PROVIDER_IDS } from "../oxlint-plugin.ts"

describe("git-provider-choice-names-every-provider", () => {
  it("knows every git provider's id", () => {
    expect([...GIT_PROVIDER_IDS]).toEqual([...GIT_PROVIDERS])
  })
})
