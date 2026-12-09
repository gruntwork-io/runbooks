/**
 * GitAuth in the window, end to end: its detect, misconfigured and values
 * test runbooks (blocks/git-auth/testdata) opened in place, signed in as a person signs
 * in, in the app's dev mode (RUNBOOKS_FAKE_CREDENTIALS=1,
 * packages/app-main/src/engine.ts). There the git provider takes a token at
 * face value: nothing contacts GitHub or GitLab, and neither gh nor glab
 * runs.
 *
 * Tokens in the environment sign in the blocks that pin their provider; a
 * block source is waited for; each run gets its own block's token through
 * `envFrom`, and none of the tokens is in a message, the page, main's
 * output or the user data folder, as below. A token typed into the Personal Access Token tab signs in a
 * block that pins nothing, the provider chosen after it, and is in no
 * message the window's page gets from main, recorded where its preload
 * gets it (`recordReceivedByPage`), in the page, in what main writes to its
 * output, or in a file the app leaves in its user data folder. A form's
 * host fills a block's title and the host it pins, as of the form's
 * latest Submit.
 *
 * Other instance… runs outside dev mode, with the git provider the app
 * ships, at GitHub's stand-in (forge-stand-in.ts): a host typed there is
 * refused at its field when it isn't one, and signed in to with the token
 * typed, the one request the stand-in gets, to the end, with none of the
 * decoy tokens in the environment, and the run that names the block gets
 * that token and host.
 *
 * glab's login runs outside dev mode too, on this suite's glab runbook
 * (e2e/runbooks/glab), with stand-ins first on PATH: glab, logged into a
 * self-hosted GitLab, GitLab's stand-in, and gh, logged in nowhere. glab
 * is asked for its token at gitlab.com, then at the host its
 * configuration lists, which takes it; the block says it found a login in
 * the cli source, and signing in another way lists that host after
 * gitlab.com. Where the app doesn't trust the stand-in's certificate, the
 * block says why and what to do, and nothing reaches the host; once the
 * test CA is the custom CA, chosen from the Header's Menu, Check again
 * signs in.
 *
 * GitLabAuth, which pins no host, asks for it above its tabs, as today's
 * did (e2e/runbooks/glab-host): the hosts glab's configuration lists, each
 * with where it was found, and Reload, which reads the configuration again.
 * Other instance… focuses the GitLab Instance URL field, an http://
 * instance typed there is refused at it with nothing sent, and the host
 * picked is signed in to with no step after Authenticate. The picker
 * starts on the host glab uses by default: a user whose only login is a
 * self-hosted instance starts on it, and the token typed goes there, and
 * a token typed while another host showed goes when the host changes.
 *
 * Signed out, picking a host GitLabAuth lists looks for glab's login at
 * that host alone: nothing found leaves the form on the host picked, and a
 * login found there is offered to confirm, and signed in with once the
 * user takes it. The token goes to that host alone.
 *
 * Signed in, GitLabAuth has Switch host beside Sign out: the form again,
 * starting on the host it has, with no Reload and no Sign out. A token the
 * host refuses, and Cancel, leave the login as it was, and a token it takes
 * replaces it.
 *
 * Runs against the build in app-out/: `just build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { runInMain } from "./main-process.ts"
import { expect, expectCleanRunbook, recordReceivedByPage, test, trust } from "./fixtures.ts"
import { forgeStandIn } from "./forge-stand-in.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "git-auth", "testdata", name))

/**
 * The tokens the detect testdata's scripts check for, and the one its
 * mint_token makes. The runbook spells each in two pieces, so none is in
 * its text, and the window holds one only if a block leaked it.
 */
const GITHUB_TOKEN = "fake-github-token-0001"
const GITLAB_TOKEN = "fake-gitlab-token-0001"
const MINTED_TOKEN = "fake-minted-token-0001"
const DETECTED = [GITHUB_TOKEN, GITLAB_TOKEN, MINTED_TOKEN]

/** A token typed in, which nothing else holds. */
const TYPED = "fake-typed-token-7c2d"

/**
 * Tokens in the environment of the Other instance launch, which belong to
 * github.com or to no host: none may reach the host typed.
 */
const DECOYS = {
  GITHUB_TOKEN: "fake-decoy-github-token-01",
  GH_TOKEN: "fake-decoy-gh-token-0001",
  GH_ENTERPRISE_TOKEN: "fake-decoy-enterprise-token-01",
}

/** The fake credential providers, and git's at face value, for this launch only. */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/**
 * How long a step that waits on main's read of the OS trust store has:
 * main reads it again on a refused certificate and on Check again, and
 * gives the read's child 10 s for its output, 10 s more for its exit and
 * 5 s to stop (COLD_READ_TIMEOUT_MS in packages/core/src/domain/tls/system-ca.ts,
 * STOP_GRACE_MS in packages/platform-node/src/layers/ChildProcessSpawner.ts),
 * and the step an expect's own 5 s for the rest.
 */
const AFTER_STORE_READ = 10_000 + 10_000 + 5_000 + 5_000

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** The card of who the block with id `id` signed in as: each term, then its value. */
const cardOf = (page: Page, id: string) =>
  blockOf(page, id).getByLabel("Signed in as").locator("dt, dd")

/** This suite's runbook whose block looks only for glab's login (e2e/runbooks/glab). */
const GLAB_RUNBOOK = path.join(import.meta.dirname, "runbooks", "glab")

/** This suite's runbook whose GitLabAuth asks for its host above its tabs (e2e/runbooks/glab-host). */
const GLAB_HOST_RUNBOOK = path.join(import.meta.dirname, "runbooks", "glab-host")

