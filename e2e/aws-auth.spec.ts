/**
 * AwsAuth in the window, end to end: AwsAuth's test runbooks
 * (blocks/aws-auth/testdata) opened in place, signed in as a person signs
 * in, in the app's dev mode (RUNBOOKS_FAKE_CREDENTIALS=1,
 * packages/app-main/src/engine.ts). Its blocks sign in against the fake AWS
 * provider (blocks/aws-auth/fake.ts), in memory: nothing starts a plugin
 * binary or contacts AWS.
 *
 * A secret access key typed into the Static Credentials tab signs the block
 * in and reaches the run of a block that names it in `envFrom`, with the
 * Default Region the person picked; a wrong one is refused. Neither is in a message the window's page gets from main,
 * recorded where its preload gets it (`recordReceivedByPage`), in the page,
 * in what main writes to its output, or in a file the app leaves in its
 * user data folder.
 *
 * The old app's AwsAuth checks run on the `sign-in` runbook:
 * electron/e2e/kitchen-sink.spec.ts ("AwsAuth block renders", "AwsAuth
 * block has no errors") and electron/e2e/long-paths.spec.ts's AwsAuth (a
 * long description wraps inside its block). These don't apply:
 * electron/e2e/iframe.spec.ts types into "a field in the runbook, like an
 * AwsAuth secret key field", which it makes itself, to test an iframe's
 * focus; it is the iframe block's check. kitchen-sink.spec.ts's list of
 * block ids it finds on the page is the kitchen sink's, which this row does
 * not port.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, recordReceivedByPage, test, trust } from "./fixtures.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "aws-auth", "testdata", name))

/** The fake's secret access key: the static key's login (blocks/aws-auth/fake.ts). */
const SECRET = "fake-aws-secret-0001"

/** The fake's role session keys: they come with role Admin (blocks/aws-auth/fake.ts). */
const ROLE_SESSION = "fake-aws-role-0001"

/** The access key ids the fake gives the keys above (blocks/aws-auth/fake.ts), which a source must hold with them. */
const KEY_ID = "AKIAFAKE0001"
const ROLE_KEY_ID = "ASIAFAKE0001"

/** A secret access key the fake knows no login for. */
const WRONG_SECRET = "fake-aws-wrong-secret-7c3a"

/** The fake AWS providers, for this launch only. */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** The card of who the block with id `id` signed in as: each term, then its value. */
const cardOf = (page: Page, id: string) =>
  blockOf(page, id).getByLabel("Signed in as").locator("dt, dd")

