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
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, recordReceivedByPage, test, trust } from "./fixtures.ts"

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

/** Which of `secrets` `text` holds. */
const secretsIn = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.filter((secret) => text.includes(secret))

/**
 * The files under `folder`, by their path in it, that hold any of
 * `secrets`, in UTF-8 or in UTF-16, as Chromium keeps some of its strings.
 * Throws if the folder holds no file, so an empty or wrong folder is not a
 * pass.
 */
const filesHolding = (folder: string, secrets: ReadonlyArray<string>) => {
  const files = fs
    .readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => fs.lstatSync(path.join(folder, file)).isFile())
  if (files.length === 0) throw new Error(`${folder} holds no file.`)
  return files.filter((file) => {
    const bytes = fs.readFileSync(path.join(folder, file))
    return secrets.some(
      (secret) => bytes.includes(secret) || bytes.includes(Buffer.from(secret, "utf16le")),
    )
  })
}

/** The fake credential providers, and git's at face value, for this launch only. */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** The card of who the block with id `id` signed in as: each term, then its value. */
const cardOf = (page: Page, id: string) =>
  blockOf(page, id).getByLabel("Signed in as").locator("dt, dd")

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
    await expect(blockOf(page, "untitled").getByLabel("Configuration errors")).toContainText(
      "<GitAuth> needs the `title` prop.",
    )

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
    await off.getByRole("button", { name: "Sign in" }).click()

    // Then the provider; gitlab.com, GitLab's only host here, is chosen without asking.
    const providers = off.getByRole("group", { name: "Choose the Provider" })
    // The view names a target by its name and its id when they differ.
    await expect(providers.getByRole("button")).toHaveText(["GitHub (github)", "GitLab (gitlab)"])
    await providers.getByRole("button", { name: "GitLab (gitlab)" }).click()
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
})