/** The token glab holds for the self-hosted GitLab, which nothing else holds. */
const GLAB_TOKEN = "fake-glab-token-0001"

/** GitLab's API, on 127.0.0.1 with the test CA's certificate: any token is tanuki's. */
const gitlabStandIn = () =>
  forgeStandIn(({ method, url }) =>
    method === "GET" && url === "/api/v4/user"
      ? [200, { id: 1, username: "tanuki", name: "Tanuki E2E" }]
      : [404, { message: "404 Not Found" }],
  )

/**
 * Stand-ins for the CLIs, in `folder`: glab, logged into `host` alone,
 * whose `glab config get token --host <host>` prints GLAB_TOKEN (with
 * `loggedIn` false, logged in nowhere, until `logIn`), and whose
 * configuration lists gitlab.com, then `host`, until `list` writes the
 * hosts it lists; and gh, logged in nowhere. glab notes each command it is
 * given, which `asked` reads. `env` puts them first on PATH, which a
 * launch from a terminal keeps.
 */
function cliStandIns(folder: string, host: string, { loggedIn = true } = {}) {
  const bin = path.join(folder, "bin")
  const glabConfig = path.join(folder, "glab-cli")
  const ghConfig = path.join(folder, "gh")
  for (const each of [bin, glabConfig, ghConfig]) fs.mkdirSync(each, { recursive: true })
  const glab = (signedIn: boolean) =>
    fs.writeFileSync(
      path.join(bin, "glab"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$(dirname "$0")/../glab-asked"\n${signedIn ? `if [ "$*" = "config get token --host ${host}" ]; then echo ${GLAB_TOKEN}; fi\n` : ""}`,
      { mode: 0o755 },
    )
  glab(loggedIn)
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho 'no oauth token found' >&2\nexit 1\n", {
    mode: 0o755,
  })
  const list = (hosts: ReadonlyArray<string>) =>
    fs.writeFileSync(
      path.join(glabConfig, "config.yml"),
      `hosts:\n${hosts.map((each) => `  ${each}:\n    user: ${each === "gitlab.com" ? "someone" : "tanuki"}\n`).join("")}`,
    )
  list(["gitlab.com", host])
  return {
    list,
    /** glab logs into `host`: its token is printed from the next time it is asked. */
    logIn: () => glab(true),
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      GLAB_CONFIG_DIR: glabConfig,
      GH_CONFIG_DIR: ghConfig,
      // A launch from a terminal: the login shell's PATH isn't read over this one.
      TERM_PROGRAM: "runbooks-e2e",
    },
    asked: () =>
      fs.readFileSync(path.join(folder, "glab-asked"), "utf8").split("\n").filter(Boolean),
  }
}

/**
 * Picks `host` in the signed-out form's GitLab host picker, once the form
 * shows, after the block's first look, and waits for the lookup there to
 * end: glab asked for its token at `host` once more, and the block no
 * longer looking. glab is asked after the block shows that it looks, so
 * the form found after is the one drawn when it ended.
 */
async function pickHost(
  gitlab: Locator,
  cli: ReturnType<typeof cliStandIns>,
  host: string,
): Promise<void> {
  const picker = gitlab.getByLabel("GitLab host:")
  await expect(picker).toBeVisible()
  const query = `config get token --host ${host}`
  const askedAt = () => cli.asked().filter((each) => each === query).length
  const before = askedAt()
  await picker.selectOption({ label: host })
  await expect.poll(askedAt).toBe(before + 1)
  await expect(gitlab.getByText("Looking for a login.")).toHaveCount(0)
}