test.describe("AwsAuth in the window", () => {
  test("sign-in: a wrong secret key is refused and the right one signs the block in and reaches the run; neither is in a message the window gets, main's output or the user data folder", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const launched = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    const { app, page, output } = launched
    await expectCleanRunbook(page)
    const read = await recordReceivedByPage(launched, testInfo.outputPath())
    await trust(page)
    const keys = blockOf(page, "keys")

    // kitchen-sink: AwsAuth block renders, and has no errors.
    await expect(keys.getByText("AWS Authentication (Optional)")).toBeVisible()
    await expect(keys.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(keys.getByRole("alert")).toHaveCount(0)

    // long-paths.spec.ts: a long description wraps inside the block, which stays inside the runbook.
    const description = keys.locator(".block-description")
    await expect(description).toContainText("/very/long/path/")
    const fits = await description.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const column = element.closest(".runbook-body")?.getBoundingClientRect()
      return {
        inside: element.scrollWidth <= element.clientWidth,
        within: column !== undefined && box.right <= column.right + 0.5,
      }
    })
    expect(fits).toEqual({ inside: true, within: true })

    // A tab per sign-in method the provider describes, on the block's default.
    await expect(keys.getByRole("tab")).toHaveText([
      "Static Credentials",
      "AWS SSO",
      "Local Profile",
    ])
    await expect(keys.getByRole("tab", { selected: true })).toHaveText("Static Credentials")
    await expect(keys.getByRole("combobox", { name: /^Default Region/ })).toHaveText(
      /^eu-west-1\s*Europe \(Ireland\)$/,
    )
    await expect(keys.getByLabel(/^Secret Access Key/)).toHaveAttribute("type", "password")

    // The deploy waits for the sign-in.
    const deploy = blockOf(page, "deploy")
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()

    // Authenticate is off until the key and its secret are both typed.
    const authenticate = keys.getByRole("button", { name: "Authenticate" })
    await expect(authenticate).toBeDisabled()
    // A key the fake knows no login for: the alert says the engine's lastError.
    await keys.getByLabel(/^Access Key ID/).fill("AKIAFAKEEXAMPLE")
    await expect(authenticate).toBeDisabled()
    await keys.getByLabel(/^Secret Access Key/).fill(WRONG_SECRET)
    await authenticate.click()
    await expect(keys.getByRole("alert")).toContainText(
      "Not signed in: The token is not one the fake knows.",
    )
    // The tab and the key id stay as the person left them; the secret goes.
    await expect(keys.getByRole("tab", { selected: true })).toHaveText("Static Credentials")
    await expect(keys.getByLabel(/^Access Key ID/)).toHaveValue("AKIAFAKEEXAMPLE")
    await expect(keys.getByLabel(/^Secret Access Key/)).toHaveValue("")

    // The person picks another Default Region, found by a search of its name.
    const region = keys.getByRole("combobox", { name: /^Default Region/ })
    await region.click()
    const regions = page.getByRole("dialog", { name: "Default Region" })
    await regions.getByRole("combobox", { name: "Search Default Region" }).fill("oregon")
    await expect(regions.getByRole("option")).toHaveText([/^us-west-2\s*US West \(Oregon\)$/])
    await regions.getByRole("option", { name: "us-west-2 US West (Oregon)" }).click()
    await expect(regions).toHaveCount(0)
    await expect(region).toHaveText(/^us-west-2\s*US West \(Oregon\)$/)

    await keys.getByLabel(/^Secret Access Key/).fill(SECRET)
    await keys.getByRole("button", { name: "Authenticate" }).click()
    await expect(keys.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "keys")).toHaveText([
      "signed in as",
      "arn:aws:iam::111111111111:user/fake-dev",
      "account",
      "fake-production (111111111111)",
    ])

    // The run gets the key through envFrom, its script exiting 7 without one, and the region picked.
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
    await expect(deploy.getByLabel("Log output", { exact: true })).toContainText(
      "region: us-west-2",
    )

    // Done when: no message the window's page got holds a secret; they hold the sign-in and its error.
    const secrets = [WRONG_SECRET, SECRET]
    const { received, unwrapped } = await read()
    // Every listener in the preload was the recorder's, and each message was text on no port: none passed it unread.
    expect(unwrapped).toEqual([])
    expect(
      received.filter(
        ({ ports, args }) => ports > 0 || args.some((arg) => typeof arg !== "string"),
      ),
    ).toEqual([])
    const messages = received.flatMap(({ args }) =>
      args.filter((arg): arg is string => typeof arg === "string"),
    )
    expect(messages.some((message) => message.includes("user/fake-dev"))).toBe(true)
    expect(messages.some((message) => message.includes("not one the fake knows"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, secrets).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), secrets)).toEqual([])

    // Signing out offers the tabs again.
    await keys.getByRole("button", { name: "Sign out" }).click()
    await expect(keys.getByRole("tab", { selected: true })).toHaveText("Static Credentials")
    await expect(keys.getByLabel(/^Secret Access Key/)).toHaveValue("")

    // Nor is either in what main wrote to its output, or in a file the app left.
    await app.close()
    expect(secretsIn(output(), secrets)).toEqual([])
    expect(filesHolding(userDataDir, secrets)).toEqual([])
  })

  test("sign-in: a search replaced whole at once ranks the regions afresh, so Enter picks the first row shown", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await trust(page)
    const region = blockOf(page, "sso").getByRole("combobox", { name: /^Default Region/ })
    await expect(region).toHaveText(/^us-east-1\s*US East \(N\. Virginia\)$/)
    await region.click()
    const regions = page.getByRole("dialog", { name: "Default Region" })
    const search = regions.getByRole("combobox", { name: "Search Default Region" })

    // A search that leaves one row, then the whole query replaced at once, as a paste does.
    await search.pressSequentially("frank")
    await expect(regions.getByRole("option")).toHaveText([/^eu-central-1\s*Europe \(Frankfurt\)$/])
    await search.press("ControlOrMeta+a")
    await page.keyboard.insertText("eu-west")
    await expect(search).toHaveValue("eu-west")

    // The first row shown is the best match, and it is the one selected.
    const first = regions.getByRole("option").first()
    await expect(first).toHaveText(/^eu-west-1\s*Europe \(Ireland\)$/)
    await expect(first).toHaveAttribute("aria-selected", "true")
    await search.press("Enter")
    await expect(regions).toHaveCount(0)
    await expect(region).toHaveText(/^eu-west-1\s*Europe \(Ireland\)$/)
  })

  test("sign-in: the open region list's scrollbar is drawn in the theme's colors, as the runbook's is", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await trust(page)
    const region = blockOf(page, "sso").getByRole("combobox", { name: /^Default Region/ })
    const list = page.getByRole("dialog", { name: "Default Region" }).getByRole("listbox")
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
        .toBe(theme === "dark")
      await region.click()
      await expect(list).toBeVisible()
      expect(await list.evaluate((element) => getComputedStyle(element).colorScheme)).toBe(
        theme === "dark" ? "dark" : "normal",
      )
      await page.keyboard.press("Escape")
      await expect(list).toHaveCount(0)
    }
  })

  test("sign-in: an AWS SSO sign-in asks for the account, then the role, and the card shows both", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await trust(page)
    const sso = blockOf(page, "sso")

    // defaultTab and ssoStartUrl: the tab it opens on, its start URL filled in, the region's default.
    await expect(sso.getByRole("tab", { selected: true })).toHaveText("AWS SSO")
    await expect(sso.getByLabel(/^SSO Start URL/)).toHaveValue("https://fake.awsapps.example/start")
    await expect(sso.getByLabel("SSO Region")).toHaveValue("us-east-1")
    await sso.getByRole("button", { name: "Sign in with SSO" }).click()

    const accounts = sso.getByRole("group", { name: "Choose the AWS account" })
    await expect(accounts.getByRole("button")).toHaveText([
      "fake-production (111111111111)",
      "fake-staging (222222222222)",
    ])
    await accounts.getByRole("button", { name: "fake-staging (222222222222)" }).click()

    // The roles are the chosen account's.
    const roles = sso.getByRole("group", { name: "Choose the Role" })
    await expect(roles.getByRole("button")).toHaveText(["Admin"])
    await roles.getByRole("button", { name: "Admin" }).click()

    await expect(sso.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "sso")).toHaveText([
      "signed in as",
      "fake-sso@example.com",
      "account",
      "fake-staging (222222222222)",
      "role",
      "Admin",
      "expires",
      /^\d{4}-\d\d-\d\dT/,
    ])
    // The other block is still signed out.
    await expect(blockOf(page, "keys").getByRole("tab", { selected: true })).toHaveText(
      "Static Credentials",
    )
  })

  test("detect: a login found in the environment waits to be confirmed, unless the block pins what it reaches", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("detect")],
      env: {
        ...DEV_MODE,
        AWS_ACCESS_KEY_ID: KEY_ID,
        AWS_SECRET_ACCESS_KEY: SECRET,
        PROD_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        PROD_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
      },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const aws = blockOf(page, "aws")

    await expect(
      aws.getByText("Found a login in the environment Runbooks started in. Use it?"),
    ).toBeVisible()
    await expect(cardOf(page, "aws")).toContainText(["arn:aws:iam::111111111111:user/fake-dev"])
    // Until it is confirmed, no block gets it.
    await expect(blockOf(page, "deploy").getByRole("button", { name: "Run" })).toBeDisabled()
    // prod pins the account and role the login reaches: it needs no confirmation.
    await expect(blockOf(page, "prod").getByText("Signed in.")).toBeVisible()

    await aws.getByRole("button", { name: "Use this login" }).click()
    await expect(aws.getByText("Signed in.")).toBeVisible()
    await blockOf(page, "deploy").getByRole("button", { name: "Run" }).click()
    await expect(blockOf(page, "deploy")).toHaveAttribute("data-status", "Done")
    await expect(blockOf(page, "deploy")).toHaveAttribute("data-outcome", "success")
  })

  test("values: the form's region fills the Default Region, and its account the one an SSO sign-in selects, each as of the form's latest Submit", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("values")], env: DEV_MODE })
    await expectCleanRunbook(page)
    await trust(page)
    const aws = blockOf(page, "aws")
    const form = blockOf(page, "account")
    const region = aws.getByRole("combobox", { name: /^Default Region/ })
    await expect(aws.locator(".block-title")).toHaveText("Sign in to 111111111111")
    await expect(region).toHaveText(/^eu-west-1\s*Europe \(Ireland\)$/)

    // Typed but not submitted, the form's values are not yet the block's.
    await form.getByRole("textbox", { name: "Account ID" }).fill("222222222222")
    await form.getByRole("textbox", { name: "Region" }).fill("us-west-2")
    await expect(region).toHaveText(/^eu-west-1\s*Europe \(Ireland\)$/)
    await expect(aws.locator(".block-title")).toHaveText("Sign in to 111111111111")
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(aws.locator(".block-title")).toHaveText("Sign in to 222222222222")
    await expect(region).toHaveText(/^us-west-2\s*US West \(Oregon\)$/)

    // The account it pins is the form's: the sign-in selects it, and the role, without asking.
    await aws.getByRole("tab", { name: "AWS SSO" }).click()
    await aws.getByLabel(/^SSO Start URL/).fill("https://fake.awsapps.example/start")
    await aws.getByRole("button", { name: "Sign in with SSO" }).click()
    await expect(aws.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "aws")).toHaveText([
      "signed in as",
      "fake-sso@example.com",
      "account",
      "fake-staging (222222222222)",
      "role",
      "Admin",
      "expires",
      /^\d{4}-\d\d-\d\dT/,
    ])
  })
})
