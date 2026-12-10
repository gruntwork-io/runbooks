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

const TYPED = "fake-typed-token-7c2d"

const DECOYS = {
  GITHUB_TOKEN: "fake-decoy-github-token-01",
  GH_TOKEN: "fake-decoy-gh-token-0001",
  GH_ENTERPRISE_TOKEN: "fake-decoy-enterprise-token-01",
}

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

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const cardOf = (page: Page, id: string) =>
  blockOf(page, id).getByLabel("Signed in as").locator("dt, dd")

const GLAB_RUNBOOK = path.join(import.meta.dirname, "runbooks", "glab")

const GLAB_HOST_RUNBOOK = path.join(import.meta.dirname, "runbooks", "glab-host")

const GLAB_TOKEN = "fake-glab-token-0001"

const gitlabStandIn = () =>
  forgeStandIn(({ method, url }) =>
    method === "GET" && url === "/api/v4/user"
      ? [200, { id: 1, username: "tanuki", name: "Tanuki E2E" }]
      : [404, { message: "404 Not Found" }],
  )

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
    logIn: () => glab(true),
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      GLAB_CONFIG_DIR: glabConfig,
      GH_CONFIG_DIR: ghConfig,
      TERM_PROGRAM: "runbooks-e2e",
    },
    asked: () =>
      fs.readFileSync(path.join(folder, "glab-asked"), "utf8").split("\n").filter(Boolean),
  }
}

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
    await expect(blockOf(page, "corp").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "corp")).toHaveText([
      "signed in as",
      "the token in CORP_GITLAB_TOKEN",
      "provider",
      "GitLab (gitlab)",
      "host",
      "gitlab.corp.example (https://gitlab.corp.example)",
    ])

    const minted = blockOf(page, "minted")
    await expect(minted.getByText("Signed in.")).toHaveCount(0)
    await blockOf(page, "mint_token").getByRole("button", { name: "Run" }).click()
    await expect(minted.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "minted")).toContainText(["the token in mint_token's outputs"])

    for (const id of ["deploy", "release", "unnamed", "host"]) {
      const block = blockOf(page, id)
      await block.getByRole("button", { name: "Run" }).click()
      await expect(block).toHaveAttribute("data-status", "Done")
      await expect(block).toHaveAttribute("data-outcome", "success")
    }

    const { received, unwrapped } = await read()
    expect(unwrapped).toEqual([])
    const messages = received.flatMap(({ args }) =>
      args.filter((arg): arg is string => typeof arg === "string"),
    )
    expect(messages.some((message) => message.includes("the token in GITHUB_TOKEN"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, DETECTED).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), DETECTED)).toEqual([])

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

    await expect(
      blockOf(page, "untitled").getByLabel("Configuration errors", { exact: true }),
    ).toContainText("<GitAuth> needs the `title` prop.")
    await expect(
      blockOf(page, "plain_http").getByLabel("Configuration errors", { exact: true }),
    ).toContainText(
      "it names http://gitlab.corp.example, a GitLab instance over plain http://, which gets the token unencrypted: use https://, or set allowPlainHttp={true}",
    )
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

    const providers = off.getByRole("group", { name: "Choose the Provider" })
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

    await off.getByRole("button", { name: "Sign out" }).click()
    await expect(off.getByRole("tab", { selected: true })).toHaveText("Personal Access Token")
    await expect(field).toHaveValue("")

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

    await form.getByRole("textbox", { name: "Host" }).fill("other.example.com")
    await expect(github.locator(".block-title")).toHaveText("Sign in to github.example.com")
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(github.locator(".block-title")).toHaveText("Sign in to other.example.com")

    await expect(github.getByRole("tab", { selected: true })).toHaveText("Personal Access Token")
    await expect(github.getByText("Signed in.")).toHaveCount(0)
  })

  test("other instance: a host typed under Other instance… is refused at its field when it isn't one, and signed in to with the token typed, the one request it gets, and the run that names the block gets that host", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const forge = await forgeStandIn(({ method, url }) =>
      method === "GET" && url === "/api/v3/user"
        ? [200, { login: "octo-e2e", name: "Octo E2E" }]
        : [404, { message: "Not Found" }],
    )
    try {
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

      const picker = git.getByLabel("GitHub host:")
      await expect(picker.locator("option")).toHaveText(["github.com", "Other instance…"])
      await token.fill(TYPED)
      await picker.selectOption({ label: "Other instance…" })
      await expect(token).toHaveValue("")
      const field = git.getByRole("textbox", { name: "GitHub host" })
      await expect(field).toBeFocused()
      await expect(field).toHaveAttribute("placeholder", "github.example.com")

      await field.fill("not a host")
      await token.fill(TYPED)
      await git.getByRole("button", { name: "Authenticate" }).click()
      const refusal =
        "That is not a GitHub host, such as github.com, acme.ghe.com or github.example.com."
      await expect(git.getByRole("alert")).toHaveText(refusal)
      await expect(field).toHaveAttribute("aria-invalid", "true")
      await expect(field).toHaveAccessibleDescription(refusal)
      expect(forge.received).toEqual([])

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
      const checked = [
        { method: "GET", url: "/api/v3/user", authorization: `Bearer ${TYPED}`, body: "" },
      ]
      expect(forge.received).toEqual(checked)

      const deploy = blockOf(page, "deploy")
      await deploy.getByRole("button", { name: "Run" }).click()
      await expect(deploy).toHaveAttribute("data-status", "Done")
      await expect(deploy).toHaveAttribute("data-outcome", "success")
      expect(forge.received).toEqual(checked)

      expect(secretsIn(await page.content(), [TYPED])).toEqual([])
      await app.close()
      expect(secretsIn(output(), [TYPED])).toEqual([])
      expect(filesHolding(userDataDir, [TYPED])).toEqual([])
      expect(forge.received).toEqual(checked)
      expect(secretsIn(JSON.stringify(forge.received), Object.values(DECOYS))).toEqual([])
    } finally {
      await forge.close()
    }
  })

  test("expiry: a sign-in whose token GitHub says expires says the login has expired or is about to, five minutes before, and the block that names it waits for it again", async ({
    launch,
  }, testInfo) => {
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

      // The engine's watch wakes 15 seconds on, so the wait is those 15 seconds and a slow runner's slack.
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
    const forge = await gitlabStandIn()
    try {
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host)
      const { page } = await launch({
        args: [GLAB_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)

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

      const instance = gitlab.getByRole("textbox", { name: "GitLab Instance URL" })
      await picker.selectOption({ label: "Other instance…" })
      await expect(instance).toBeFocused()
      await expect(picker.locator("option:checked")).toHaveText("gitlab.com")

      await instance.fill(`http://${forge.host}`)
      await gitlab.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByRole("alert")).toHaveText(
        "Runbooks sends a typed host's token only over https://. The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp.",
      )
      await expect(instance).toHaveAttribute("aria-invalid", "true")
      expect(forge.received).toEqual([])

      cli.list(["gitlab.com", forge.host])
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

      const token = gitlab.getByRole("textbox", { name: /^Personal Access Token/ })
      await token.fill(TYPED)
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
    const forge = await gitlabStandIn()
    try {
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

      await pickHost(gitlab, cli, forge.host)
      expect(cli.asked().slice(detected)).toEqual([`config get token --host ${forge.host}`])
      await expect(nothingFound).toBeVisible()
      await expect(picker.locator("option:checked")).toHaveText(forge.host)
      await expect(gitlab.getByRole("alert")).toHaveCount(0)
      expect(forge.received).toEqual([])

      cli.logIn()
      await pickHost(gitlab, cli, "gitlab.com")
      await expect(nothingFound).toBeVisible()
      await expect(picker.locator("option:checked")).toHaveText("gitlab.com")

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
    // GitLab's client retries with PRIVATE-TOKEN after a 401, which the stand-in answers 401 again.
    const forge = await forgeStandIn(({ method, url, authorization }) =>
      method === "GET" && url === "/api/v4/user"
        ? authorization === undefined || authorization === `Bearer ${REFUSED}`
          ? [401, { message: "401 Unauthorized" }]
          : [200, { id: 1, username: "tanuki", name: "Tanuki E2E" }]
        : [404, { message: "404 Not Found" }],
    )
    try {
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

      await token.fill(REFUSED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByRole("alert")).toContainText("Not switched:")
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      await expect(picker.locator("option:checked")).toHaveText(forge.host)

      await gitlab.getByRole("button", { name: "Cancel" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText(card)
      await expect(gitlab.getByRole("button", { name: "Sign out" })).toBeVisible()
      await expect(gitlab.getByRole("button", { name: "Switch host" })).toBeFocused()

      await gitlab.getByRole("button", { name: "Switch host" }).click()
      await token.fill(REPLACED)
      await gitlab.getByRole("button", { name: "Authenticate" }).click()
      await expect(gitlab.getByText("Signed in.")).toBeVisible()
      await expect(cardOf(page, "gitlab")).toHaveText(card)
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

      await token.fill(TYPED)
      await expect(authenticate).toBeEnabled()
      await instance.fill(forge.web)
      await expect(token).toHaveValue("")
      await expect(authenticate).toBeDisabled()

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

      await field.fill("ghe.one.example.com")
      await token.fill(TYPED)
      await expect(authenticate).toBeEnabled()
      await field.fill(forge.web)
      await expect(token).toHaveValue("")
      await expect(authenticate).toBeDisabled()
      await field.fill("ghe.one.example.com")
      await expect(token).toHaveValue("")
      await field.fill(forge.web)
      await expect(token).toHaveValue("")
      expect(forge.received).toEqual([])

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
    // NODE_EXTRA_CA_CERTS is empty whatever the runner has, so the app doesn't trust the test CA.
    const forge = await gitlabStandIn()
    try {
      const cli = cliStandIns(testInfo.outputPath("cli"), forge.host)
      const { app, page } = await launch({
        args: [GLAB_RUNBOOK],
        env: { ...cli.env, NODE_EXTRA_CA_CERTS: "" },
      })
      await expectCleanRunbook(page)
      await trust(page)

      const gitlab = blockOf(page, "gitlab")
      const refused = gitlab.getByRole("alert")
      await expect(refused).toContainText(
        `Not signed in: GitLab at ${forge.web}: its certificate isn't signed by an authority Runbooks trusts.`,
        { timeout: AFTER_STORE_READ },
      )
      await expect(refused).toContainText(
        "Add your organization's CA certificate with Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux, or install it in the system's trust store, then Check again or sign in again.",
      )
      expect(forge.received).toEqual([])

      // The OS's file dialog can't be driven: make it pick the CA.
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

function githubExpiry(seconds: number): string {
  return `${new Date(Date.now() + seconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`
}
