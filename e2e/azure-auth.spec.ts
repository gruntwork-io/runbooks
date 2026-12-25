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
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "azure-auth", "testdata", name))

const CONTOSO = "00000000-0000-0000-0000-0000000c0501"
const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"
const MANAGEMENT = "00000000-0000-0000-0000-00000000a001"
const WORKLOAD = "00000000-0000-0000-0000-00000000a002"

const CLIENT_ID = "00000000-0000-0000-0000-0000000a9901"
const SECRET = "fake-azure-secret-0001"
const CI_CLIENT_ID = "00000000-0000-0000-0000-0000000a9902"
const FEDERATED_TOKEN = "fake-azure-federated-0001"

const WRONG_SECRET = "fake-azure-wrong-secret-7c2d"

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const SERVICE_PRINCIPAL = {
  ARM_CLIENT_ID: CLIENT_ID,
  ARM_TENANT_ID: CONTOSO,
  ARM_CLIENT_SECRET: SECRET,
}
const CI_SERVICE_PRINCIPAL = {
  CI_ARM_CLIENT_ID: CLIENT_ID,
  CI_ARM_TENANT_ID: CONTOSO,
  CI_ARM_CLIENT_SECRET: SECRET,
}

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const named = (name: string, id: string) => `${name} (${id})`

const CONTOSO_NAME = "Fake Contoso · fakecontoso.onmicrosoft.com"

