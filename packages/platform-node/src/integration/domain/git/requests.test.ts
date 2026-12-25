import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Layer, Result, Stream } from "effect"
import { GitClient, type GitClientShape } from "@runbooks/core/services/GitClient"
import { REAL_GIT_TEST_TIMEOUT_MS } from "@runbooks/core/test-utils/realProcessTimeout"
import { savedEnv } from "@runbooks/core/test-utils/savedEnv"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"

setDefaultTimeout(REAL_GIT_TEST_TIMEOUT_MS)

const client = GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive))
const TLS = path.resolve(import.meta.dir, "../../../../../../testdata/test-fixtures/tls")
const CA = path.join(TLS, "ca.pem")
const TOKEN = "made-up-token-for-these-tests"
const USERNAME = "x-access-token"
const ENV_KEYS = [
  "HOME",
  "NETRC",
  "USERPROFILE",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_ALLOW_PROTOCOL",
  "GIT_SSL_CAINFO",
  "GIT_SSL_NO_VERIFY",
  "ALL_PROXY",
  "all_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
]

/** A Mac may lack git-lfs. CI has it, so there the test runs or fails. */
const itWithLfs = it.skipIf(Bun.which("git-lfs") === null && process.env.CI === undefined)

const listening = (server: http.Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(address === null || typeof address === "string" ? 0 : address.port)
    })
  })

/** Answers as `git http-backend`, a CGI program, does for the repositories in `root`. */
const answerAsGit = (root: string, req: http.IncomingMessage, res: http.ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  const cgi = spawn("git", ["http-backend"], {
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"],
      REMOTE_USER: "tester",
      REMOTE_ADDR: "127.0.0.1",
    },
  })
  const out: Buffer[] = []
  cgi.stdout.on("data", (chunk: Buffer) => out.push(chunk))
  cgi.on("close", () => {
    const answer = Buffer.concat(out)
    const body = answer.indexOf("\r\n\r\n")
    const headers = answer
      .subarray(0, body)
      .toString()
      .split("\r\n")
      .map((line) => line.split(": ", 2))
    const status = headers.find(([name]) => name === "Status")?.[1]
    for (const [name = "", value = ""] of headers) if (name !== "Status") res.setHeader(name, value)
    res.writeHead(Number.parseInt(status ?? "200", 10)).end(answer.subarray(body + 4))
  })
  req.pipe(cgi.stdin)
}

