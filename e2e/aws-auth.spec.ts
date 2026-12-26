import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  recordReceivedByPage,
  test,
  trust,
  cardOf,
} from "./fixtures.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "aws-auth", "testdata", name))

const SECRET = "fake-aws-secret-0001"

const WRONG_SECRET = "fake-aws-wrong-secret-7c3a"

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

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

    await expect(keys.getByText("AWS Authentication (Optional)")).toBeVisible()
    await expect(keys.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(keys.getByRole("alert")).toHaveCount(0)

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

    const deploy = blockOf(page, "deploy")
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()

    const authenticate = keys.getByRole("button", { name: "Authenticate" })
    await expect(authenticate).toBeDisabled()
    await keys.getByLabel(/^Access Key ID/).fill("AKIAFAKEEXAMPLE")
    await expect(authenticate).toBeDisabled()
    await keys.getByLabel(/^Secret Access Key/).fill(WRONG_SECRET)
    await authenticate.click()
    await expect(keys.getByRole("alert")).toContainText(
      "Not signed in: The token is not one the fake knows.",
    )
    await expect(keys.getByRole("tab", { selected: true })).toHaveText("Static Credentials")
    await expect(keys.getByLabel(/^Access Key ID/)).toHaveValue("AKIAFAKEEXAMPLE")
    await expect(keys.getByLabel(/^Secret Access Key/)).toHaveValue("")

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
      "fake-alias-production (111111111111)",
    ])

    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
    await expect(deploy.getByLabel("Log output", { exact: true })).toContainText(
      "region: us-west-2",
    )

    const secrets = [WRONG_SECRET, SECRET]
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
    expect(messages.some((message) => message.includes("user/fake-dev"))).toBe(true)
    expect(messages.some((message) => message.includes("not one the fake knows"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, secrets).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), secrets)).toEqual([])

    await keys.getByRole("button", { name: "Sign out" }).click()
    await expect(keys.getByRole("tab", { selected: true })).toHaveText("Static Credentials")
    await expect(keys.getByLabel(/^Secret Access Key/)).toHaveValue("")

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

    await search.pressSequentially("frank")
    await expect(regions.getByRole("option")).toHaveText([/^eu-central-1\s*Europe \(Frankfurt\)$/])
    await search.press("ControlOrMeta+a")
    await page.keyboard.insertText("eu-west")
    await expect(search).toHaveValue("eu-west")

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
      await expect(list).toHaveCSS("color-scheme", theme)
      await page.keyboard.press("Escape")
      await expect(list).toHaveCount(0)
    }
  })

  test("sign-in: a slow sign-out says so in the buttons' room and gives the line the focus", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await trust(page)
    const keys = blockOf(page, "keys")
    await keys.getByLabel(/^Access Key ID/).fill("AKIAFAKESLOW0001")
    await keys.getByLabel(/^Secret Access Key/).fill("fake-aws-slow-secret-0001")
    await keys.getByRole("button", { name: "Authenticate" }).click()
    await expect(keys.getByText("Signed in.")).toBeVisible()

    const signOut = keys.getByRole("button", { name: "Sign out" })
    await signOut.focus()
    const deploy = blockOf(page, "deploy")
    const where = () =>
      deploy.evaluate((element) => ({
        top: Math.round(element.getBoundingClientRect().top),
        scrolled: Math.round(element.closest(".app-main")?.scrollTop ?? window.scrollY),
      }))
    const before = await where()
    await page.keyboard.press("Enter")

    const line = keys.locator(".auth-leaving")
    await expect(line).toHaveText("Signing out…")
    await expect(line).toBeFocused()
    await expect(keys.locator(".block-actions").getByRole("button")).toHaveCount(0)
    expect(await where()).toEqual(before)

    await expect(keys.getByRole("button", { name: "Authenticate" })).toBeVisible()
    await expect(line).toHaveCount(0)
  })
})
