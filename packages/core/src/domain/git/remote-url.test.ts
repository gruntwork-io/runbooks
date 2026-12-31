import { describe, it, expect } from "bun:test"
import {
  gitRemoteOwnerRepo,
  gitRemoteWebHost,
  parseGitRemoteUrl,
  UNENCODED_PASSWORD,
} from "./remote-url.ts"

type Parsed = NonNullable<ReturnType<typeof parseGitRemoteUrl>>

const PARSES: Array<[string, Partial<Parsed>]> = [
  [
    "https://github.com/o/r.git",
    {
      scpLike: false,
      scheme: "https",
      hostname: "github.com",
      host: "github.com",
      path: "/o/r.git",
    },
  ],
  ["https://GitHub.com/o/r", { hostname: "github.com", host: "github.com" }],
  [
    "https://gitlab.example.com:8443/g/p.git",
    { hostname: "gitlab.example.com", port: "8443", host: "gitlab.example.com:8443" },
  ],
  ["https://github.com:443/o/r", { port: undefined, host: "github.com" }],
  [
    "https://x-access-token:secret@github.com/o/r.git",
    { user: "x-access-token", host: "github.com" },
  ],
  ["https://me:pass%2Fword@github.com/o/r.git", { user: "me", host: "github.com" }],
  ["https://[::1]:8443/o/r.git", { hostname: "[::1]", port: "8443", host: "[::1]:8443" }],
  [
    "http://gitlab.local/g/sub/p.git",
    { scheme: "http", host: "gitlab.local", path: "/g/sub/p.git" },
  ],
  [
    "ssh://git@host.example.com:2222/o/r.git",
    {
      scheme: "ssh",
      user: "git",
      hostname: "host.example.com",
      port: "2222",
      host: "host.example.com:2222",
      path: "/o/r.git",
    },
  ],
  [
    "ssh://git@[::1]:2222/o/r.git",
    { user: "git", hostname: "[::1]", port: "2222", host: "[::1]:2222" },
  ],
  ["ssh://Git.Example.com/o/r", { hostname: "git.example.com", user: undefined }],
  ["git://git.example.com/o/r.git", { scheme: "git", host: "git.example.com" }],
  ["file:///srv/git/o/r.git", { scheme: "file", hostname: "", host: "", path: "/srv/git/o/r.git" }],
  [
    "git@github.com:o/r.git",
    {
      scpLike: true,
      scheme: "ssh",
      user: "git",
      hostname: "github.com",
      host: "github.com",
      path: "o/r.git",
    },
  ],
  [
    "deploy@gitlab.example.com:group/sub/project.git",
    { user: "deploy", host: "gitlab.example.com", path: "group/sub/project.git" },
  ],
  ["github.com:o/r", { user: undefined, host: "github.com", path: "o/r" }],
  ["git@GitHub.com:o/r", { hostname: "github.com" }],
  [
    "git@host:2222/o/r.git",
    { hostname: "host", port: undefined, host: "host", path: "2222/o/r.git" },
  ],
  ["git@host:/srv/o/r.git", { host: "host", path: "/srv/o/r.git" }],
  ["git@[::1]:o/r.git", { user: "git", hostname: "[::1]", host: "[::1]", path: "o/r.git" }],
  ["[::1]:o/r.git", { user: undefined, hostname: "[::1]", path: "o/r.git" }],
  ["git@[2001:DB8:0:0::1]:o/r", { hostname: "[2001:db8::1]" }],
  [
    "git@[gitlab.corp:2222]:grp/proj.git",
    { hostname: "gitlab.corp", port: "2222", host: "gitlab.corp:2222", path: "grp/proj.git" },
  ],
  ["git@[gitlab.corp]:grp/proj.git", { hostname: "gitlab.corp", port: undefined }],
  [
    "[git@gitlab.corp:2222]:platform/infra.git",
    {
      scpLike: true,
      scheme: "ssh",
      user: "git",
      hostname: "gitlab.corp",
      port: "2222",
      host: "gitlab.corp:2222",
      path: "platform/infra.git",
    },
  ],
  [
    "[git@gitlab.corp]:platform/infra.git",
    { user: "git", hostname: "gitlab.corp", port: undefined, host: "gitlab.corp" },
  ],
  [
    "[gitlab.corp:2222]:platform/infra.git",
    { user: undefined, hostname: "gitlab.corp", port: "2222" },
  ],
  ["[git@GitLab.Corp:2222]:platform/infra.git", { hostname: "gitlab.corp" }],
  ["[git@::1]:o/r.git", { user: "git", hostname: "[::1]", port: undefined, path: "o/r.git" }],
  ["ssh://git@ssh.github.com:443/o/r.git", { host: "ssh.github.com:443" }],
  ["ssh://git@host.example.com:/o/r.git", { port: undefined, host: "host.example.com" }],
  ["https://git.example.com/gitlab/group/p.git", { path: "/gitlab/group/p.git" }],
  ["https://bücher.example/o/r.git", { host: "xn--bcher-kva.example" }],
  ["git@bücher.example:o/r.git", { host: "bücher.example" }],
  ["https://me:p%40ss@github.com/o/r.git", { host: "github.com" }],
  ["HTTPS://github.com/o/r.git", { scheme: "https", host: "github.com" }],
  ["https://host/@user/repo", { path: "/@user/repo" }],
  ["https://github.com/o/r/tree/pkg@1.0.0/runbook", { host: "github.com" }],
  ["https://github.com/o/r/blob/pkg@1.0.0/runbook.mdx", { host: "github.com" }],
  ["https://gitlab.com/g/s/r/-/tree/pkg@1.0.0", { host: "gitlab.com" }],
  ["https://github.com/o/r.git?ref=pkg@1.0.0", { path: "/o/r.git" }],
  ["ssh://git@host/o/pkg@1.0.0", { path: "/o/pkg@1.0.0" }],
  ["git@host:o/pkg@1.0.0", { path: "o/pkg@1.0.0" }],
  ["https://github.com/o/r//a/b@1/x?ref=main", { path: "/o/r//a/b@1/x" }],
  ["https://gitlab.com/g/s/r//a/b@1", { path: "/g/s/r//a/b@1" }],
  ["https://gitlab.com/g/s/r/-/tree/a@1/-/b", { host: "gitlab.com" }],
  ["https://github.com/o/r//a@1/-/b", { path: "/o/r//a@1/-/b" }],
  ["https://github.com/o/@scope/pkg", { path: "/o/@scope/pkg" }],
  ["https://host.example/@user.name/repo", { path: "/@user.name/repo" }],
  ["https://host.example/@user.name/repo/tree/main/x", { host: "host.example" }],
  ["https://u:pw@host/@user/repo", { user: "u", path: "/@user/repo" }],
  ["https://host/@user/repo?ref=feature/x", { path: "/@user/repo" }],
  ["https://host/@user/repo//sub/dir?ref=main", { path: "/@user/repo//sub/dir" }],
  ["https://host/@user/repo/tree/main", { path: "/@user/repo/tree/main" }],
  ["https://host/@user/repo/blob/main/x.mdx", { path: "/@user/repo/blob/main/x.mdx" }],
  ["https://host/@user/repo/-/tree/main", { path: "/@user/repo/-/tree/main" }],
  ["https://host/o/r/tree/pkg@1.0.0/x/y", { path: "/o/r/tree/pkg@1.0.0/x/y" }],
  ["https://host/g/s/r/-/tree/pkg@1.0.0/x/y", { path: "/g/s/r/-/tree/pkg@1.0.0/x/y" }],
  ["https://host/o/r.git?ref=pkg@1.0.0", { host: "host" }],
  ["https://host/o/r?ref=pkg@1.0.0/x", { host: "host" }],
  ["https://host:8443/o/r.git#pkg@v1.next", { host: "host:8443" }],
  ["https://github.com/o/r?ref=a@b.example/c", { host: "github.com" }],
  ["https://10.0.0.5:3000/o/r?ref=a@b.example/c", { host: "10.0.0.5:3000" }],
  ["https://localhost:3000/o/r?ref=a@b.example/c", { host: "localhost:3000" }],
  ["https://[::1]:8443/o/r?ref=a@b.example/c", { host: "[::1]:8443" }],
  ["https://bücher.example/o/r?ref=a@b.example/c", { host: "xn--bcher-kva.example" }],
]