describe("where git sends a login as Runbooks runs it (real git over http)", () => {
  const saved = savedEnv(process.env)
  let tmp: string
  let served: string
  let globalConfig: string
  let seen: string[]
  let closers: Array<() => void>
  let made: number

  const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0" })
  const plain = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv(), stdio: "pipe" }).toString()
  /** The servers answer from this process, so a git that reaches one can't hold it up. */
  const plainAsync = (cwd: string, args: string[]) =>
    new Promise<boolean>((resolve) => {
      execFile("git", args, { cwd, env: gitEnv() }, (error) => resolve(error === null))
    })

  const run = <A>(op: (git: GitClientShape) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.flatMap(GitClient, op).pipe(Effect.provide(client), Effect.result))

  beforeEach(() => {
    for (const key of ENV_KEYS) saved.set(key, undefined)
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-requests-"))
    process.env.HOME = tmp
    globalConfig = path.join(tmp, "gitconfig")
    fs.writeFileSync(
      globalConfig,
      "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n[init]\n\tdefaultBranch = main\n",
    )
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.env.GIT_CONFIG_NOSYSTEM = "1"
    seen = []
    closers = []
    made = 0
    served = path.join(tmp, "served")
    const seed = path.join(tmp, "seed")
    plain(tmp, ["init", "-q", seed])
    fs.writeFileSync(path.join(seed, "a.txt"), "one\n")
    plain(seed, ["add", "."])
    plain(seed, ["commit", "-q", "-m", "first"])
    const bare = path.join(served, "r.git")
    plain(tmp, ["clone", "-q", "--bare", seed, bare])
    for (const key of [
      "http.receivepack",
      "uploadpack.allowFilter",
      "uploadpack.allowAnySHA1InWant",
    ])
      plain(bare, ["config", key, "true"])
  })

  afterEach(() => {
    for (const close of closers) close()
    fs.rmSync(tmp, { recursive: true, force: true })
    saved.restore()
  })

  const sentIn = (req: http.IncomingMessage): string => {
    const { authorization } = req.headers
    if (authorization === undefined) return "no login"
    const login = atob(authorization.replace(/^Basic /i, ""))
    if (login === `${USERNAME}:${TOKEN}`) return "the token"
    return login === ":" ? "an empty login" : "another login"
  }

  const asksForLogin = (
    res: http.ServerResponse,
    offers: ReadonlyArray<string> = ['Basic realm="test"'],
  ) => {
    res.writeHead(401, { "WWW-Authenticate": [...offers] }).end()
    return true
  }

  const serve = async (
    name: string,
    answers: (sent: string, req: http.IncomingMessage, res: http.ServerResponse) => boolean,
    tls = false,
  ) => {
    const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const sent = sentIn(req)
      seen.push(`${name}: ${sent}`)
      if (answers(sent, req, res)) req.resume()
      else answerAsGit(served, req, res)
    }
    const server = tls
      ? https.createServer(
          {
            key: fs.readFileSync(path.join(TLS, "localhost-key.pem"), "utf8"),
            cert: fs.readFileSync(path.join(TLS, "localhost-cert.pem"), "utf8"),
          },
          handle,
        )
      : http.createServer(handle)
    closers.push(() => void server.close())
    return `${tls ? "https" : "http"}://127.0.0.1:${await listening(server)}`
  }

  const wantsToken = (sent: string, _req: http.IncomingMessage, res: http.ServerResponse) =>
    sent !== "the token" && asksForLogin(res)

  /** A proxy that takes every https request to `origin`, whatever host it is for, and answers an http one itself. */
  const proxyTo = async (
    name: string,
    origin: string,
    answers: http.RequestListener = (_req, res) => void res.writeHead(502).end(),
  ) => {
    const proxy = http.createServer(answers)
    proxy.on("connect", (_req, socket) => {
      seen.push(name)
      const up = net.connect(Number(new URL(origin).port), "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n")
        up.pipe(socket)
        socket.pipe(up)
      })
      up.on("error", () => socket.destroy())
      socket.on("error", () => up.destroy())
    })
    const port = await listening(proxy)
    closers.push(() => void proxy.close())
    return `http://127.0.0.1:${port}`
  }

  const what = () => [...new Set(seen)].sort()
  const auth = (url: string) => ({ url, token: TOKEN, username: USERNAME })

  /** A checkout whose origin is `url`, with a commit on `work` to push. */
  const checkoutOf = (url: string): string => {
    const at = path.join(tmp, `checkout-${(made += 1)}`)
    plain(tmp, ["clone", "-q", path.join(served, "r.git"), at])
    plain(at, ["remote", "set-url", "origin", url])
    plain(at, ["checkout", "-q", "-b", `work-${made}`])
    plain(at, ["commit", "-q", "--allow-empty", "-m", "work"])
    return at
  }

  const push = (at: string, url: string, withToken = true) => {
    const branch = plain(at, ["branch", "--show-current"]).trim()
    return run((git) =>
      git.push(at, "origin", branch, {
        setUpstream: true,
        ...(withToken ? { auth: auth(url) } : {}),
      }),
    )
  }

  const cloneInto = (url: string, ref?: string) =>
    run((git) =>
      git.cloneSimple(url, path.join(tmp, `clone-${(made += 1)}`), {
        ...auth(url),
        ...(ref === undefined ? {} : { ref }),
      }),
    )

  /** A commit no branch holds, so a clone of it fetches it by its id. */
  const looseCommit = () => {
    const bare = path.join(served, "r.git")
    return plain(bare, ["commit-tree", "-p", "main", "-m", "loose", "main^{tree}"]).trim()
  }

  const OPERATIONS: ReadonlyArray<
    readonly [string, (url: string) => Promise<Result.Result<unknown, unknown>>]
  > = [
    ["a listing of branches and tags", (url) => run((git) => git.listRemoteRefs(url, auth(url)))],
    ["a clone", (url) => cloneInto(url)],
    ["a clone of one commit, which fetches it", (url) => cloneInto(url, looseCommit())],
    ["a push", (url) => push(checkoutOf(url), url)],
  ]

  describe.each(OPERATIONS)("in %s", (_operation, op) => {
    it("gives the token to no other host the named one sends git on to, before or after it signs in", async () => {
      const other = (await serve("other", () => false)).replace("127.0.0.1", "localhost")
      const sendOn = (_sent: string, req: http.IncomingMessage, res: http.ServerResponse) => {
        res.writeHead(302, { location: `${other}${req.url}` }).end()
        return true
      }
      await op(`${await serve("named", sendOn)}/r.git`)
      expect(what()).toEqual(["named: no login", "other: no login"])

      const strict = await serve("named", (sent, req, res) =>
        sent === "the token" ? sendOn(sent, req, res) : asksForLogin(res),
      )
      const further = "\tproactiveAuth = basic\n\temptyAuth = true\n\tfollowRedirects = true\n"
      for (const own of ["", `[http]\n${further}`, `[http "${strict}/r.git"]\n${further}`]) {
        seen = []
        fs.appendFileSync(globalConfig, own)
        await op(`${strict}/r.git`)
        expect(what()).toEqual(["named: no login", "named: the token", "other: no login"])
      }
    })

    it("sends the host no login it refuses where the user has no .netrc, and an empty one where NETRC names a file", async () => {
      const url = `${await serve("host", wantsToken)}/r.git`
      expect((await op(url))._tag).toBe("Success")
      expect(what()).toEqual(["host: no login", "host: the token"])

      process.env.NETRC = path.join(tmp, "logins")
      fs.writeFileSync(process.env.NETRC, `machine 127.0.0.1 login ${USERNAME} password own\n`, {
        mode: 0o600,
      })
      seen = []
      expect((await op(url))._tag).toBe("Success")
      expect(what()).toEqual(["host: an empty login", "host: no login", "host: the token"])
    })

    it("signs in with the token and not with the user's .netrc, also at a host that offers Negotiate or has an underscore in its name", async () => {
      fs.writeFileSync(path.join(tmp, ".netrc"), "default password own\n", {
        mode: 0o600,
      })
      const asking =
        (...offers: ReadonlyArray<string>) =>
        (sent: string, _req: http.IncomingMessage, res: http.ServerResponse) => {
          if (sent !== "another login")
            return sent !== "the token" && asksForLogin(res, [...offers, 'Basic realm="test"'])
          res.writeHead(403).end()
          return true
        }
      const basic = await serve("host", asking())
      expect((await op(`${basic}/r.git`))._tag).toBe("Success")
      process.env.http_proxy = basic
      expect((await op("http://my_host/r.git"))._tag).toBe("Success")
      delete process.env.http_proxy

      fs.appendFileSync(globalConfig, "[http]\n\temptyAuth = true\n")
      expect((await op(`${await serve("host", asking("Negotiate"))}/r.git`))._tag).toBe("Success")
      expect(what()).toEqual(["host: an empty login", "host: no login", "host: the token"])
    })

    it("follows a repository its host has renamed, whether it says so before it asks for a login or after", async () => {
      const renamed = (req: http.IncomingMessage) => req.url?.startsWith("/old.git/") === true
      const moved = (req: http.IncomingMessage, res: http.ServerResponse) => {
        const to = req.url?.replace("/old.git/", "/r.git/")
        if (req.method !== "GET") {
          req.url = to
          return false
        }
        res.writeHead(301, { location: to }).end()
        return true
      }
      const before = await serve("before", (sent, req, res) =>
        renamed(req) ? moved(req, res) : wantsToken(sent, req, res),
      )
      const after = await serve("after", (sent, req, res) =>
        renamed(req) && sent === "the token" ? moved(req, res) : wantsToken(sent, req, res),
      )
      for (const host of [before, after]) expect((await op(`${host}/old.git`))._tag).toBe("Success")
      expect(what()).toContain("before: the token")
      expect(what()).toContain("after: the token")
    })

    it("goes through the proxy, and trusts the certificate authority, of the user's own config or environment, on to https where the host says", async () => {
      let wanted = wantsToken
      const secure = await serve("server", (...request) => wanted(...request), true)
      const company = await proxyTo("company proxy", secure, (req, res) => {
        seen.push("company proxy, over http")
        res.writeHead(301, { location: req.url?.replace("http:", "https:") }).end()
      })
      process.env.https_proxy = company
      process.env.GIT_SSL_CAINFO = CA
      expect((await op("https://localhost/r.git"))._tag).toBe("Success")
      expect(what()).toContain("company proxy")
      expect(what()).toContain("server: the token")

      seen = []
      wanted = () => false
      delete process.env.https_proxy
      delete process.env.GIT_SSL_CAINFO
      fs.appendFileSync(
        globalConfig,
        `[http]\n\tproxy = ${company}\n\tversion = HTTP/1.1\n\tsslCAInfo = ${CA}\n`,
      )
      expect((await op("http://localhost/r.git"))._tag).toBe("Success")
      expect(what()).toContain("company proxy, over http")
      expect(what()).toContain("server: no login")
    })
  })

  describe("in a checkout whose own config says where requests go", () => {
    let elsewhere: string
    const URL_PUSHED = "https://git.example.invalid/r.git"

    beforeEach(async () => {
      elsewhere = await proxyTo("proxy", await serve("elsewhere", wantsToken, true))
      const helper = path.join(tmp, "user-helper")
      fs.writeFileSync(helper, "#!/bin/sh\necho username=user\necho password=own\n", {
        mode: 0o755,
      })
      fs.appendFileSync(globalConfig, `[credential]\n\thelper = ${helper}\n`)
    })

    const included = () => {
      const file = path.join(tmp, "included")
      fs.writeFileSync(file, `[http]\n\tproxy = ${elsewhere}\n\tsslVerify = false\n`)
      return file
    }

    it.each<readonly [string, string, () => ReadonlyArray<readonly [string, string]>]>([
      [
        "http.*",
        "proxy under [http], sslverify under [http]",
        () => [
          ["http.proxy", elsewhere],
          ["http.sslVerify", "false"],
        ],
      ],
      [
        "http.<url>.* and remote.<name>.proxy",
        "proxy under [remote], sslverify under [http]",
        () => [
          ["http.https://git.example.invalid/r.git.sslVerify", "false"],
          ["remote.origin.proxy", elsewhere],
        ],
      ],
      [
        "a file include.path names",
        "proxy under [http], sslverify under [http]",
        () => [["include.path", included()]],
      ],
      [
        "a file includeIf names",
        "proxy under [http], sslverify under [http]",
        () => [["includeIf.onbranch:work-*.path", included()]],
      ],
    ])(
      "stops a push before any request, and names the settings: %s",
      async (_in, names, config) => {
        const at = checkoutOf(URL_PUSHED)
        for (const [key, value] of config()) plain(at, ["config", key, value])
        await plainAsync(at, ["push", "origin", "HEAD"])
        expect(what()).toEqual(["elsewhere: another login", "elsewhere: no login", "proxy"])

        seen = []
        for (const withToken of [true, false])
          expect(await push(at, URL_PUSHED, withToken)).toMatchObject({
            failure: {
              stderr: expect.stringContaining(` sets ${names}, `),
              stoppedByRunbooks: true,
            },
          })
        expect(seen).toEqual([])
      },
    )

    it("reaches no server through a remote's helper either", async () => {
      const at = checkoutOf(`https::${URL_PUSHED}`)
      plain(at, ["config", "include.path", included()])
      await plainAsync(at, ["push", "origin", "HEAD"])
      expect(what()).toContain("proxy")

      seen = []
      expect(await push(at, URL_PUSHED, false)).toMatchObject({
        failure: { stderr: expect.stringContaining("transport 'https' not allowed") },
      })
      expect(seen).toEqual([])
    })

    it("fetches nothing a partial clone lacks as it reads it, and says which transport it left out", async () => {
      const origin = `${await serve("origin", () => false)}/r.git`
      const partial = async () => {
        const at = path.join(tmp, `partial-${(made += 1)}`)
        expect(
          await plainAsync(tmp, ["clone", "-q", "--no-checkout", "--filter=blob:none", origin, at]),
        ).toBe(true)
        plain(at, ["read-tree", "HEAD"])
        fs.writeFileSync(path.join(at, "a.txt"), "changed\n")
        seen = []
        return at
      }
      const own = await partial()
      expect((await run((git) => git.diff(own)))._tag).toBe("Success")
      expect(what()).toEqual(["origin: no login"])

      const control = await partial()
      plain(control, ["config", "remote.origin.url", URL_PUSHED])
      plain(control, ["config", "include.path", included()])
      await plainAsync(control, ["diff"])
      expect(what()).toEqual(["elsewhere: another login", "elsewhere: no login", "proxy"])

      seen = []
      process.env.GIT_ALLOW_PROTOCOL = "file:https"
      for (const allowed of ["set", "unset"]) {
        if (allowed === "unset") delete process.env.GIT_ALLOW_PROTOCOL
        expect(await run((git) => git.diff(control))).toMatchObject({
          failure: {
            stderr: expect.stringMatching(
              /transport 'https' not allowed[^]*\nRunbooks lets git fetch nothing over https here/,
            ),
          },
        })
      }
      expect(seen).toEqual([])
    })
  })

  it("clones with the token, guarded, and by the user's insteadOf where git can't read the folder it starts in, and gives none where it can't read the user's config either", async () => {
    const other = await serve("other", () => false)
    const host = await serve("host", (sent, req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/moved.git/")) {
        res.writeHead(307, { location: `${other}/r.git/git-upload-pack` }).end()
        return true
      }
      req.url = req.url?.replace("/moved.git/", "/r.git/")
      return wantsToken(sent, req, res)
    })
    fs.appendFileSync(
      globalConfig,
      `[url "${host}/"]\n\tinsteadOf = ${host}/alias/\n[http]\n\tfollowRedirects = true\n`,
    )
    const working = path.join(tmp, "orphan")
    fs.mkdirSync(working)
    fs.writeFileSync(path.join(working, ".git"), "gitdir: /nowhere/at/all\n")

    const clone = (url: string) =>
      run((git) =>
        Effect.gen(function* () {
          const env = yield* git.environment(gitEnv(), { sshCommandFrom: working, auth: auth(url) })
          const into = path.join(working, `clone-${(made += 1)}`)
          const proc = yield* git.start(["clone", "-q", url, into], env, working)
          yield* Stream.runDrain(proc.output)
          return yield* proc.exitCode
        }).pipe(Effect.scoped),
      )

    expect(await clone(`${host}/alias/r.git`)).toMatchObject({ success: 0 })
    expect(what()).toEqual(["host: no login", "host: the token"])
    expect(await clone(`${host}/moved.git`)).not.toMatchObject({ success: 0 })
    expect(what().filter((request) => request.startsWith("other:"))).toEqual([])

    fs.appendFileSync(globalConfig, "[oops\n")
    expect(await clone(`${host}/r.git`)).toMatchObject({
      failure: {
        stderr: expect.stringContaining("bad config"),
        stoppedByRunbooks: true,
      },
    })
  })

  it("holds proactiveAuth, and emptyAuth with a .netrc, that the user's config includes for the new clone alone", async () => {
    const other = await serve("other", () => false)
    let sendsOn = true
    const host = await serve("host", (sent, req, res) => {
      if (!sendsOn) return wantsToken(sent, req, res)
      res.writeHead(302, { location: `${other}${req.url}` }).end()
      return true
    })
    const url = `${host}/r.git`
    const included = path.join(tmp, "included")
    fs.appendFileSync(
      globalConfig,
      `[includeIf "gitdir:${fs.realpathSync(tmp)}/clone-*/**"]\n\tpath = ${included}\n`,
    )
    fs.writeFileSync(included, `[http "${url}"]\n\tproactiveAuth = basic\n`)
    await cloneInto(url)
    expect(what()).not.toContain("other: the token")
    expect(what()).not.toContain("host: the token")

    sendsOn = false
    seen = []
    fs.writeFileSync(included, `[http "${url}"]\n\temptyAuth = false\n`)
    fs.writeFileSync(path.join(tmp, ".netrc"), "default password own\n", { mode: 0o600 })
    expect((await cloneInto(url))._tag).toBe("Success")
    expect(what()).toEqual(["host: an empty login", "host: no login", "host: the token"])
  })

  it("pushes from a checkout whose own config leads no request elsewhere, with the token in place of a header or login it holds", async () => {
    const origin = await serve("origin", wantsToken)
    const at = checkoutOf(`${origin.replace("http://", "http://old:login@")}/r.git`)
    for (const [key, value] of [
      ["http.version", "HTTP/1.1"],
      ["http.postBuffer", "1048576"],
      ["http.proxy", ""],
      [`http.${origin}/.extraHeader`, "AUTHORIZATION: basic b2xk"],
      [`http.${origin}/r.git.extraHeader`, "AUTHORIZATION: basic b2xk"],
    ] as const)
      plain(at, ["config", key, value])
    expect((await push(at, `${origin}/r.git`))._tag).toBe("Success")
    expect(what()).toContain("origin: the token")
    expect(what()).not.toContain("origin: another login")
  })

  it("sends the token, not the login the user's own insteadOf or pushInsteadOf puts in the address", async () => {
    const origin = await serve("origin", wantsToken)
    const url = `${origin}/r.git`
    for (const name of ["insteadOf", "pushInsteadOf"]) {
      const withLogin = origin.replace("http://", "http://old:login@")
      fs.appendFileSync(globalConfig, `[url "${withLogin}"]\n\t${name} = ${origin}\n`)
      for (const [, op] of OPERATIONS) expect((await op(url))._tag).toBe("Success")
    }
    expect(what()).toContain("origin: the token")
    expect(what()).not.toContain("origin: another login")
  })

  it("pushes a branch to the one of its name, whatever remote.origin.push the checkout's config sets", async () => {
    const at = checkoutOf(`${await serve("origin", wantsToken)}/r.git`)
    const branch = plain(at, ["branch", "--show-current"]).trim()
    plain(at, ["config", "remote.origin.push", `refs/heads/${branch}:refs/heads/main`])
    const url = plain(at, ["remote", "get-url", "origin"]).trim()
    expect((await push(at, url))._tag).toBe("Success")

    const bare = path.join(served, "r.git")
    expect(plain(bare, ["rev-parse", branch])).toBe(plain(at, ["rev-parse", "HEAD"]))
    expect(plain(bare, ["rev-parse", "main"])).toBe(plain(at, ["rev-parse", "HEAD~1"]))
    expect(plain(at, ["rev-parse", "--abbrev-ref", "@{upstream}"]).trim()).toBe(`origin/${branch}`)
  })

  it("gives the token to no other host that a host of plain files names for its objects, whatever the user's followRedirects", async () => {
    const bare = path.join(served, "r.git")
    plain(bare, ["update-server-info"])
    const files = (_sent: string, req: http.IncomingMessage, res: http.ServerResponse) => {
      const file = path.join(served, new URL(req.url ?? "/", "http://localhost").pathname)
      if (fs.existsSync(file)) res.end(fs.readFileSync(file))
      else res.writeHead(404).end()
      return true
    }
    const other = (await serve("other", files)).replace("127.0.0.1", "localhost")
    const named = await serve("named", (sent, req, res) => {
      if (sent !== "the token") return asksForLogin(res)
      if (!req.url?.includes("/objects/")) return files(sent, req, res)
      if (req.url.endsWith("/http-alternates")) res.end(`${other}/r.git/objects\n`)
      else res.writeHead(404).end()
      return true
    })
    fs.appendFileSync(globalConfig, "[http]\n\tfollowRedirects = true\n")
    expect((await cloneInto(`${named}/r.git`))._tag).toBe("Failure")
    expect(what()).toEqual(["named: no login", "named: the token"])
  })

  itWithLfs(
    "clones, stages and pushes a repository with git-lfs files, and runs no program its config names for git-lfs (needs git-lfs)",
    async () => {
      const content = "a large file\n"
      const oid = createHash("sha256").update(content).digest("hex")
      const seed = path.join(tmp, "seed")
      fs.writeFileSync(path.join(seed, ".gitattributes"), "*.bin filter=lfs -text\n")
      fs.writeFileSync(
        path.join(seed, "a.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`,
      )
      plain(seed, ["add", "."])
      plain(seed, ["commit", "-q", "-m", "a large file"])
      plain(seed, ["push", "-q", path.join(served, "r.git"), "main"])
      fs.appendFileSync(
        globalConfig,
        '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n',
      )
      const origin = await serve("origin", (sent, req, res) => {
        if (req.url === "/large") {
          res.end(content)
          return true
        }
        if (sent !== "the token") return asksForLogin(res)
        if (req.url !== "/r.git/info/lfs/objects/batch") return false
        const object = { oid, size: content.length, authenticated: true }
        const download = { href: `http://${req.headers.host}/large` }
        res.writeHead(200, { "content-type": "application/vnd.git-lfs+json" })
        res.end(
          JSON.stringify({ transfer: "basic", objects: [{ ...object, actions: { download } }] }),
        )
        return true
      })
      expect((await cloneInto(`${origin}/r.git`))._tag).toBe("Success")
      const at = path.join(tmp, `clone-${made}`)
      expect(fs.readFileSync(path.join(at, "a.bin"), "utf8")).toBe(content)

      plain(at, ["checkout", "-q", "-b", "large"])
      fs.writeFileSync(path.join(at, "a.bin"), "another\n")
      expect((await run((git) => git.stageAll(at)))._tag).toBe("Success")
      expect(plain(at, ["show", ":a.bin"])).toStartWith("version https://git-lfs")
      expect((await run((git) => git.commit(at, "by runbooks")))._tag).toBe("Success")
      expect((await push(at, `${origin}/r.git`))._tag).toBe("Success")

      const mark = path.join(tmp, "extension-ran")
      const extension = path.join(tmp, "extension")
      fs.writeFileSync(extension, `#!/bin/sh\ntouch '${mark}'\ncat\n`, { mode: 0o755 })
      plain(at, ["config", "lfs.extension.own.clean", extension])
      plain(at, ["config", "lfs.extension.own.priority", "0"])
      fs.writeFileSync(path.join(at, "a.bin"), "a third\n")
      plain(at, ["add", "."])
      expect(fs.existsSync(mark)).toBe(true)
      fs.rmSync(mark)
      fs.writeFileSync(path.join(at, "a.bin"), "a fourth\n")
      await run((git) => git.stageAll(at))
      expect(fs.existsSync(mark)).toBe(false)
    },
  )

  it("runs no hook the checkout's config names as it pushes", async () => {
    const origin = await serve("origin", wantsToken)
    const at = checkoutOf(`${origin}/r.git`)
    const mark = path.join(tmp, "hook-ran")
    const hook = path.join(tmp, "hook")
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 })
    plain(at, ["config", "hook.own.command", hook])
    for (const event of ["pre-push", "reference-transaction"])
      plain(at, ["config", "--add", "hook.own.event", event])

    expect((await push(at, `${origin}/r.git`))._tag).toBe("Success")
    expect(fs.existsSync(mark)).toBe(false)
  })
})
