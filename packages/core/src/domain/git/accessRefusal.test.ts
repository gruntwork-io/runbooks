import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { type GitAccess, accessRefusal } from "./accessRefusal.ts"
import type { GitFailure } from "./failure.ts"

const SIGNED_IN = Schema.decodeSync(BlockId)("git")
const AGAIN = "run this block again"

const access = (over: Partial<GitAccess> = {}): GitAccess => ({
  provider: "github",
  host: "github.com",
  source: undefined,
  variable: undefined,
  own: false,
  ...over,
})

const FORBIDDEN: GitFailure = { kind: "authenticationRefused", forbidden: true }
const REFUSED: GitFailure = { kind: "authenticationRefused" }
const NOT_FOUND: GitFailure = { kind: "repositoryNotFound" }

describe("accessRefusal, for a token from the block's variables", () => {
  it("says a 403 was answered with the token accepted, names the variable, and links no block", () => {
    const refusal = accessRefusal(FORBIDDEN, access({ variable: "GH_TOKEN" }), AGAIN, "clone")
    expect(refusal?.text).toStartWith(
      "GitHub at github.com answered 403: it accepted the token in GH_TOKEN",
    )
    expect(refusal?.text).toContain("access to the repository")
    expect(refusal?.text).toEndWith("Then run this block again.")
    expect(refusal?.credential).toBeUndefined()
  })

  it("names GITHUB_TOKEN, GitHub's first, when no variable is known, and GITLAB_TOKEN on GitLab", () => {
    expect(accessRefusal(FORBIDDEN, access(), AGAIN, "clone")?.text).toContain(
      "the token in GITHUB_TOKEN",
    )
    const gitlab = accessRefusal(
      FORBIDDEN,
      access({ provider: "gitlab", host: "gitlab.example.com" }),
      AGAIN,
      "clone",
    )
    expect(gitlab?.text).toStartWith("GitLab at gitlab.example.com answered 403")
    expect(gitlab?.text).toContain("the token in GITLAB_TOKEN")
  })

  it("adds write access only for a push", () => {
    const text = (operation: "clone" | "push") =>
      accessRefusal(FORBIDDEN, access({ variable: "GH_TOKEN" }), AGAIN, operation)?.text
    expect(text("push")).toContain("such as write access for a push")
    expect(text("clone")).not.toContain("write access")
  })

  it("tells the token to be replaced for a refusal of sign-in, and where the repository wasn't found", () => {
    const refused = accessRefusal(REFUSED, access({ variable: "GH_TOKEN" }), AGAIN, "push")
    expect(refused?.text).toBe(
      "GitHub at github.com refused access with this block's token. Give this block a new GH_TOKEN, then run this block again.",
    )
    const missing = accessRefusal(NOT_FOUND, access({ variable: "GH_TOKEN" }), AGAIN, "clone")
    expect(missing?.text).toContain("answered that the repository wasn't found")
    expect(missing?.text).toContain("give this block a GH_TOKEN that has access")
    expect(refused?.credential).toBeUndefined()
    expect(missing?.credential).toBeUndefined()
  })
})

describe("accessRefusal, for the git credential a block names", () => {
  const named = access({ source: SIGNED_IN })

  it("links the block it signed in with, as access denied, for each refusal it speaks of", () => {
    for (const failure of [FORBIDDEN, REFUSED, NOT_FOUND])
      expect(accessRefusal(failure, named, AGAIN, "clone")?.credential, failure.kind).toEqual({
        block: SIGNED_IN,
        kind: "accessDenied",
      })
  })

  it("says this block's token for a 403, to sign in again for a refusal, and to sign in with an account that has access for a missing repository", () => {
    expect(accessRefusal(FORBIDDEN, named, AGAIN, "clone")?.text).toContain(
      "it accepted this block's token",
    )
    expect(accessRefusal(REFUSED, named, AGAIN, "clone")?.text).toContain(
      "Sign in again, then run this block again.",
    )
    expect(accessRefusal(NOT_FOUND, named, AGAIN, "clone")?.text).toContain(
      "sign in with an account that has access",
    )
  })

  it("puts the caller's own words where it says what to do again", () => {
    expect(
      accessRefusal(REFUSED, named, "run this block again with Branch Name add-vpc", "push")?.text,
    ).toEndWith("then run this block again with Branch Name add-vpc.")
  })
})