const REJECTS: Array<[string, string]> = [
  ["", "empty"],
  ["not-a-url", "no scheme and no colon"],
  ["/srv/git/o/r.git", "local path"],
  ["./o:r", "local path with a colon after a slash"],
  ["C:/repos/o/r", "Windows drive path"],
  ["ext::sh -c touch% /tmp/pwned", "remote helper"],
  ["fd::17/foo", "remote helper"],
  ["-u@host:x", "leading -"],
  ["--upload-pack=touch /tmp/x:o/r", "leading -"],
  ["-oProxyCommand=evil:o/r", "leading -"],
  ["git@-oProxyCommand=evil:o/r", "host starts with -"],
  ["-oProxyCommand=evil@host:o/r", "user starts with -"],
  ["git@[-oProxyCommand=evil:22]:o/r", "bracketed host starts with -"],
  ["[git@-oProxyCommand=evil:22]:o/r", "bracketed host starts with -"],
  ["[-oProxyCommand=evil@host:22]:o/r", "bracketed user starts with -"],
  ["ssh://-oProxyCommand=evil/o/r", "URL host starts with -"],
  ["ssh://-oProxyCommand=evil@host/o/r", "URL user starts with -"],
  ["https://-evil.example.com/o/r", "URL host starts with -"],
  ["a@b@host:o/r", "@ inside the host"],
  ["git@ho[st:o/r", "[ inside the host"],
  ["git@host]:o/r", "] inside the host"],
  ["git@[::1:o/r", "unbalanced ["],
  ["git@[::1]x:o/r", "text after ]"],
  ["git@[::1]/o/r", "bracketed host with no path colon"],
  ["git@[gitlab.corp:99999]:o/r", "port out of range"],
  ["git@[not:an:ipv6:host]:o/r", "neither IPv6 nor host:port"],
  ["[git@gitlab.corp:2222:x]:o/r", "neither IPv6 nor host:port"],
  ["git@[git@gitlab.corp]:o/r", "a user both outside and inside the brackets"],
  ["[a@b@gitlab.corp]:o/r", "@ inside the bracketed user"],
  ["git@[fe80::1%eth0]:g/p.git", "IPv6 zone id"],
  ["[git@fe80::1%eth0]:g/p.git", "IPv6 zone id"],
  ["[fe80::1%eth0]:g/p.git", "IPv6 zone id"],
  ["ssh://git@[fe80::1%25eth0]/g/p.git", "IPv6 zone id"],
  ["git@host:", "no path"],
  ["https://us/er:pw@host/r", "a web address with an @ after text in its path"],
  ["https://u:12/ss@host/r", "a web address with an @ after text in its path"],
  ["https://u:p@ss@host/r", "a web address with two @ before its path"],
  ["http://u:pa/ss@host/r", "a web address with an @ after text in its path"],
  ["https://tok/@github.com/o/r", "a login that ends in a /"],
  ["https://tok//@github.com/o/r", "a login that ends in //"],
  ["https://tok.en/@github.com/o/r", "a login like a host that ends in a /"],
  ["https://u:12/@bücher.example/o/r", "a login that ends in a /"],
  ["https://tok/-/en@github.com/o/r", "a login that holds /-/"],
  ["https://u:12/-/en@ghe/o/r", "a login that holds /-/"],
  ["https://tok.en/a/-/x@ghe/o/r", "a login that holds /-/"],
  ["https://tok/-/@github.com/o/r", "a login that ends in /-/"],
  ["https://tok/a/b//c@10.0.0.5:3000/o/r", "a login that holds //"],
  ["https://tok/a/b?c@localhost/o/r", "a login that holds a / and a ?"],
  ["https://tok/a/b#c@[::1]:8443/o/r", "a login that holds a / and a #"],
  ["https://tok/@github.com/o/r?ref=pkg@1", "a login that ends in a /, and a later @"],
  ["https://tok?en@github.com/o/r", "a login that holds a ?"],
  ["https://tok#@ghe/o/r", "a login that ends in a #"],
  ["https://u:12?en@ghe/o/r", "a login that holds a ?"],
  ["https://u:12#en@github.com/o/r", "a login that holds a #"],
  ["https://tok.en?x@github.com/o/r", "a login like a host that holds a ?"],
  ["https://u@tok.en:12#x@github.com/o/r", "a login like a host that holds a #"],
  ["https://tok.en/?x@github.com/o/r", "a login like a host that holds a / and a ?"],
  ["https://tok.en/a?x@github.com/o/r", "a login like a host that holds a / and a ?"],
  ["https://tok.en/-/@github.com/o/r", "a login like a host that ends in /-/"],
  ["https://tok/@github.com", "a login that ends in a /, and no repository"],
  ["https:///tok@github.com/o/r", "a login that starts with a /"],
  ["https:///a/b//tok@ghe/o/r", "a login that starts with a /"],
  ["https://tok/@ghe/o/r", "a login that ends in a /, and a host of one name"],
  ["https://u:12/@ghe:8443/o/r", "a login that ends in a /, and a host of one name"],
  ["https://tok/a/@ghe/o/r", "a login that holds a /, and a host of one name"],
  ["https://tok/a/b/-/@ghe/o/r", "a login that holds /-/, and a host of one name"],
  ["https://tok/@ghe/o/r/-/tree/main", "a login that ends in a /, and a page of a repository"],
  ["https://tok/-/x?y@ghe/o/r", "a login that holds a / and a ?, and a host of one name"],
  ["https://tok/a/b#y@ghe/o/r", "a login that holds a / and a #, and a host of one name"],
  ["https://tok.en/a/b?x@github.com/o/r", "a login like an address that holds a ?"],
  [" git@host:o/r", "leading whitespace"],
  ["https://git\nhub.com/o/r", "newline"],
  ["https://github.com\\@evil.example/o/r", "backslash"],
  ["https://github.com /o/r", "space"],
  ["git@github.com:x@[evil.example]:o/r.git", "a second host"],
  ["[git@github.com:22]:x@[evil.example]:o/r.git", "a second host"],
  ["ssh://git@github.com/x@[evil.example]/o/r.git", "a second host"],
  ["ssh://git@github.com/x%40%5Bevil.example%5D/o/r.git", "a second host"],
  ["ssh://git@github.com/x@[evil.example]/../o/r.git", "a second host"],
  ["ssh://git@github.com/x@[evil.example]/%2e%2e/o/r.git", "a second host"],
  ["ssh://git@github.com/x%40[evil.example]/../o/r.git", "a second host"],
  ["ssh://%5Bevil.example%5D@github.com/o/r.git", "a second host"],
  ["ssh://evil.example%2F@github.com/o/r.git", "a second host"],
  ["git+ssh://git:x%2f@github.com/o/r.git", "an escape in the user"],
  ["https://", "no host"],
  ["https:/github.com/o/r.git", "one slash"],
  ["https:github.com/o/r.git", "no slash"],
  ["HTTP:/github.com/o/r.git", "one slash"],
  ["ssh://git@evil.example%2f.github.com/o/r.git", "an escape in the host"],
  ["ssh://git@github.com%40evil.example/o/r.git", "an escape in the host"],
  ["https://git%68ub.com/o/r.git", "an escape in the host"],
  ["git@ｇithub.com:o/r.git", "a full-width letter"],
  ["ssh://git@ｇithub.com/o/r.git", "a full-width letter"],
  ["https://ｇithub.com/o/r.git", "a full-width letter"],
  ["https://git\u00adhub.com/o/r.git", "a soft hyphen"],
  ["https://github。com/o/r.git", "an ideographic full stop"],
  ["ssh://github.com#@evil.example/o/r.git", "a # before the path"],
  ["ssh://github.com?@evil.example/o/r.git", "a ? before the path"],
  ["git://github.com#/o/r.git", "a # before the path"],
  ["s3://gitlab.com/acme/infra.git", "a scheme git hands to a program"],
  ["9x://github.com/o/r", "a scheme git hands to a program"],
  ["SSH://git@github.com/o/r.git", "a scheme git hands to a program"],
  ["9x::github.com/o/r", "a remote helper"],
  ["https://ü\u00adx.example/o/r.git", "a soft hyphen"],
  ["https://üｇ.example/o/r.git", "a full-width letter"],
]

