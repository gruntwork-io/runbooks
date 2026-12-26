import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  pointAt,
  sizeWindow,
  test,
  topAbove,
  trust,
} from "./fixtures.ts"

const testdata = (block: string) =>
  path.join(import.meta.dirname, "..", "blocks", block, "testdata", "suggest-from")

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const REFRESH = "Refresh the list"

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const fieldOf = (page: Page, name: string) => blockOf(page, "config").getByTestId(`field-${name}`)
const boxOf = (page: Page, name: string) => fieldOf(page, name).getByRole("combobox")
const listOf = (page: Page) => page.getByRole("listbox")
const rowsOf = (page: Page) => listOf(page).getByRole("option")

const pressed = async (box: Locator, ...keys: ReadonlyArray<string>) => {
  for (const key of keys) await box.press(key)
}

const signedInToGcloud = async (gcp: Locator) => {
  await gcp.getByRole("tab", { name: "gcloud Config" }).click()
  await gcp.getByRole("button", { name: "Continue" }).click()
  await expect(gcp.getByText("Signed in.")).toBeVisible()
}

const shadedRows = (page: Page) =>
  rowsOf(page).evaluateAll((rows) =>
    rows
      .filter((row) => getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)")
      .map((row) => row.id),
  )

const cleared = (page: Page, name: string) =>
  fieldOf(page, name).getByRole("button", { name: "Clear linked value" }).click()

