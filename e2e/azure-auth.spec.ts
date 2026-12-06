/**
 * AzureAuth in the window, end to end: AzureAuth's test runbooks
 * (blocks/azure-auth/testdata) opened in place, signed in as a person
 * signs in, in the app's dev mode (RUNBOOKS_FAKE_CREDENTIALS=1,
 * packages/app-main/src/engine.ts). Its blocks sign in against the fake
 * Azure provider (blocks/azure-auth/fake.ts), in memory: nothing starts a
 * plugin binary or `az`, or contacts Azure.
 *
 * A client secret typed into the Service Principal tab signs the block in
 * and reaches the run of a block that names it in `envFrom`; a wrong one
 * is refused; a federated token signs a block in, and is refused by one
 * that requires a role its app lacks. None is in a message the
 * window's page gets from main, recorded where its preload gets it
 * (`recordReceivedByPage`), in the page, in what main writes to its
 * output, or in a file the app leaves in its user data folder.
 *
 * The old app's AzureAuth checks: electron/e2e/kitchen-sink.spec.ts's
 * AzureAuth renders with no errors, on the `sign-in` runbook here. The
 * kitchen sink's list of block ids is the kitchen sink's, which this row
 * does not port.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, recordReceivedByPage, test, trust } from "./fixtures.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "azure-auth", "testdata", name))

/** The fake's tenants and subscriptions (blocks/azure-auth/fake.ts). */
const CONTOSO = "00000000-0000-0000-0000-0000000c0501"
const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"
const MANAGEMENT = "00000000-0000-0000-0000-00000000a001"
const WORKLOAD = "00000000-0000-0000-0000-00000000a002"
const FABRIKAM_PROD = "00000000-0000-0000-0000-00000000b001"

/** The fake's service principal, by client secret, and its CI app, by federated token. */
const CLIENT_ID = "00000000-0000-0000-0000-0000000a9901"
const SECRET = "fake-azure-secret-0001"
const CI_CLIENT_ID = "00000000-0000-0000-0000-0000000a9902"
const FEDERATED_TOKEN = "fake-azure-federated-0001"

/** A secret the fake knows no login for. */
const WRONG_SECRET = "fake-azure-wrong-secret-7c2d"

/** The fake credential providers, for this launch only. */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** The card of who the block with id `id` signed in as: each term, then its value. */
const cardOf = (page: Page, id: string) =>
  blockOf(page, id).getByLabel("Signed in as").locator("dt, dd")

/** A target as the view names it. */
const named = (name: string, id: string) => `${name} (${id})`

