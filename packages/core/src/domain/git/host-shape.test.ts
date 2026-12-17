import { describe, expect, it } from "bun:test"
import { tryNormalizeGitHubHost } from "./github-host.ts"
import { tryNormalizeGitLabHost } from "./gitlab-host.ts"
import { isDnsHost, isDnsOrIpv6Host } from "./host-shape.ts"

const THE_PARSER_ADMITS = ["$", "(", ";", ",", "'", "*", "`"]

describe("a host with a character the URL parser admits", () => {
  it.each(THE_PARSER_ADMITS)("%s is one the parser takes in a host", (char) => {
    expect(new URL(`https://a${char}b.example`).host).toContain(char)
  })

  it.each(THE_PARSER_ADMITS)("%s is no DNS host, however it is written", (char) => {
    for (const host of [`a${char}b.example`, `a.b${char}`, `${char}a.example:8443`]) {
      expect([host, isDnsHost(host), isDnsOrIpv6Host(host)]).toEqual([host, false, false])
    }
  })

  it.each(THE_PARSER_ADMITS)("%s reaches no host either forge's code keeps", (char) => {
    for (const host of [`a${char}b.example`, `https://a${char}b.example`]) {
      expect([host, tryNormalizeGitHubHost(host), tryNormalizeGitLabHost(host)]).toEqual([
        host,
        undefined,
        undefined,
      ])
    }
  })
})
