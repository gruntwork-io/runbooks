import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Arbitrary, Effect, Option } from "effect"
import { gitRemoteWebHost, parseGitRemoteUrl } from "@runbooks/core/domain/git/remote-url"
import { stripUrlCredentials } from "@runbooks/core/domain/git/url"
import { parseRemoteSource, redactSourceCredentials } from "@runbooks/core/remote-source"
import {
  addresses,
  anotherProtocol,
  connection,
  forAHelper,
  named,
  namesOf,
  overSsh,
  PASSWORD_AND_PORT,
} from "@runbooks/core/test-utils/gitAddresses"
import { holds, oneOf, textOf } from "@runbooks/core/test-utils/holds"

describe("the host of a git address", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "git-addresses-"))
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }))

  /** `--diag-url` prints where git would connect, and connects to nothing. */
  const git = (...args: ReadonlyArray<string>) =>
    spawnSync("git", args, {
      cwd: folder,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1" },
    }).stdout
  beforeAll(() => void git("init", "--quiet", "--bare"))

  it.each([
    "ssh://git@evil%2f.host/o/r.git",
    "ssh://host#@evil/o/r.git",
    "git@ｈost:o/r.git",
    "https:/host/o/r.git",
    "[git@host:x]:o/r.git",
    "ssh://git@github.com/x@[evil.example]/../o/r.git",
    "ssh://github.com/x%40%5Bevil.example%5d:22/o/r.git",
    "git@github.com:x@[evil.example]:o/r.git",
    "ssh://x%2Fy@host/o/r.git",
    "ssh://me:pw@host:22/o/r.git",
    "git+ssh://git@Host:022/o/r.git",
    "ssh://host:/o/r.git",
    "ssh://host:65536/o/r.git",
    "[git@host:22]:o/r.git",
    "git@[::1]:o/r.git",
    "ssh+git://a@b@[2001:DB8::0:1]:22/~/r.git",
  ])("names the host git connects to, or none: %s", (address) => {
    const [, at, on] =
      /^Diag: userandhost=(.*)\nDiag: port=(.*)$/m.exec(git("fetch-pack", "--diag-url", address)) ??
      []
    expect(at).toBeString()
    const theirs = named(at!, on === "NONE" ? undefined : Number(on))
    expect(overSsh(address)).toEqual(theirs)
    const ours = parseGitRemoteUrl(address)
    if (ours !== undefined && theirs !== undefined)
      expect(namesOf(theirs.host)).toContain(ours.hostname)
  })

  it("is the one git connects to, or the address is refused", () =>
    holds(addresses, { runs: 4_000, size: 20, least: { read: 700, refused: 1_500 } }, (address) => {
      if (forAHelper(address)) {
        expect(parseGitRemoteUrl(address)).toBeUndefined()
        expect(gitRemoteWebHost(address)).toBeUndefined()
        return "refused"
      }
      if (anotherProtocol(address)) return undefined
      const ours = parseGitRemoteUrl(address)
      const theirs = connection(address)
      if (theirs === undefined && !address.startsWith("http") && !PASSWORD_AND_PORT.test(address))
        expect(ours?.hostname || undefined).toBeUndefined()
      if (ours !== undefined && theirs !== undefined) {
        const { hostname, port: on } = ours
        expect(namesOf(theirs.host)).toContain(hostname)
        expect(on && Number(on)).toBe(theirs.port)
      }
      const web = gitRemoteWebHost(address)?.replace(/:\d+$/, "")
      if (web !== undefined && theirs !== undefined) expect(namesOf(theirs.host)).toContain(web)
      return ours === undefined ? "refused" : theirs === undefined ? undefined : "read"
    }))

  it("is the one that a runbook's address shows and is cloned from, or it is refused", () => {
    const sources = Arbitrary.map(Arbitrary.all([oneOf(["", "git::"]), addresses]), (parts) =>
      parts.join(""),
    )
    return holds(
      sources,
      { runs: 4_000, size: 20, least: { opened: 100, refused: 2_000 } },
      (source) => {
        const opened = Option.getOrUndefined(
          Effect.runSync(Effect.option(parseRemoteSource(source))),
        )
        if (opened === undefined) return "refused"
        const cloned = connection(opened.cloneURL)
        if (cloned === undefined) return undefined
        expect(namesOf(cloned.host)).toContain(new URL(`https://${opened.host}`).hostname)
        return "opened"
      },
    )
  })
})

describe("an address with its password hidden", () => {
  const hostOf = (address: string) => parseGitRemoteUrl(address)?.host || undefined

  it("is still refused if it was, and names no other host", () =>
    holds(addresses, { runs: 4_000, size: 20, least: { read: 700, refused: 1_500 } }, (address) => {
      const before = hostOf(address)
      const after = hostOf(stripUrlCredentials(address))
      if (after !== undefined) expect(after).toBe(before!)
      const theirs = connection(address)
      const web = gitRemoteWebHost(stripUrlCredentials(address))?.replace(/:\d+$/, "")
      if (web !== undefined && theirs !== undefined && !anotherProtocol(address))
        expect(namesOf(theirs.host)).toContain(web)
      return before === undefined ? "refused" : "read"
    }))

  it("shows no part of the password, whatever is in it", () => {
    const password = textOf(["SECRET", "/", "?", "#", ":", "%2f", "%40", "[", "]", "\\", ".."], 8)
    const withOne = Arbitrary.map(
      Arbitrary.all([oneOf(["https://", "http://", "ssh://"]), password]),
      ([scheme, rest]) => `${scheme}me:SECRET${rest}@host.example/o/r.git`,
    )
    return holds(withOne, { runs: 2_000, size: 20, least: {} }, (address) => {
      expect(stripUrlCredentials(address)).not.toContain("SECRET")
      expect(redactSourceCredentials(address)).not.toContain("SECRET")
      return undefined
    })
  })
})
