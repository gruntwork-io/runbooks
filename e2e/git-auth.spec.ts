import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  recordReceivedByPage,
  test,
  trust,
  dialogPicks,
  cardOf,
} from "./fixtures.ts"
import { forgeStandIn } from "./forge-stand-in.ts"
import { filesHolding, secretsIn } from "./secrets.ts"
import { seenAs } from "./seenAs.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "git-auth", "testdata", name))

const GITHUB_TOKEN = "fake-github-token-0001"
const GITLAB_TOKEN = "fake-gitlab-token-0001"
const MINTED_TOKEN = "fake-minted-token-0001"
const DETECTED = [GITHUB_TOKEN, GITLAB_TOKEN, MINTED_TOKEN]

const TYPED = "fake-typed-token-7c2d"

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/** Main reads the OS trust store again on a refused certificate and on Check again. */
const AFTER_STORE_READ = 10_000 + 10_000 + 5_000 + 5_000

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const GLAB_RUNBOOK = path.join(import.meta.dirname, "runbooks", "glab")

const GLAB_TOKEN = "fake-glab-token-0001"

const gitlabStandIn = () =>
  forgeStandIn(({ method, url }) =>
    method === "GET" && url === "/api/v4/user"
      ? [200, { id: 1, username: "tanuki", name: "Tanuki E2E" }]
      : [404, { message: "404 Not Found" }],
  )

function cliStandIns(folder: string, host: string) {
  const bin = path.join(folder, "bin")
  const glabConfig = path.join(folder, "glab-cli")
  const ghConfig = path.join(folder, "gh")
  for (const each of [bin, glabConfig, ghConfig]) fs.mkdirSync(each, { recursive: true })
  fs.writeFileSync(
    path.join(bin, "glab"),
    `#!/bin/sh\nif [ "$*" = "config get token --host ${host}" ]; then echo ${GLAB_TOKEN}; fi\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho 'no oauth token found' >&2\nexit 1\n", {
    mode: 0o755,
  })
  fs.writeFileSync(
    path.join(glabConfig, "config.yml"),
    `hosts:\n  gitlab.com:\n    user: someone\n  ${host}:\n    user: tanuki\n`,
  )
  return {
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      GLAB_CONFIG_DIR: glabConfig,
      GH_CONFIG_DIR: ghConfig,
      TERM_PROGRAM: "runbooks-e2e",
    },
  }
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
    await expectCleanRunbook(page, {
      warnings: [/^No block names <GitAuth id="minted">/, /^No block names <GitLabAuth id="lab">/],
    })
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
    await blockOf(page, "mint_token").getByRole("button", seenAs("Run")).click()
    await expect(minted.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "minted")).toContainText(["the token in mint_token's outputs"])

    for (const id of ["deploy", "release", "unnamed", "host"]) {
      const block = blockOf(page, id)
      await block.getByRole("button", seenAs("Run")).click()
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
      blockOf(page, "untitled").getByLabel("Configuration errors", { exact: true }),
    ).toBeVisible()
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
        "Add your organization's CA certificate with Custom CA Certificate…, in the Menu at the top right of the window, or install it in the system's trust store, then Check again or sign in again.",
      )
      expect(forge.received).toEqual([])
      const [, item = "", button = ""] =
        /certificate with (.+), in the (\S+) at the top right of the window/.exec(
          await refused.innerText(),
        ) ?? []

      await dialogPicks(app, forge.ca)
      await page.getByRole("button", { name: button, exact: true }).click()
      await page.getByRole("menuitem", { name: item, exact: true }).click()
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