describe("accessRefusal, for a token of the person's own", () => {
  const own = access({ variable: "GH_TOKEN", own: true })
  const at = "GitHub at github.com"
  const set = "which is set where Runbooks started"
  const check =
    "Check that the token's account has access to the repository, and that the token has the permission or scope it needs"

  it("says which variable the refused token is in and where it was set, for a clone and a push", () => {
    expect(accessRefusal(REFUSED, own, AGAIN, "clone")).toEqual({
      text: `${at} refused the token in GH_TOKEN, ${set}. Set a new one there, or none if the repository is public. Then start Runbooks again and run this block again.`,
    })
    expect(accessRefusal(REFUSED, own, AGAIN, "push")).toEqual({
      text: `${at} refused the token in GH_TOKEN, ${set}. Set a new one there. Then start Runbooks again and run this block again.`,
    })
  })

  it("says the same of a 403, the token accepted", () => {
    expect(accessRefusal(FORBIDDEN, own, AGAIN, "clone")).toEqual({
      text: `${at} answered 403: it accepted the token in GH_TOKEN, ${set}, but doesn't let it use the repository. ${check}. If you set a new one there, or none for a public repository, start Runbooks again. Then run this block again.`,
    })
    expect(accessRefusal(FORBIDDEN, own, AGAIN, "push")).toEqual({
      text: `${at} answered 403: it accepted the token in GH_TOKEN, ${set}, but doesn't let it use the repository. ${check}, such as write access for a push. If you set a new one there, start Runbooks again. Then run this block again.`,
    })
  })

  it("reads as before for a token from the block's env, and for a sign-in block's", () => {
    const env = access({ variable: "GH_TOKEN" })
    const signedIn = access({ variable: "GH_TOKEN", source: SIGNED_IN })
    expect(accessRefusal(REFUSED, env, AGAIN, "clone")?.text).toBe(
      `${at} refused access with this block's token. Give this block a new GH_TOKEN, then run this block again.`,
    )
    expect(accessRefusal(FORBIDDEN, env, AGAIN, "clone")?.text).toBe(
      `${at} answered 403: it accepted the token in GH_TOKEN, but doesn't let it use the repository. ${check}. Then run this block again.`,
    )
    expect(accessRefusal(REFUSED, signedIn, AGAIN, "clone")?.text).toBe(
      `${at} refused access with this block's token. Sign in again, then run this block again.`,
    )
    expect(accessRefusal(FORBIDDEN, signedIn, AGAIN, "clone")?.text).toBe(
      `${at} answered 403: it accepted this block's token, but doesn't let it use the repository. ${check}. Then run this block again.`,
    )
    const notFound = `${at} answered that the repository wasn't found. Check the repository's URL, and that this block's token has access to it. If it hasn't, `
    expect(accessRefusal(NOT_FOUND, env, AGAIN, "clone")?.text).toBe(
      `${notFound}give this block a GH_TOKEN that has access. Then run this block again.`,
    )
    expect(accessRefusal(NOT_FOUND, signedIn, AGAIN, "clone")?.text).toBe(
      `${notFound}sign in with an account that has access. Then run this block again.`,
    )
  })

  it("says of a repository not found which variable the token is in and where it was set, for a clone and a push", () => {
    for (const operation of ["clone", "push"] as const)
      expect(accessRefusal(NOT_FOUND, own, AGAIN, operation), operation).toEqual({
        text: `${at} answered that the repository wasn't found. Check the repository's URL, and that the token in GH_TOKEN, ${set}, has access to it. If it hasn't, set one there that has, and start Runbooks again. Then run this block again.`,
      })
  })
})

describe("accessRefusal, for a failure that is not about access", () => {
  it("says nothing of each other kind", () => {
    const others: ReadonlyArray<GitFailure> = [
      { kind: "stoppedByRunbooks" },
      { kind: "hostKeyNotTrusted" },
      { kind: "stalled", seconds: 45 },
      { kind: "unreachable" },
      { kind: "dubiousOwnership" },
      { kind: "branchExists" },
      { kind: "objectsMissing" },
      { kind: "other" },
    ]
    for (const failure of others)
      expect(
        accessRefusal(failure, access({ source: SIGNED_IN }), AGAIN, "clone"),
        failure.kind,
      ).toBeUndefined()
  })
})