describe("parseGitRemoteUrl", () => {
  it.each(PARSES)("parses %s", (raw, expected) => {
    const parsed = parseGitRemoteUrl(raw)
    expect(parsed).toBeDefined()
    const present = Object.entries(expected).filter(([, value]) => value !== undefined)
    expect(parsed).toMatchObject(Object.fromEntries(present))
    for (const [key, value] of Object.entries(expected)) {
      if (value === undefined) expect(parsed).not.toHaveProperty(key)
    }
  })

  it.each(REJECTS)("rejects %j (%s)", (raw) => {
    expect(parseGitRemoteUrl(raw)).toBeUndefined()
  })

  it("never returns the password of a URL's userinfo", () => {
    const parsed = parseGitRemoteUrl("https://user:hunter2@example.com/o/r.git")
    expect(JSON.stringify(parsed)).not.toContain("hunter2")
  })
})

describe("gitRemoteWebHost", () => {
  it.each([
    "https://us/er:pw@host/r",
    "https://u:p@ss@host/r",
    "https://tok/@github.com/o/r",
    "https://tok/-/en@github.com/o/r",
    "https://u:12?en@github.com/o/r",
    "https://tok#en@github.com/o/r",
    "https://tok/a\\@ghe/o/r",
  ])("reads no host out of %s", (address) => {
    expect(gitRemoteWebHost(address)).toBeUndefined()
  })

  it.each([
    ["https://github.com/o/r.git", "github.com"],
    ["https://gitlab.example.com:8443/g/p.git", "gitlab.example.com:8443"],
    ["https://github.com:443/o/r", "github.com"],
    ["https://x-access-token:secret@github.com/o/r.git", "github.com"],
    ["https://[::1]:8443/o/r.git", "[::1]:8443"],
    ["http://gitlab.local/g/sub/p.git", "gitlab.local"],
    ["http://127.0.0.1:8080/o\\r.git", "127.0.0.1:8080"],
    ["https://ghes.corp/o/r\u00a0.git", "ghes.corp"],
    ["ssh://git@host.example.com:2222/o/r.git", "host.example.com"],
    ["ssh://git@[::1]:2222/o/r.git", "[::1]"],
    ["git://git.example.com:9418/o/r.git", "git.example.com"],
    ["git@github.com:o/r.git", "github.com"],
    ["git@[::1]:o/r.git", "[::1]"],
    ["git@[gitlab.corp:2222]:grp/proj.git", "gitlab.corp"],
    ["[git@gitlab.corp:2222]:platform/infra.git", "gitlab.corp"],
    ["[git@::1]:o/r.git", "[::1]"],
    ["git@host:2222/o/r.git", "host"],
    ["git@bücher.example:o/r.git", "xn--bcher-kva.example"],
  ])("%s → %s", (raw, host) => {
    expect(gitRemoteWebHost(raw)).toBe(host)
  })

  it.each([
    "",
    "not-a-url",
    "/srv/git/o/r.git",
    "file:///srv/git/o/r.git",
    "-u@host:o/r",
    "git@-oProxyCommand=evil:o/r",
    "ssh://-oProxyCommand=evil/o/r",
    "a@b@host:o/r",
    "git@[fe80::1%eth0]:g/p.git",
    "ssh://git@[fe80::1%25eth0]/g/p.git",
    "https://[fe80::1%25eth0]/g/p.git",
    "git@ho%st:g/p.git",
    "git@exa#mple.com:g/p.git",
    "git@a?b:g/p.git",
    "https://github.com\\@evil.example/o/r.git",
    "https://github.com\\x@evil.example/o/r.git",
    "https:/github.com/o/r.git",
    "git@git\u00adhub.com:o/r.git",
    "git@github。com:o/r.git",
  ])("is undefined for %j", (raw) => {
    expect(gitRemoteWebHost(raw)).toBeUndefined()
  })
})