test.describe("GitAuth in the window", () => {
  test("detect: tokens in the environment sign in the blocks that pin their provider, a block source is waited for, and each run gets its own block's token, which is in no message, page, output or file", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const launched = await launch({
      args: [testdata("detect")],
      env: {
        ...DEV_MODE,
        GITHUB_TOKEN,
        CORP_GITLAB_TOKEN: GITLAB_TOKEN,
        CORP_GITLAB_HOST: "gitlab.corp.example",
      },
    })
    const { app, page, output } = launched
    await expectCleanRunbook(page)
    const read = await recordReceivedByPage(launched, testInfo.outputPath())
    await trust(page)

    // GitHubAuth pins its provider, so what it finds needs no confirmation.
    const github = blockOf(page, "github")
    await expect(github.locator(".block-title")).toHaveText("Sign in to GitHub")
    await expect(github.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "github")).toHaveText([
      "signed in as",
      "the token in GITHUB_TOKEN",
      "provider",
      "GitHub (github)",
      "host",
      "github.com",
    ])
    // corp reads only the CORP_ variables, for the instance it pins.
    await expect(blockOf(page, "corp").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "corp")).toHaveText([
      "signed in as",
      "the token in CORP_GITLAB_TOKEN",
      "provider",
      "GitLab (gitlab)",
      "host",
      "gitlab.corp.example (https://gitlab.corp.example)",
    ])

    // minted waits for mint_token, and takes the token in its outputs once it has run.
    const minted = blockOf(page, "minted")
    await expect(minted.getByText("Signed in.")).toHaveCount(0)
    await blockOf(page, "mint_token").getByRole("button", { name: "Run" }).click()
    await expect(minted.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "minted")).toContainText(["the token in mint_token's outputs"])

    // Each script exits 7 unless it gets its own block's token and host, and only that.
    for (const id of ["deploy", "release", "unnamed", "host"]) {
      const block = blockOf(page, id)
      await block.getByRole("button", { name: "Run" }).click()
      await expect(block).toHaveAttribute("data-status", "Done")
      await expect(block).toHaveAttribute("data-outcome", "success")
    }

    // No message the window's page got holds a token; they hold the sign-ins.
    const { received, unwrapped } = await read()
    expect(unwrapped).toEqual([])
    const messages = received.flatMap(({ args }) =>
      args.filter((arg): arg is string => typeof arg === "string"),
    )
    expect(messages.some((message) => message.includes("the token in GITHUB_TOKEN"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, DETECTED).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), DETECTED)).toEqual([])

    // Nor is one in what main wrote to its output, or in a file the app left.
    await app.close()
    expect(secretsIn(output(), DETECTED)).toEqual([])
    expect(filesHolding(userDataDir, DETECTED)).toEqual([])
  })

  test("sign-in: a token typed in signs in a block that pins nothing, the provider chosen after it; Sign in with GitHub says why it can't start; the token is in no message, page, output or file", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const launched = await launch({ args: [testdata("misconfigured")], env: DEV_MODE })
    const { app, page, output } = launched
    const read = await recordReceivedByPage(launched, testInfo.outputPath())
    await trust(page)

    // A block without a title shows the configuration error in its place.
    await expect(
      blockOf(page, "untitled").getByLabel("Configuration errors", { exact: true }),
    ).toContainText("<GitAuth> needs the `title` prop.")
    // A GitLab instance over plain http:// gets the token unencrypted, so it needs allowPlainHttp.
    await expect(
      blockOf(page, "plain_http").getByLabel("Configuration errors", { exact: true }),
    ).toContainText(
      "it names http://gitlab.corp.example, a GitLab instance over plain http://, which gets the token unencrypted: use https://, or set allowPlainHttp={true}",
    )
    // The block that sets it is drawn, with no error.
    const allowed = blockOf(page, "plain_http_allowed")
    await expect(allowed.locator(".block-title")).toHaveText("Sign in to the lab's GitLab")
    await expect(allowed.locator(".block-title")).toBeVisible()
    await expect(allowed.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)

    const off = blockOf(page, "off")
    await expect(off.getByRole("tab")).toHaveText(["Sign in with GitHub", "Personal Access Token"])
    await expect(off.getByRole("tab", { selected: true })).toHaveText("Sign in with GitHub")
    await expect(off.getByRole("tabpanel")).toContainText(
      "Sign in with GitHub can't be used: tokens are taken at face value here, with no browser. Use a personal access token.",
    )

    await off.getByRole("tab", { name: "Personal Access Token" }).click()
    const field = off.getByRole("textbox", { name: /^Personal Access Token/ })
    await expect(field).toHaveAttribute("type", "password")
    await field.fill(TYPED)
    await off.getByRole("button", { name: "Authenticate" }).click()

    // Then the provider, then the host: gitlab.com, GitLab's only host here,
    // and Other instance…, which the list offers below it.
    const providers = off.getByRole("group", { name: "Choose the Provider" })
    // The view names a target by its name and its id when they differ.
    await expect(providers.getByRole("button")).toHaveText(["GitHub (github)", "GitLab (gitlab)"])
    await providers.getByRole("button", { name: "GitLab (gitlab)" }).click()
    const hosts = off.getByRole("group", { name: "Choose the Host" })
    await expect(hosts.getByRole("button")).toHaveText([
      "gitlab.com (https://gitlab.com)",
      "Other instance…",
    ])
    await hosts.getByRole("button", { name: "gitlab.com (https://gitlab.com)" }).click()
    await expect(off.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "off")).toHaveText([
      "signed in as",
      "the token typed in",
      "provider",
      "GitLab (gitlab)",
      "host",
      "gitlab.com (https://gitlab.com)",
    ])

    // No message the window's page got holds the token; they hold the sign-in.
    const { received, unwrapped } = await read()
    expect(unwrapped).toEqual([])
    expect(
      received.filter(
        ({ ports, args }) => ports > 0 || args.some((arg) => typeof arg !== "string"),
      ),
    ).toEqual([])
    const messages = received.flatMap(({ args }) =>
      args.filter((arg): arg is string => typeof arg === "string"),
    )
    expect(messages.some((message) => message.includes("the token typed in"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, [TYPED]).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), [TYPED])).toEqual([])

    // Signing out offers the tabs again, on the one last chosen, its field empty.
    await off.getByRole("button", { name: "Sign out" }).click()
    await expect(off.getByRole("tab", { selected: true })).toHaveText("Personal Access Token")
    await expect(field).toHaveValue("")

    // Nor is it in what main wrote to its output, or in a file the app left.
    await app.close()
    expect(secretsIn(output(), [TYPED])).toEqual([])
    expect(filesHolding(userDataDir, [TYPED])).toEqual([])
  })

  test("values: the form's host fills the title and the host the block pins, each as of the form's latest Submit", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("values")],
      env: {
        ...DEV_MODE,
        GH_ENTERPRISE_TOKEN: "fake-ghes-token-0001",
        GH_HOST: "github.example.com",
      },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const github = blockOf(page, "github")
    const form = blockOf(page, "where")
    await expect(github.locator(".block-title")).toHaveText("Sign in to github.example.com")
    await expect(github.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "github")).toContainText(["github.example.com"])

    // Typed but not submitted, the form's values are not yet the block's.
    await form.getByRole("textbox", { name: "Host" }).fill("other.example.com")
    await expect(github.locator(".block-title")).toHaveText("Sign in to github.example.com")
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(github.locator(".block-title")).toHaveText("Sign in to other.example.com")

    // The token is bound to github.example.com, so the block starts over, signed out, on a token.
    await expect(github.getByRole("tab", { selected: true })).toHaveText("Personal Access Token")
    await expect(github.getByText("Signed in.")).toHaveCount(0)
  })

  test("other instance: a host typed under Other instance… is refused at its field when it isn't one, and signed in to with the token typed, the one request it gets, and the run that names the block gets that host", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    // Not dev mode: the token is checked at GitHub's stand-in, the host typed.
    const forge = await forgeStandIn(({ method, url }) =>
      method === "GET" && url === "/api/v3/user"
        ? [200, { login: "octo-e2e", name: "Octo E2E" }]
        : [404, { message: "Not Found" }],
    )
    try {
      // gh and glab, where installed, read empty configuration folders: no login of the machine's is listed.
      const cliConfig = testInfo.outputPath("cli-config")
      fs.mkdirSync(cliConfig, { recursive: true })
      const launched = await launch({
        args: [testdata("other-instance")],
        env: {
          FORGE: forge.host,
          NODE_EXTRA_CA_CERTS: forge.ca,
          GH_CONFIG_DIR: cliConfig,
          GLAB_CONFIG_DIR: cliConfig,
          ...DECOYS,
        },
      })
      const { app, page, output } = launched
      await expectCleanRunbook(page)
      await trust(page)

      const git = blockOf(page, "git")
      await git.getByRole("tab", { name: "Personal Access Token" }).click()
      const token = git.getByRole("textbox", { name: /^Personal Access Token/ })

      // The host picker above the tabs: the hosts it knows, github.com, then Other instance…,
      // which opens a field to type one in.
      const picker = git.getByLabel("GitHub host:")
      await expect(picker.locator("option")).toHaveText(["github.com", "Other instance…"])
      // A token typed while another host shows goes when the host shown changes: it is typed after.
      await token.fill(TYPED)
      await picker.selectOption({ label: "Other instance…" })
      await expect(token).toHaveValue("")
      const field = git.getByRole("textbox", { name: "GitHub host" })
      await expect(field).toBeFocused()
      await expect(field).toHaveAttribute("placeholder", "github.example.com")

      // What isn't a host is refused at the field, quoting none of it, and nothing is sent. The
      // token is typed after the host: one typed before it goes when the host's text changes.
      await field.fill("not a host")
      await token.fill(TYPED)
      await git.getByRole("button", { name: "Authenticate" }).click()
      const refusal =
        "That is not a GitHub host, such as github.com, acme.ghe.com or github.example.com."
      await expect(git.getByRole("alert")).toHaveText(refusal)
      await expect(field).toHaveAttribute("aria-invalid", "true")
      await expect(field).toHaveAccessibleDescription(refusal)
      expect(forge.received).toEqual([])

      // The stand-in's host, written as a URL, is taken bare, as a host pin is, with no step after.
      // The token is typed again: the page keeps none it sent.
      await expect(token).toHaveValue("")
      await field.fill(`${forge.web}/acme`)
      await token.fill(TYPED)
      await git.getByRole("button", { name: "Authenticate" }).click()
      await expect(git.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "git")).toHaveText([
        "signed in as",
        "octo-e2e",
        "provider",
        "GitHub (github)",
        "host",
        forge.host,
      ])
      // The one request the host got: the check of the token typed for it.
      const checked = [
        { method: "GET", url: "/api/v3/user", authorization: `Bearer ${TYPED}`, body: "" },
      ]
      expect(forge.received).toEqual(checked)

      // deploy exits 7 unless it gets the token typed, not an environment's, and the host typed.
      const deploy = blockOf(page, "deploy")
      await deploy.getByRole("button", { name: "Run" }).click()
      await expect(deploy).toHaveAttribute("data-status", "Done")
      await expect(deploy).toHaveAttribute("data-outcome", "success")
      expect(forge.received).toEqual(checked)

      // The token is in no page, main's output or file the app left.
      expect(secretsIn(await page.content(), [TYPED])).toEqual([])
      await app.close()
      expect(secretsIn(output(), [TYPED])).toEqual([])
      expect(filesHolding(userDataDir, [TYPED])).toEqual([])
      // Nor did the host get another request, or any token of the environment's, by the end.
      expect(forge.received).toEqual(checked)
      expect(secretsIn(JSON.stringify(forge.received), Object.values(DECOYS))).toEqual([])
    } finally {
      await forge.close()
    }
  })

  test("expiry: a sign-in whose token GitHub says expires says the login has expired or is about to, five minutes before, and the block that names it waits for it again", async ({
    launch,
  }, testInfo) => {
    // The token expires 5 minutes and 15 seconds after its first check, as
    // every check says: the block holds it for 15 seconds.
    let expiry: string | undefined
    const forge = await forgeStandIn(({ method, url }) =>
      method === "GET" && url === "/api/v3/user"
        ? [
            200,
            { login: "octo-e2e", name: "Octo E2E" },
            { "github-authentication-token-expiration": (expiry ??= githubExpiry(5 * 60 + 15)) },
          ]
        : [404, { message: "Not Found" }],
    )
    try {
      const cliConfig = testInfo.outputPath("cli-config")
      fs.mkdirSync(cliConfig, { recursive: true })
      const { page } = await launch({
        args: [testdata("other-instance")],
        env: {
          FORGE: forge.host,
          NODE_EXTRA_CA_CERTS: forge.ca,
          GH_CONFIG_DIR: cliConfig,
          GLAB_CONFIG_DIR: cliConfig,
        },
      })
      await expectCleanRunbook(page)
      await trust(page)

      const git = blockOf(page, "git")
      await git.getByRole("tab", { name: "Personal Access Token" }).click()
      await git.getByLabel("GitHub host:").selectOption({ label: "Other instance…" })
      await git.getByRole("textbox", { name: "GitHub host" }).fill(forge.host)
      await git.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await git.getByRole("button", { name: "Authenticate" }).click()
      await expect(git.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "git")).toHaveText([
        "signed in as",
        "octo-e2e",
        "provider",
        "GitHub (github)",
        "host",
        forge.host,
        "expires",
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
      ])
      const deploy = blockOf(page, "deploy")
      await expect(deploy.getByText("Waiting for:")).toHaveCount(0)

      // Five minutes before the expiry, 15 seconds on: the block says so, and
      // deploy waits for it again, its link scrolling to it. The engine's
      // watch wakes then (credentials.ts), so the wait is the 15 seconds and
      // the slack of a slow runner.
      await expect(git.getByRole("alert")).toHaveText(
        "The login has expired or is about to. Sign out, then sign in again.",
        { timeout: 45_000 },
      )
      await expect(deploy.getByText("Waiting for:")).toBeVisible()
      await expect(deploy.getByRole("link", { name: "git", exact: true })).toHaveAttribute(
        "href",
        "#runbook-block-git",
      )
    } finally {
      await forge.close()
    }
  })

  test("glab: a self-hosted GitLab glab is logged into is found, with where it was found, and signing in another way lists glab's hosts after gitlab.com", async ({
    launch,
  }, testInfo) => {
    // Not dev mode: glab runs, and its token is checked at GitLab's stand-in, which the app trusts.
    const forge = await gitlabStandIn()
    try {
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host)
      const { page } = await launch({
        args: [GLAB_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)

      // glab is asked at gitlab.com, then at the host its configuration lists, which takes its token.
      const gitlab = blockOf(page, "gitlab")
      await expect(gitlab.getByText("Found a login in the cli source. Use it?")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText([
        "signed in as",
        "tanuki",
        "provider",
        "GitLab (gitlab)",
        "host",
        `${forge.host} (${forge.web})`,
      ])
      expect(cli.asked()).toEqual([
        "config get token --host gitlab.com",
        `config get token --host ${forge.host}`,
      ])

      // Signing in another way, with a token typed for GitLab: glab's host is listed after gitlab.com.
      await gitlab.getByRole("button", { name: "Sign in another way" }).click()
      await gitlab.getByRole("tab", { name: "Personal Access Token" }).click()
      await gitlab.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await gitlab
        .getByRole("group", { name: "Choose the Provider" })
        .getByRole("button", { name: "GitLab (gitlab)" })
        .click()
      const hosts = gitlab.getByRole("group", { name: "Choose the Host" })
      await expect(hosts.getByRole("button")).toHaveText([
        "gitlab.com (https://gitlab.com)",
        `${forge.host} (${forge.web})`,
        "Other instance…",
      ])
      await hosts.getByRole("button", { name: `${forge.host} (${forge.web})` }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      // The host checked glab's token, then the one typed, and no other.
      const checks = forge.received.filter(({ url }) => url === "/api/v4/user")
      expect(checks.map(({ authorization }) => authorization)).toEqual([
        `Bearer ${GLAB_TOKEN}`,
        `Bearer ${TYPED}`,
      ])
    } finally {
      await forge.close()
    }
  })

  test("host picker: GitLabAuth asks for its host above its tabs, with where each was found; Reload lists a host glab's configuration gains; an http:// Instance URL is refused at its field; the host picked is signed in to", async ({
    launch,
  }, testInfo) => {
    // Not dev mode: glab runs, and the token typed is checked at GitLab's stand-in, which the app trusts.
    const forge = await gitlabStandIn()
    try {
      // glab is logged in nowhere, and its configuration lists gitlab.com alone.
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host, { loggedIn: false })
      cli.list(["gitlab.com"])
      const { page } = await launch({
        args: [GLAB_HOST_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)

      // Nothing found: one hint, true whether or not glab is installed, and the picker, whose Reload takes Check again's place.
      const gitlab = blockOf(page, "gitlab")
      await expect(
        gitlab.getByText(
          "No existing credentials found. Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
        ),
      ).toBeVisible()
      const picker = gitlab.getByLabel("GitLab host:")
      await expect(picker.locator("option")).toHaveText(["gitlab.com", "Other instance…"])
      const foundIn = gitlab.getByRole("list", { name: "Found in" })
      await expect(foundIn).toHaveText("glab")
      await expect(gitlab.getByRole("button", { name: "Check again" })).toHaveCount(0)
      expect(cli.asked()).toEqual(["config get token --host gitlab.com"])

      // Other instance… focuses the Instance URL field, and the picker keeps its host.
      const instance = gitlab.getByRole("textbox", { name: "GitLab Instance URL" })
      await picker.selectOption({ label: "Other instance…" })
      await expect(instance).toBeFocused()
      await expect(picker.locator("option:checked")).toHaveText("gitlab.com")

      // An instance over plain http:// is refused at its field, and the host gets nothing.
      await instance.fill(`http://${forge.host}`)
      await gitlab.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByRole("alert")).toHaveText(
        "Runbooks sends a typed host's token only over https://. The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp.",
      )
      await expect(instance).toHaveAttribute("aria-invalid", "true")
      expect(forge.received).toEqual([])

      // glab is logged into the stand-in's host: Reload reads its configuration again, and lists it.
      cli.list(["gitlab.com", forge.host])
      // It reads the OS trust store again first, as Check again does.
      await gitlab.getByRole("button", { name: "Reload" }).click()
      await expect(picker.locator("option")).toHaveText(
        ["gitlab.com", forge.host, "Other instance…"],
        { timeout: AFTER_STORE_READ },
      )
      expect(cli.asked()).toEqual([
        "config get token --host gitlab.com",
        "config get token --host gitlab.com",
        `config get token --host ${forge.host}`,
      ])

      // Picked, with the field left blank, the host is signed in to: no step after Authenticate asks
      // it. A token typed while gitlab.com showed goes with the pick, and is typed again.
      const token = gitlab.getByRole("textbox", { name: /^Personal Access Token/ })
      await token.fill(TYPED)
      // The pick looks for glab's login at that host alone, and finds none.
      await pickHost(gitlab, cli, forge.host)
      expect(cli.asked().slice(3)).toEqual([`config get token --host ${forge.host}`])
      await expect(picker.locator("option:checked")).toHaveText(forge.host)
      await expect(token).toHaveValue("")
      await expect(foundIn).toHaveText("glab")
      await instance.fill("")
      await token.fill(TYPED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText([
        "signed in as",
        "tanuki",
        "provider",
        "GitLab (gitlab)",
        "host",
        `${forge.host} (${forge.web})`,
      ])
      // The host got the token typed for it, once picked, and no other: none over http://.
      expect(forge.received.filter(({ url }) => url === "/api/v4/user")).toEqual([
        { method: "GET", url: "/api/v4/user", authorization: `Bearer ${TYPED}`, body: "" },
      ])
      expect(new Set(forge.received.map(({ authorization }) => authorization))).toEqual(
        new Set([`Bearer ${TYPED}`]),
      )
    } finally {
      await forge.close()
    }
  })

  test("host picker: a user whose only glab login is a self-hosted instance starts on it, and the token typed goes there, not to gitlab.com", async ({
    launch,
  }, testInfo) => {
    const forge = await gitlabStandIn()
    try {
      // glab is logged into the stand-in's host alone, which it uses by default.
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host, { loggedIn: false })
      cli.list([forge.host])
      const { page } = await launch({
        args: [GLAB_HOST_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)

      const gitlab = blockOf(page, "gitlab")
      const picker = gitlab.getByLabel("GitLab host:")
      await expect(picker.locator("option")).toHaveText([
        "gitlab.com",
        forge.host,
        "Other instance…",
      ])
      await expect(picker.locator("option:checked")).toHaveText(forge.host)
      await expect(gitlab.getByRole("list", { name: "Found in" })).toHaveText("glab")
      await gitlab.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText([
        "signed in as",
        "tanuki",
        "provider",
        "GitLab (gitlab)",
        "host",
        `${forge.host} (${forge.web})`,
      ])
      // The stand-in got the token typed, once: gitlab.com was never the host.
      expect(forge.received.filter(({ url }) => url === "/api/v4/user")).toEqual([
        { method: "GET", url: "/api/v4/user", authorization: `Bearer ${TYPED}`, body: "" },
      ])
    } finally {
      await forge.close()
    }
  })

  test("host picked: signed out, picking a host looks for glab's login there alone; nothing found keeps the form on it, and a login found there is offered, then taken, and its token goes to that host alone", async ({
    launch,
  }, testInfo) => {
    // Not dev mode: glab runs, and its token is checked at GitLab's stand-in, which the app trusts.
    const forge = await gitlabStandIn()
    try {
      // glab is logged in nowhere yet, and its configuration lists gitlab.com and the stand-in's host.
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host, { loggedIn: false })
      const { page } = await launch({
        args: [GLAB_HOST_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)
      const gitlab = blockOf(page, "gitlab")
      const picker = gitlab.getByLabel("GitLab host:")
      const nothingFound = gitlab.getByText(/^No existing credentials found\./)
      await expect(nothingFound).toBeVisible()
      await expect(picker.locator("option:checked")).toHaveText("gitlab.com")
      const detected = cli.asked().length

      // Nothing there: the form again, on the host picked, and the host got nothing.
      await pickHost(gitlab, cli, forge.host)
      expect(cli.asked().slice(detected)).toEqual([`config get token --host ${forge.host}`])
      await expect(nothingFound).toBeVisible()
      await expect(picker.locator("option:checked")).toHaveText(forge.host)
      await expect(gitlab.getByRole("alert")).toHaveCount(0)
      expect(forge.received).toEqual([])

      // glab logs into the stand-in's host. gitlab.com, picked, has no login of glab's still.
      cli.logIn()
      await pickHost(gitlab, cli, "gitlab.com")
      await expect(nothingFound).toBeVisible()
      await expect(picker.locator("option:checked")).toHaveText("gitlab.com")

      // The stand-in's host, picked again, has one: offered, not taken, until the user takes it.
      await pickHost(gitlab, cli, forge.host)
      await expect(gitlab.getByText("Found a login in the cli source. Use it?")).toBeVisible()
      const card = [
        "signed in as",
        "tanuki",
        "provider",
        "GitLab (gitlab)",
        "host",
        `${forge.host} (${forge.web})`,
      ]
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      await expect(gitlab.getByText("Signed in.")).toHaveCount(0)
      expect(cli.asked().slice(detected)).toEqual([
        `config get token --host ${forge.host}`,
        "config get token --host gitlab.com",
        `config get token --host ${forge.host}`,
      ])
      await gitlab.getByRole("button", { name: "Use this login" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText(card)

      // glab's token went to the stand-in's host, which it is glab's for, and nothing else did.
      expect(
        new Set(
          forge.received
            .filter(({ url }) => url === "/api/v4/user")
            .map(({ authorization }) => authorization),
        ),
      ).toEqual(new Set([`Bearer ${GLAB_TOKEN}`]))
      expect(await page.content()).not.toContain(GLAB_TOKEN)
    } finally {
      await forge.close()
    }
  })

  test("switch host: a signed-in block opens its sign-in form again and keeps its login while a token is refused or the switch is cancelled; a token the host takes replaces it", async ({
    launch,
  }, testInfo) => {
    const REFUSED = "fake-refused-token-5b3a"
    const REPLACED = "fake-replacing-token-9d41"
    // GitLab's client asks again with PRIVATE-TOKEN after a 401 for a Bearer token, which the stand-in
    // doesn't see as a token: it answers 401 to every /user with no Bearer, so a refused token stays refused.
    const forge = await forgeStandIn(({ method, url, authorization }) =>
      method === "GET" && url === "/api/v4/user"
        ? authorization === undefined || authorization === `Bearer ${REFUSED}`
          ? [401, { message: "401 Unauthorized" }]
          : [200, { id: 1, username: "tanuki", name: "Tanuki E2E" }]
        : [404, { message: "404 Not Found" }],
    )
    try {
      // glab is logged in nowhere, and its configuration lists the stand-in's host and gitlab.com.
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host, { loggedIn: false })
      cli.list(["gitlab.com", forge.host])
      const { page } = await launch({
        args: [GLAB_HOST_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)
      const gitlab = blockOf(page, "gitlab")
      const picker = gitlab.getByLabel("GitLab host:")
      const token = gitlab.getByRole("textbox", { name: /^Personal Access Token/ })
      await pickHost(gitlab, cli, forge.host)
      await token.fill(TYPED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      const card = [
        "signed in as",
        "tanuki",
        "provider",
        "GitLab (gitlab)",
        "host",
        `${forge.host} (${forge.web})`,
      ]
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      await expect(gitlab.getByRole("button", { name: "Switch host" })).toBeVisible()
      await expect(gitlab.getByRole("button", { name: "Sign out" })).toBeVisible()

      // The form again, starting on the host the block has: no Reload, no Sign out, and the login still shown.
      await gitlab.getByRole("button", { name: "Switch host" }).click()
      await expect(picker).toBeFocused()
      await expect(picker.locator("option:checked")).toHaveText(forge.host)
      await expect(picker.locator("option")).toHaveText([
        "gitlab.com",
        forge.host,
        "Other instance…",
      ])
      await expect(gitlab.getByRole("button", { name: "Reload" })).toHaveCount(0)
      await expect(gitlab.getByRole("button", { name: "Sign out" })).toHaveCount(0)
      await expect(cardOf(page, "gitlab")).toHaveText(card)

      // A token the host refuses: the form again, with why, the login still shown.
      await token.fill(REFUSED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByRole("alert")).toContainText("Not switched:")
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      await expect(picker.locator("option:checked")).toHaveText(forge.host)

      // Cancel goes back to the login as it was, with the buttons it had.
      await gitlab.getByRole("button", { name: "Cancel" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      await expect(gitlab.getByRole("button", { name: "Sign out" })).toBeVisible()
      await expect(gitlab.getByRole("button", { name: "Switch host" })).toBeFocused()

      // A token the host takes replaces the login: signed in again, not signed out between.
      await gitlab.getByRole("button", { name: "Switch host" }).click()
      await token.fill(REPLACED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      // The host was asked about each token typed, none but those (the retry with PRIVATE-TOKEN has no Bearer).
      expect(
        forge.received
          .filter(({ url, authorization }) => url === "/api/v4/user" && authorization !== undefined)
          .map(({ authorization }) => authorization),
      ).toEqual([`Bearer ${TYPED}`, `Bearer ${REFUSED}`, `Bearer ${REPLACED}`])
    } finally {
      await forge.close()
    }
  })

  test("host picker: a token typed for one Instance URL goes when the URL's text changes, and the host gets only the token typed after it", async ({
    launch,
  }, testInfo) => {
    const forge = await gitlabStandIn()
    try {
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host, { loggedIn: false })
      cli.list(["gitlab.com"])
      const { page } = await launch({
        args: [GLAB_HOST_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)
      const gitlab = blockOf(page, "gitlab")
      const instance = gitlab.getByRole("textbox", { name: "GitLab Instance URL" })
      const token = gitlab.getByRole("textbox", { name: /^Personal Access Token/ })
      const authenticate = gitlab.getByRole("button", { name: "Authenticate" })

      // A token typed while the listed host shows is not sent to the URL typed in after it.
      await token.fill(TYPED)
      await expect(authenticate).toBeEnabled()
      await instance.fill(forge.web)
      await expect(token).toHaveValue("")
      await expect(authenticate).toBeDisabled()

      // Nor from one URL to another, nor back to a URL it was typed for.
      await instance.fill("gitlab.one.example.com")
      await token.fill(TYPED)
      await instance.fill(forge.web)
      await expect(token).toHaveValue("")
      await token.fill(TYPED)
      await instance.fill("gitlab.one.example.com")
      await expect(token).toHaveValue("")
      await instance.fill(forge.web)
      await expect(token).toHaveValue("")
      expect(forge.received).toEqual([])

      // Blanks around the text change nothing, and the token typed for the URL goes to it alone.
      await token.fill(TYPED)
      await instance.fill(` ${forge.web} `)
      await expect(token).toHaveValue(TYPED)
      await authenticate.click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      expect(forge.received.filter(({ url }) => url === "/api/v4/user")).toEqual([
        { method: "GET", url: "/api/v4/user", authorization: `Bearer ${TYPED}`, body: "" },
      ])
    } finally {
      await forge.close()
    }
  })

  test("other instance: a token typed for one host goes when the host's text changes, and the host gets only the token typed after it", async ({
    launch,
  }, testInfo) => {
    const forge = await forgeStandIn(({ method, url }) =>
      method === "GET" && url === "/api/v3/user"
        ? [200, { login: "octo-e2e", name: "Octo E2E" }]
        : [404, { message: "Not Found" }],
    )
    try {
      const cliConfig = testInfo.outputPath("cli-config")
      fs.mkdirSync(cliConfig, { recursive: true })
      const { page } = await launch({
        args: [testdata("other-instance")],
        env: {
          FORGE: forge.host,
          NODE_EXTRA_CA_CERTS: forge.ca,
          GH_CONFIG_DIR: cliConfig,
          GLAB_CONFIG_DIR: cliConfig,
          ...DECOYS,
        },
      })
      await expectCleanRunbook(page)
      await trust(page)
      const git = blockOf(page, "git")
      await git.getByRole("tab", { name: "Personal Access Token" }).click()
      const token = git.getByRole("textbox", { name: /^Personal Access Token/ })
      const authenticate = git.getByRole("button", { name: "Authenticate" })
      await git.getByLabel("GitHub host:").selectOption({ label: "Other instance…" })
      const field = git.getByRole("textbox", { name: "GitHub host" })

      // A token typed for one host typed, and the stand-in's typed in after it, is not sent to it.
      await field.fill("ghe.one.example.com")
      await token.fill(TYPED)
      await expect(authenticate).toBeEnabled()
      await field.fill(forge.web)
      await expect(token).toHaveValue("")
      await expect(authenticate).toBeDisabled()
      // Edited back, and on again: the token does not come back.
      await field.fill("ghe.one.example.com")
      await expect(token).toHaveValue("")
      await field.fill(forge.web)
      await expect(token).toHaveValue("")
      expect(forge.received).toEqual([])

      // Typed after the host, it goes to that host alone.
      await token.fill(TYPED)
      await authenticate.click()
      await expect(git.getByText("Signed in.")).toBeVisible()
      expect(forge.received).toEqual([
        { method: "GET", url: "/api/v3/user", authorization: `Bearer ${TYPED}`, body: "" },
      ])
    } finally {
      await forge.close()
    }
  })

  test("untrusted certificate: glab's GitLab, whose certificate no authority the app trusts signed, is refused with why and what to do, gets nothing, and is signed in to by Check again once the custom CA trusts it", async ({
    launch,
  }, testInfo) => {
    // Not dev mode, and NODE_EXTRA_CA_CERTS empty whatever the runner has: the app doesn't trust the
    // test CA, which signed the stand-in's certificate.
    const forge = await gitlabStandIn()
    try {
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host)
      const { app, page } = await launch({
        args: [GLAB_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: "" },
      })
      await expectCleanRunbook(page)
      await trust(page)

      // Refused, main reads the OS trust store again and tries once more.
      const gitlab = blockOf(page, "gitlab")
      const refused = gitlab.getByRole("alert")
      await expect(refused).toContainText(
        `Not signed in: GitLab at ${forge.web}: its certificate isn't signed by an authority Runbooks trusts.`,
        { timeout: AFTER_STORE_READ },
      )
      // The words offer the system's store with no restart: no read of it failed or timed out
      // (certificateFailureText, with no trustNotRead). gitCertificate.test.ts and
      // forge-failure.test.ts check that the refusal reads it again.
      await expect(refused).toContainText(
        "Add your organization's CA certificate with Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux, or install it in the system's trust store, then Check again or sign in again.",
      )
      // Nothing reached the host: glab's token went nowhere.
      expect(forge.received).toEqual([])

      // The test CA, chosen as the words say. The OS's file dialog can't be driven: make it pick the CA.
      await runInMain(
        app,
        ({ dialog }, file) => {
          dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as never
        },
        forge.ca,
      )
      await page.getByRole("button", { name: "Menu" }).click()
      await page.getByRole("menuitem", { name: "Custom CA Certificate…" }).click()
      const customCa = page.getByRole("dialog", { name: "Custom CA Certificate" })
      await customCa.getByRole("button", { name: "Choose File…" }).click()
      await expect(customCa.getByText("Runbooks TLS Test Fixture CA")).toBeVisible()
      await customCa.getByRole("button", { name: "Done" }).click()
      await expect(customCa).toBeHidden()

      // The setting moves no block: Check again reads the store again, then finds glab's login, which the host now checks.
      await gitlab.getByRole("button", { name: "Check again" }).click()
      await expect(gitlab.getByText("Found a login in the cli source. Use it?")).toBeVisible({
        timeout: AFTER_STORE_READ,
      })
      await gitlab.getByRole("button", { name: "Use this login" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText([
        "signed in as",
        "tanuki",
        "provider",
        "GitLab (gitlab)",
        "host",
        `${forge.host} (${forge.web})`,
      ])
      expect(forge.received[0]).toEqual({
        method: "GET",
        url: "/api/v4/user",
        authorization: `Bearer ${GLAB_TOKEN}`,
        body: "",
      })
    } finally {
      await forge.close()
    }
  })
})

/** GitHub's token expiry header, `seconds` from now: "2026-11-30 21:04:01 UTC". */
function githubExpiry(seconds: number): string {
  return `${new Date(Date.now() + seconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`
}
