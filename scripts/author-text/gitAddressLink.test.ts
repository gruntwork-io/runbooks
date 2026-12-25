import { describe, expect, it } from "bun:test"
import {
  addresses,
  anotherProtocol,
  connection,
  forAHelper,
  namesOf,
  PASSWORD_AND_PORT,
} from "@runbooks/core/test-utils/gitAddresses"
import { holds } from "@runbooks/core/test-utils/holds"
import { repositoryName } from "@runbooks/app-renderer/files/checkout"

describe("the Files panel's link for an origin", () => {
  it("is to the host git connects to, or there is none", () =>
    holds(
      addresses,
      { runs: 4_000, size: 20, least: { linked: 200, unlinked: 1_500 } },
      (address) => {
        if (forAHelper(address)) {
          expect(repositoryName("/work/infra", address).href).toBeUndefined()
          return "unlinked"
        }
        if (anotherProtocol(address)) return undefined
        const { href } = repositoryName("/work/infra", address)
        if (href === undefined) return "unlinked"
        const theirs = connection(address)
        if (theirs === undefined && PASSWORD_AND_PORT.test(address)) return undefined
        expect(namesOf(theirs?.host ?? "")).toContain(new URL(href).hostname)
        return "linked"
      },
    ))
})