describe("UNENCODED_PASSWORD", () => {
  it.each(["@", "/", "\\", "?", "#"])("says how a login writes the %s it holds", (mark) => {
    expect(gitRemoteWebHost(`https://u:12${mark}pw@github.com/o/r`)).toBeUndefined()
    expect(UNENCODED_PASSWORD).toContain(`${encodeURIComponent(mark)} for ${mark}`)
  })

  it("says how an address with no login writes its later @", () => {
    expect(gitRemoteWebHost("https://ghe/@acme/tools/x")).toBeUndefined()
    expect(gitRemoteWebHost("https://ghe/%40acme/tools/x")).toBe("ghe")
    expect(UNENCODED_PASSWORD).toContain("no login, write its later @ as %40.")
  })
})

describe("gitRemoteOwnerRepo", () => {
  it.each([
    ["https://github.com/gruntwork-io/runbooks", "gruntwork-io", "runbooks"],
    ["https://github.com/gruntwork-io/runbooks.git", "gruntwork-io", "runbooks"],
    ["https://github.com/owner/repo/", "owner", "repo"],
    ["https://github.com/owner/repo.git/", "owner", "repo"],
    ["https://gitlab.com/group/subgroup/project.git", "group/subgroup", "project"],
    ["https://gitlab.com/group/subgroup/deeper/project", "group/subgroup/deeper", "project"],
    ["https://gitlab.example.com:8443/g/sub/p.git", "g/sub", "p"],
    ["ssh://git@host.example.com:2222/o/r.git", "o", "r"],
    ["git@github.com:owner/repo.git", "owner", "repo"],
    ["git@gitlab.com:group/sub/project", "group/sub", "project"],
    ["deploy@gitlab.example.com:group/project.git", "group", "project"],
    ["gitlab@gitlab.corp.net:group/proj.git", "group", "proj"],
    ["git@[::1]:o/r.git", "o", "r"],
    ["ssh://git@[::1]:2222/o/r.git", "o", "r"],
    ["git@[gitlab.corp:2222]:grp/sub/proj.git", "grp/sub", "proj"],
    ["[git@gitlab.corp:2222]:platform/infra.git", "platform", "infra"],
    ["git@host:2222/o/r.git", "2222/o", "r"],
  ])("%s → %s / %s", (raw, owner, repo) => {
    expect(gitRemoteOwnerRepo(raw)).toEqual({ owner, repo })
  })

  it.each([
    "https://github.com/owner",
    "git@github.com:repo.git",
    "not-a-url",
    "-u@host:o/r",
    "--upload-pack=x@h:a/b",
    "a@b@host:o/r",
  ])("is undefined for %s", (raw) => {
    expect(gitRemoteOwnerRepo(raw)).toBeUndefined()
  })
})