/** A tenant in a list and on the card: its display name and domain, as the plugin names it. */
const CONTOSO_NAME = "Fake Contoso · fakecontoso.onmicrosoft.com"
const FABRIKAM_NAME = "Fake Fabrikam · fakefabrikam.onmicrosoft.com"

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

    // kitchen-sink: AzureAuth renders, its own title heading it, with no errors.
    await expect(sp.locator(".block-title")).toHaveText("Azure Authentication (Optional)")
    await expect(sp.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(sp.getByRole("alert")).toHaveCount(0)

    // A tab per sign-in method the provider describes, on the block's default, the tenant filled in.
    await expect(sp.getByRole("tab")).toHaveText(["Azure CLI", "Device Code", "Service Principal"])
    await expect(sp.getByRole("tab", { selected: true })).toHaveText("Service Principal")
    await expect(sp.getByLabel(/^Tenant ID/)).toHaveValue(CONTOSO)
    await expect(sp.getByLabel(/^Client Secret/)).toHaveAttribute("type", "password")
    await expect(sp.getByLabel(/^Federated Token/)).toHaveAttribute("type", "password")
    await expect(sp.getByLabel(/^Certificate \(PEM file path\)/)).toHaveAttribute("type", "text")
    await expect(sp.getByText(/^Give one of:/)).toHaveText(
      "Give one of: Client Secret, Certificate (PEM file path), Federated Token.",
    )

    // The deploy waits for the sign-in.
    const deploy = blockOf(page, "deploy")
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()

    // A secret the fake knows no login for: the alert says the engine's lastError.
    await sp.getByLabel(/^Client ID/).fill(CLIENT_ID)
    await sp.getByLabel(/^Client Secret/).fill(WRONG_SECRET)
    await sp.getByRole("button", { name: "Sign in" }).click()
    await expect(sp.getByRole("alert")).toContainText(
      "Not signed in: The token is not one the fake knows.",
    )
    // The tab, the client id and the tenant stay as the person left them; the secret goes.
    await expect(sp.getByRole("tab", { selected: true })).toHaveText("Service Principal")
    await expect(sp.getByLabel(/^Client ID/)).toHaveValue(CLIENT_ID)
    await expect(sp.getByLabel(/^Tenant ID/)).toHaveValue(CONTOSO)
    await expect(sp.getByLabel(/^Client Secret/)).toHaveValue("")

    // The secret comes with its tenant: the person chooses only the subscription, or none.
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

    // The run gets the sign-in through envFrom: its script exits 7 without a tenant.
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")

    // Signed out, a federated token signs in as the CI app, which lacks the Owner role sp requires.
    await sp.getByRole("button", { name: "Sign out" }).click()
    await expect(sp.getByRole("tab", { selected: true })).toHaveText("Service Principal")
    await sp.getByLabel(/^Client ID/).fill(CI_CLIENT_ID)
    await sp.getByLabel(/^Federated Token/).fill(FEDERATED_TOKEN)
    await sp.getByRole("button", { name: "Sign in" }).click()
    await expect(sp.getByRole("alert")).toHaveText(
      `The login lacks what the block requires: roles Owner at /subscriptions/${MANAGEMENT}.`,
    )

    // cli requires no role: on its Service Principal tab the token signs in, at tenant level.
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

    // No message the window's page got holds a secret; they hold the sign-ins and the error.
    const secrets = [WRONG_SECRET, SECRET, FEDERATED_TOKEN]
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
    expect(messages.some((message) => message.includes(CI_CLIENT_ID))).toBe(true)
    expect(messages.some((message) => message.includes("not one the fake knows"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, secrets).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), secrets)).toEqual([])

    // Nor is any in what main wrote to its output, or in a file the app left.
    await app.close()
    expect(secretsIn(output(), secrets)).toEqual([])
    expect(filesHolding(userDataDir, secrets)).toEqual([])
  })

  test("sign-in: Azure CLI asks for a tenant, then a subscription in it, and Device Code signs a guest in to the tenant it fills in", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await trust(page)
    const cli = blockOf(page, "cli")

    await expect(cli.getByRole("tab", { selected: true })).toHaveText("Azure CLI")
    await expect(cli.getByLabel(/^Tenant ID/)).toHaveValue("")
    await expect(cli.locator("label", { hasText: "Tenant ID" })).toContainText("(optional)")
    await cli.getByRole("button", { name: "Sign in with browser" }).click()

    const tenants = cli.getByRole("group", { name: "Choose the Tenant" })
    await expect(tenants.getByRole("button")).toHaveText([
      named(CONTOSO_NAME, CONTOSO),
      named(FABRIKAM_NAME, FABRIKAM),
    ])
    await tenants.getByRole("button", { name: named(CONTOSO_NAME, CONTOSO) }).click()
    // Only the subscriptions in the tenant it chose.
    const subscriptions = cli.getByRole("group", { name: "Choose the Subscription" })
    await expect(subscriptions.getByRole("button")).toHaveText([
      named("Fake Management", MANAGEMENT),
      named("Fake Workload", WORKLOAD),
      "None",
    ])
    await subscriptions.getByRole("button", { name: named("Fake Workload", WORKLOAD) }).click()
    await expect(cli.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "cli")).toHaveText([
      "signed in as",
      "fake-user@contoso.example",
      "tenant",
      named(CONTOSO_NAME, CONTOSO),
      "subscription",
      named("Fake Workload", WORKLOAD),
    ])

    // defaultTab and tenantId: the tab it opens on, its tenant filled in and pinned.
    const device = blockOf(page, "device")
    await expect(device.getByRole("tab", { selected: true })).toHaveText("Device Code")
    await expect(device.getByLabel(/^Tenant ID/)).toHaveValue(FABRIKAM)
    await device.getByRole("button", { name: "Get a device code" }).click()
    await device
      .getByRole("group", { name: "Choose the Subscription" })
      .getByRole("button", { name: named("Fake Fabrikam Production", FABRIKAM_PROD) })
      .click()
    await expect(device.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "device")).toHaveText([
      "signed in as",
      "fake-guest@contoso.example",
      "tenant",
      named(FABRIKAM_NAME, FABRIKAM),
      "subscription",
      named("Fake Fabrikam Production", FABRIKAM_PROD),
    ])

    // The other block is still signed out.
    await expect(blockOf(page, "sp").getByRole("tab", { selected: true })).toHaveText(
      "Service Principal",
    )
  })

  test("change: a signed-in block offers Change tenant, or Change subscription when it pins the tenant; the list marks what the block has, Cancel goes back, and the blocks that use the sign-in wait while it is open", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await trust(page)

    // cli pins nothing: Change tenant, then the subscriptions in the tenant it chooses.
    const cli = blockOf(page, "cli")
    await cli.getByRole("button", { name: "Sign in with browser" }).click()
    await cli
      .getByRole("group", { name: "Choose the Tenant" })
      .getByRole("button", { name: named(CONTOSO_NAME, CONTOSO) })
      .click()
    await cli
      .getByRole("group", { name: "Choose the Subscription" })
      .getByRole("button", { name: named("Fake Workload", WORKLOAD) })
      .click()
    await expect(cli.getByText("Signed in.")).toBeVisible()
    await expect(cli.locator(".block-actions").getByRole("button")).toHaveText([
      "Change tenant",
      "Sign out",
    ])
    const signedIn = [
      "signed in as",
      "fake-user@contoso.example",
      "tenant",
      named(CONTOSO_NAME, CONTOSO),
      "subscription",
      named("Fake Workload", WORKLOAD),
    ]
    await expect(cardOf(page, "cli")).toHaveText(signedIn)

    await cli.getByRole("button", { name: "Change tenant" }).click()
    const tenants = cli.getByRole("group", { name: "Choose the Tenant" })
    await expect(tenants.getByRole("button")).toHaveText([
      `${named(CONTOSO_NAME, CONTOSO)} current`,
      named(FABRIKAM_NAME, FABRIKAM),
    ])
    await expect(tenants.getByRole("button", { name: /Fake Contoso/ })).toHaveAttribute(
      "aria-current",
      "true",
    )
    // The block is still signed in as it was while it is asked, and Cancel goes back to it.
    await expect(cardOf(page, "cli")).toHaveText(signedIn)
    await cli.getByRole("button", { name: "Cancel" }).click()
    await expect(cli.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "cli")).toHaveText(signedIn)

    await cli.getByRole("button", { name: "Change tenant" }).click()
    await tenants.getByRole("button", { name: named(FABRIKAM_NAME, FABRIKAM) }).click()
    // The user's az login has no account in Fabrikam until they sign in to it: the list says so, with no empty list of subscriptions.
    await expect(cli.getByText(`${FABRIKAM_NAME} needs you to sign in again.`)).toBeVisible()
    await expect(
      cli.getByText("Sign in to Fake Fabrikam to use it: this sign-in holds no account there."),
    ).toBeVisible()
    await expect(cli.getByRole("group", { name: "Choose the Subscription" })).toHaveCount(0)
    await expect(cardOf(page, "cli")).toHaveText(signedIn)
    await cli.getByRole("button", { name: "Sign in to Fake Fabrikam" }).click()
    // Only the subscriptions in the tenant it changed to, none marked: the one it had is in the tenant it left.
    const subscriptions = cli.getByRole("group", { name: "Choose the Subscription" })
    await expect(subscriptions.getByRole("button")).toHaveText([
      named("Fake Fabrikam Production", FABRIKAM_PROD),
      "None",
    ])
    await subscriptions.getByRole("button", { name: /Fake Fabrikam Production/ }).click()
    await expect(cli.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "cli")).toHaveText([
      "signed in as",
      "fake-user@contoso.example",
      "tenant",
      named(FABRIKAM_NAME, FABRIKAM),
      "subscription",
      named("Fake Fabrikam Production", FABRIKAM_PROD),
    ])

    // sp pins the tenant: Change subscription. deploy takes sp's sign-in, so it waits while the list is open.
    const sp = blockOf(page, "sp")
    const deploy = blockOf(page, "deploy")
    await sp.getByLabel(/^Client ID/).fill(CLIENT_ID)
    await sp.getByLabel(/^Client Secret/).fill(SECRET)
    await sp.getByRole("button", { name: "Sign in" }).click()
    await sp
      .getByRole("group", { name: "Choose the Subscription" })
      .getByRole("button", { name: named("Fake Management", MANAGEMENT) })
      .click()
    await expect(sp.getByText("Signed in.")).toBeVisible()
    await expect(sp.locator(".block-actions").getByRole("button")).toHaveText([
      "Change subscription",
      "Sign out",
    ])
    await expect(deploy.getByRole("button", { name: "Run" })).toBeEnabled()

    await sp.getByRole("button", { name: "Change subscription" }).click()
    const choices = sp.getByRole("group", { name: "Choose the Subscription" })
    await expect(choices.getByRole("button")).toHaveText([
      `${named("Fake Management", MANAGEMENT)} current`,
      named("Fake Workload", WORKLOAD),
      "None",
    ])
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()
    await sp.getByRole("button", { name: "Cancel" }).click()
    await expect(sp.getByText("Signed in.")).toBeVisible()
    await expect(deploy.getByRole("button", { name: "Run" })).toBeEnabled()

    await sp.getByRole("button", { name: "Change subscription" }).click()
    await choices.getByRole("button", { name: named("Fake Workload", WORKLOAD) }).click()
    await expect(cardOf(page, "sp")).toHaveText([
      "signed in as",
      CLIENT_ID,
      "tenant",
      named(CONTOSO_NAME, CONTOSO),
      "subscription",
      named("Fake Workload", WORKLOAD),
    ])
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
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

    // The az login it found fits what it pins: signed in with no click, and each role listed.
    await expect(azure.getByText("Signed in.")).toBeVisible()
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText(named("Fake Contoso", CONTOSO))
    await expect(rows.nth(0)).toContainText("Ready")
    await expect(rows.nth(1)).toContainText("Pending: set by pick")
    await expect(rows.nth(1)).toContainText("Needed when creating subscriptions")

    // The step for the landing zone runs. The one for billing waits for the step that gives its tenant.
    await expect(blockOf(page, "landing").getByRole("button", { name: "Run" })).toBeEnabled()
    await expect(billing.getByRole("button", { name: "Run" })).toBeDisabled()
    await blockOf(page, "pick").getByRole("button", { name: "Run" }).click()

    // Fake Fabrikam wants MFA: the row says so and offers the sign-in, and the step names it.
    await expect(rows.nth(1)).toContainText(named("Fake Fabrikam", FABRIKAM))
    await expect(rows.nth(1)).toContainText("Needs MFA")
    await expect(billing.getByText("to reach the billing tenant, which needs MFA")).toBeVisible()
    await expect(billing.getByRole("button", { name: "Run" })).toBeDisabled()
    await azure.getByRole("button", { name: "Sign in to Fake Fabrikam" }).click()

    // Signed in to it, every row is asked again, and the step runs with its tenant's ID.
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
      env: { ...DEV_MODE, ARM_CLIENT_SECRET: SECRET },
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
    // It has no user to sign in again: no button for it, and the block says why.
    await expect(azure.getByRole("button", { name: /^Sign in to / })).toHaveCount(0)
    await expect(
      azure.getByText("A service principal can't sign in to another tenant here."),
    ).toBeVisible()
    // The step that needs the tenant waits for it, as it does for any sign-in that can't reach it.
    await expect(billing.getByRole("button", { name: "Run" })).toBeDisabled()
    await expect(billing.getByText("to reach the billing tenant")).toBeVisible()
  })

  test("detect: a login found in the az login waits to be confirmed, unless the block pins its tenant and subscription; one without a required role is gone past; a block source is waited for", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("detect")],
      env: { ...DEV_MODE, CI_ARM_CLIENT_SECRET: SECRET },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const azure = blockOf(page, "azure")

    // Nothing in ARM_CLIENT_SECRET: it finds the az login.
    await expect(azure.getByText("Found a login in the cli source. Use it?")).toBeVisible()
    await expect(cardOf(page, "azure")).toContainText(["fake-cli@contoso.example"])
    // ci pins the tenant and subscription the CI_ service principal reaches: no confirmation.
    await expect(blockOf(page, "ci").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "ci")).toContainText([CLIENT_ID])
    // owner goes past the az login, which lacks Owner, to the CI_ service principal.
    await expect(blockOf(page, "owner").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "owner")).toContainText([CLIENT_ID])

    await azure.getByRole("button", { name: "Use this login" }).click()
    await expect(azure.getByText("Signed in.")).toBeVisible()

    // created waits for create_sp, and takes the secret in its outputs once it has run.
    const created = blockOf(page, "created")
    await expect(created.getByText("Signed in.")).toHaveCount(0)
    await blockOf(page, "create_sp").getByRole("button", { name: "Run" }).click()
    await expect(created.getByText("Signed in.")).toBeVisible()

    const deploy = blockOf(page, "deploy")
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
  })

  test("values: the form's tenant fills the title, each tab's Tenant ID and the tenant it pins, each as of the form's latest Submit", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("values")],
      env: { ...DEV_MODE, ARM_CLIENT_SECRET: SECRET },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const azure = blockOf(page, "azure")
    const form = blockOf(page, "where")
    await expect(azure.locator(".block-title")).toHaveText(`Sign in to ${CONTOSO}`)
    // The secret in the environment reaches the form's tenant and subscription: no confirmation.
    await expect(azure.getByText("Signed in.")).toBeVisible()

    // Typed but not submitted, the form's values are not yet the block's.
    await form.getByRole("textbox", { name: "Tenant" }).fill(FABRIKAM)
    await form.getByRole("textbox", { name: "Subscription" }).fill(FABRIKAM_PROD)
    await expect(azure.locator(".block-title")).toHaveText(`Sign in to ${CONTOSO}`)
    await expect(azure.getByText("Signed in.")).toBeVisible()
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(azure.locator(".block-title")).toHaveText(`Sign in to ${FABRIKAM}`)

    // The service principal can't reach the new tenant, so the block starts over, signed out.
    await expect(azure.getByRole("tab", { selected: true })).toHaveText("Azure CLI")
    await expect(azure.getByLabel(/^Tenant ID/)).toHaveValue(FABRIKAM)
    await azure.getByRole("tab", { name: "Service Principal" }).click()
    await expect(azure.getByLabel(/^Tenant ID/)).toHaveValue(FABRIKAM)

    // The tenant and subscription it pins are the form's: Azure CLI selects them without asking.
    await azure.getByRole("tab", { name: "Azure CLI" }).click()
    await azure.getByRole("button", { name: "Sign in with browser" }).click()
    await expect(azure.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "azure")).toHaveText([
      "signed in as",
      "fake-user@contoso.example",
      "tenant",
      named(FABRIKAM_NAME, FABRIKAM),
      "subscription",
      named("Fake Fabrikam Production", FABRIKAM_PROD),
    ])
  })
})