test.describe("AzureAuth in the window", () => {
  test("sign-in: a wrong client secret is refused, the right one signs the block in, in a subscription the person chooses, and reaches the run; a federated token signs in, refused where it lacks a required role; none is in a message the window gets, main's output or the user data folder", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const launched = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    const { app, page, output } = launched
    await expectCleanRunbook(page)
    const read = await recordReceivedByPage(launched, testInfo.outputPath())
    await trust(page)
    const sp = blockOf(page, "sp")

    await expect(sp.locator(".block-title")).toHaveText("Azure Authentication (Optional)")
    await expect(sp.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(sp.getByRole("alert")).toHaveCount(0)

    await expect(sp.getByRole("tab")).toHaveText(["Azure CLI", "Device Code", "Service Principal"])
    await expect(sp.getByRole("tab", { selected: true })).toHaveText("Service Principal")
    await expect(sp.getByLabel(/^Tenant ID/)).toHaveValue(CONTOSO)
    await expect(sp.getByLabel(/^Client Secret/)).toHaveAttribute("type", "password")
    await expect(sp.getByLabel(/^Federated Token/)).toHaveAttribute("type", "password")
    await expect(sp.getByLabel(/^Certificate \(PEM file path\)/)).toHaveAttribute("type", "text")
    await expect(sp.getByText(/^Give one of:/)).toHaveText(
      "Give one of: Client Secret, Certificate (PEM file path), Federated Token.",
    )

    const deploy = blockOf(page, "deploy")
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()

    await sp.getByLabel(/^Client ID/).fill(CLIENT_ID)
    await sp.getByLabel(/^Client Secret/).fill(WRONG_SECRET)
    await sp.getByRole("button", { name: "Sign in" }).click()
    await expect(sp.getByRole("alert")).toContainText(
      "Not signed in: The token is not one the fake knows.",
    )
    await expect(sp.getByRole("tab", { selected: true })).toHaveText("Service Principal")
    await expect(sp.getByLabel(/^Client ID/)).toHaveValue(CLIENT_ID)
    await expect(sp.getByLabel(/^Tenant ID/)).toHaveValue(CONTOSO)
    await expect(sp.getByLabel(/^Client Secret/)).toHaveValue("")

    await sp.getByLabel(/^Client Secret/).fill(SECRET)
    await sp.getByRole("button", { name: "Sign in" }).click()
    const subscriptions = sp.getByRole("group", { name: "Choose the Subscription" })
    await expect(subscriptions.getByRole("button")).toHaveText([
      named("Fake Management", MANAGEMENT),
      named("Fake Workload", WORKLOAD),
      "None",
    ])
    await subscriptions.getByRole("button", { name: named("Fake Management", MANAGEMENT) }).click()
    await expect(sp.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "sp")).toHaveText([
      "signed in as",
      CLIENT_ID,
      "tenant",
      named(CONTOSO_NAME, CONTOSO),
      "subscription",
      named("Fake Management", MANAGEMENT),
    ])

    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")

    await sp.getByRole("button", { name: "Sign out" }).click()
    await expect(sp.getByRole("tab", { selected: true })).toHaveText("Service Principal")
    await sp.getByLabel(/^Client ID/).fill(CI_CLIENT_ID)
    await sp.getByLabel(/^Federated Token/).fill(FEDERATED_TOKEN)
    await sp.getByRole("button", { name: "Sign in" }).click()
    await expect(sp.getByRole("alert")).toHaveText(
      `The login lacks what the block requires: roles Owner at /subscriptions/${MANAGEMENT}.`,
    )

    const cli = blockOf(page, "cli")
    await cli.getByRole("tab", { name: "Service Principal" }).click()
    await cli.getByLabel(/^Client ID/).fill(CI_CLIENT_ID)
    await cli.getByLabel(/^Tenant ID/).fill(CONTOSO)
    await cli.getByLabel(/^Federated Token/).fill(FEDERATED_TOKEN)
    await cli.getByRole("button", { name: "Sign in" }).click()
    await cli
      .getByRole("group", { name: "Choose the Subscription" })
      .getByRole("button", { name: "None" })
      .click()
    await expect(cli.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "cli")).toHaveText([
      "signed in as",
      CI_CLIENT_ID,
      "tenant",
      named(CONTOSO_NAME, CONTOSO),
      "subscription",
      "none",
    ])

    const secrets = [WRONG_SECRET, SECRET, FEDERATED_TOKEN]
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
    expect(messages.some((message) => message.includes(CI_CLIENT_ID))).toBe(true)
    expect(messages.some((message) => message.includes("not one the fake knows"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, secrets).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), secrets)).toEqual([])

    await app.close()
    expect(secretsIn(output(), secrets)).toEqual([])
    expect(filesHolding(userDataDir, secrets)).toEqual([])
  })

  test("tenants: the block lists its roles once signed in; a step that needs billing's tenant waits for the step that names it, then for the sign-in to reach it, which Sign in to the tenant does, and then runs", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("tenants")], env: DEV_MODE })
    await trust(page)
    const azure = blockOf(page, "azure")
    const rows = azure
      .getByRole("list", { name: "Tenants this runbook uses" })
      .getByRole("listitem")
    const billing = blockOf(page, "billing_step")

    await expect(azure.getByText("Signed in.")).toBeVisible()
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText(named("Fake Contoso", CONTOSO))
    await expect(rows.nth(0)).toContainText("Ready")
    await expect(rows.nth(1)).toContainText("Pending: set by pick")
    await expect(rows.nth(1)).toContainText("Needed when creating subscriptions")

    await expect(blockOf(page, "landing").getByRole("button", { name: "Run" })).toBeEnabled()
    await expect(billing.getByRole("button", { name: "Run" })).toBeDisabled()
    await blockOf(page, "pick").getByRole("button", { name: "Run" }).click()

    await expect(rows.nth(1)).toContainText(named("Fake Fabrikam", FABRIKAM))
    await expect(rows.nth(1)).toContainText("Needs MFA")
    await expect(billing.getByText("to reach the billing tenant, which needs MFA")).toBeVisible()
    await expect(billing.getByRole("button", { name: "Run" })).toBeDisabled()
    await azure.getByRole("button", { name: "Sign in to Fake Fabrikam" }).click()

    await expect(rows.nth(1)).toContainText("Ready")
    await expect(azure.getByRole("button", { name: "Sign in to Fake Fabrikam" })).toHaveCount(0)
    await expect(billing.getByRole("button", { name: "Run" })).toBeEnabled()
    await billing.getByRole("button", { name: "Run" }).click()
    await expect(billing).toHaveAttribute("data-status", "Done")
  })

  test("tenants: a service principal's rows say what it can't reach and offer no sign-in, and a step that needs that tenant waits, which runbooks test and runbooks mcp don't make it do", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("service-principal-tenants")],
      env: { ...DEV_MODE, ...SERVICE_PRINCIPAL },
    })
    await trust(page)
    const azure = blockOf(page, "azure")
    const rows = azure
      .getByRole("list", { name: "Tenants this runbook uses" })
      .getByRole("listitem")
    const billing = blockOf(page, "billing_step")

    await expect(azure.getByText("Signed in.")).toBeVisible()
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText("Ready")
    await expect(rows.nth(1)).toContainText("No access")
    await expect(azure.getByRole("button", { name: /^Sign in to / })).toHaveCount(0)
    await expect(
      azure.getByText("A service principal can't sign in to another tenant here."),
    ).toBeVisible()
    await expect(billing.getByRole("button", { name: "Run" })).toBeDisabled()
    await expect(billing.getByText("to reach the billing tenant")).toBeVisible()
  })

  test("detect: a login found in the az login waits to be confirmed, unless the block pins its tenant and subscription; one without a required role is gone past; a block source is waited for", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("detect")],
      env: { ...DEV_MODE, ...CI_SERVICE_PRINCIPAL },
    })
    await expectCleanRunbook(page, {
      warnings: [
        /^No block names <AzureAuth id="azure">/,
        /^No block names <AzureAuth id="created">/,
      ],
    })
    await trust(page)
    const azure = blockOf(page, "azure")

    await expect(azure.getByText("Found a login in the cli source. Use it?")).toBeVisible()
    await expect(cardOf(page, "azure")).toContainText(["fake-cli@contoso.example"])
    await expect(blockOf(page, "ci").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "ci")).toContainText([CLIENT_ID])
    await expect(blockOf(page, "owner").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "owner")).toContainText([CLIENT_ID])

    await azure.getByRole("button", { name: "Use this login" }).click()
    await expect(azure.getByText("Signed in.")).toBeVisible()

    const created = blockOf(page, "created")
    await expect(created.getByText("Signed in.")).toHaveCount(0)
    await blockOf(page, "create_sp").getByRole("button", { name: "Run" }).click()
    await expect(created.getByText("Signed in.")).toBeVisible()

    const deploy = blockOf(page, "deploy")
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
  })
})