test.describe("a form's suggestions in the window", () => {
  test("lists AWS's accounts and an account's roles, from a link to the sign-in until it is done, by keyboard and by mouse", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("inputs")], env: DEV_MODE })
    await expectCleanRunbook(page)
    await trust(page)
    const aws = blockOf(page, "aws")
    const account = boxOf(page, "Account")

    await account.focus()
    await expect(rowsOf(page)).toHaveText(["Sign in to aws for suggestions"])
    await pressed(account, "ArrowDown", "Enter")
    await expect(aws).toBeFocused()
    await expect(listOf(page)).toHaveCount(0)

    await aws.getByRole("tab", { name: "AWS SSO" }).click()
    await aws.getByLabel(/^SSO Start URL/).fill("https://fake.awsapps.example/start")
    await aws.getByRole("button", { name: "Sign in with SSO" }).click()
    await aws.getByRole("button", { name: "fake-production (111111111111)" }).click()
    await aws.getByRole("button", { name: "Admin" }).click()
    await expect(aws.getByText("Signed in.")).toBeVisible()

    await expect(fieldOf(page, "AccountName").getByRole("group")).toHaveText("fake-production")
    await expect(fieldOf(page, "Owner").getByRole("group")).toHaveText(
      /^arn:aws:sts::111111111111:assumed-role\//,
    )
    await cleared(page, "Region")
    await expect(rowsOf(page).filter({ hasText: /^eu-west-1/ })).toBeVisible()
    await pressed(boxOf(page, "Region"), "Escape")

    const role = boxOf(page, "Role")
    await role.click()
    await expect(page.locator('[data-slot="popover-content"]')).toHaveText("Waiting for Account.")
    await pressed(role, "Escape")

    await account.click()
    await expect(page.getByRole("listbox", { name: "Suggestions for Account" })).toBeVisible()
    await expect(rowsOf(page)).toHaveText([
      "fake-production111111111111",
      "fake-staging222222222222",
      REFRESH,
    ])
    await account.pressSequentially("stag")
    await expect(rowsOf(page)).toHaveText(["fake-staging222222222222", REFRESH])
    await pressed(account, "ArrowDown")
    const active = await account.getAttribute("aria-activedescendant")
    await expect(rowsOf(page).first()).toHaveAttribute("id", active ?? "none")
    await pressed(account, "Enter")
    await expect(account).toHaveValue("222222222222")
    await expect(account).toBeFocused()
    await expect(listOf(page)).toHaveCount(0)

    await role.click()
    await expect(rowsOf(page)).toHaveText(["Admin", REFRESH])
    await rowsOf(page).first().click()
    await expect(role).toHaveValue("Admin")
    await expect(role).toBeFocused()

    await role.fill("another-role")
    await expect(rowsOf(page)).toHaveText([REFRESH])
    await pressed(role, "Escape")
    await expect(listOf(page)).toHaveCount(0)
    await expect(role).toHaveValue("another-role")
  })

  test("marks the row the wheel brings under a still pointer, and takes it on one click", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("inputs")], env: DEV_MODE })
    await trust(page)
    await signedInToGcloud(blockOf(page, "gcp"))
    const region = boxOf(page, "GoogleRegion")
    await region.click()
    await expect(rowsOf(page)).toHaveCount(4)
    // Low enough that the list has to scroll.
    await listOf(page).evaluate((list) => {
      list.style.maxHeight = "66px"
    })
    const first = rowsOf(page).first()
    await pointAt(first, async () =>
      expect.poll(() => shadedRows(page)).toEqual([await first.getAttribute("id")]),
    )

    await page.mouse.wheel(0, 40)
    const under = listOf(page).locator('[role="option"]:hover')
    await expect(under).not.toHaveAttribute("id", (await first.getAttribute("id")) ?? "none")
    await expect.poll(async () => shadedRows(page)).toEqual([await under.getAttribute("id")])
    const name = await under.locator("span.min-w-0").first().innerText()
    await page.mouse.down()
    await page.mouse.up()
    await expect(region).toHaveValue(name)
    await expect(listOf(page)).toHaveCount(0)
  })

  test("opens a list upwards from a field low in the smallest window, and keeps it there when a search leaves one row", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("inputs")], env: DEV_MODE })
    await trust(page)
    await sizeWindow(app, page, 1024, 600)
    await signedInToGcloud(blockOf(page, "gcp"))
    const region = boxOf(page, "GoogleRegion")
    // Room below for two rows and not for all four.
    await region.evaluate((box) => {
      box.scrollIntoView({ block: "end" })
      const main = box.closest("main")
      if (main !== null) main.scrollTop += box.getBoundingClientRect().bottom - 500
    })
    await region.click()
    await expect(rowsOf(page)).toHaveCount(4)
    const panel = page.locator('[data-slot="popover-content"]')
    await topAbove(panel, region)

    await region.pressSequentially("europe")
    await expect(rowsOf(page)).toHaveCount(2)
    await topAbove(panel, region)
  })

  test("adds each zone picked to a list, takes one out again, and links a project picked over the sign-in's back with Reset", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("inputs")], env: DEV_MODE })
    await trust(page)
    const gcp = blockOf(page, "gcp")
    await signedInToGcloud(gcp)

    await boxOf(page, "GoogleRegion").click()
    await rowsOf(page)
      .filter({ hasText: /^us-central1/ })
      .click()
    const zones = boxOf(page, "Zones")
    await zones.click()
    await rowsOf(page).filter({ hasText: "us-central1-a" }).click()
    await rowsOf(page).filter({ hasText: "us-central1-f" }).click()
    const entries = fieldOf(page, "Zones").getByRole("listitem")
    await expect(entries).toHaveText(["us-central1-a", "us-central1-f"])
    const first = rowsOf(page).filter({ hasText: "us-central1-a" })
    await expect(first).toHaveAttribute("aria-checked", "true")
    await first.click()
    await expect(entries).toHaveText(["us-central1-f"])
    await expect(zones).toBeFocused()
    await pressed(zones, "Escape")

    await cleared(page, "Project")
    const project = boxOf(page, "Project")
    await expect(project).toBeFocused()
    await rowsOf(page).filter({ hasText: "Fake Production" }).click()
    await expect(project).toHaveValue("Fake Production")
    await fieldOf(page, "Project")
      .getByRole("button", { name: "Reset Project to its default" })
      .click()
    await expect(
      fieldOf(page, "Project").getByRole("button", { name: "Clear linked value" }),
    ).toBeVisible()
  })
})
