/**
 * Linked defaults in the window, end to end: the old app's
 * web/e2e/template-defaults.spec.ts on the rebuilt window, on the same
 * feature demo (testdata/feature-demos/template-defaults). A field that
 * holds a default that uses other values shows what it comes to, follows
 * the values it uses as they change, and says which block it waits for
 * until that block has run. A default as written with no place to break
 * wraps inside the form. Clear linked value empties it for a value of the
 * person's own, and Reset links it again.
 *
 * What differs from the old spec: the rebuilt form draws a linked default as
 * one value, not as a chip for each value it uses (linkedValue.tsx), so
 * there is no chip to type a value in place of, nor its Reset. The default
 * as written shows below the value, where the old app showed each chip's
 * expression.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const DEMO = path.join(import.meta.dirname, "..", "testdata", "feature-demos", "template-defaults")

/** Queues' default as written: one line of JSON with no place to break, wider than the window. */
const QUEUES = ["orders", "payments", "invoices", "shipments", "refunds", "returns"].map(
  (kind) => `${kind}_{{.AppName}}`,
)

/** The value a field that holds its linked default shows, named by the field's label. */
const linkedValue = (block: Locator, label: string) =>
  block.getByRole("group", { name: label, exact: true })

test.describe("Linked defaults in the window", () => {
  test("show what they come to and what they wait for, follow the values they use, and clear for a value of the person's own", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)

    // In an Inputs block: Service Name follows App Name as it is typed. The
    // TemplateInline that reads the form shows its starting values until
    // the form is submitted (ruling H1), then the submitted ones.
    const naming = page.locator("#runbook-block-naming")
    const serviceName = linkedValue(naming, "Service Name")
    await expect(serviceName).toHaveText("web-service")
    await expect(naming.getByText("{{ .AppName }}-service", { exact: true })).toBeVisible()
    await expect(naming.getByRole("textbox", { name: "Service Name" })).toHaveCount(0)

    // Queues' default as written wraps inside the form: what the field draws
    // ends inside the runbook's column, and the pane doesn't scroll sideways.
    const queues = linkedValue(naming, "Queues")
    await expect(queues.locator("span")).toHaveText(
      QUEUES.map((queue) => queue.replace("{{.AppName}}", "web")),
    )
    await expect(naming.getByText(JSON.stringify(QUEUES), { exact: true })).toBeVisible()
    const fits = await naming.getByTestId("field-Queues").evaluate((field) => {
      const drawn = field.ownerDocument.createRange()
      drawn.selectNodeContents(field)
      const column = field.closest(".runbook-body")?.getBoundingClientRect()
      const pane = field.closest(".app-main")
      return {
        within: column !== undefined && drawn.getBoundingClientRect().right <= column.right + 0.5,
        scrolls: pane === null || pane.scrollWidth > pane.clientWidth,
      }
    })
    expect(fits).toEqual({ within: true, scrolls: false })
    const preview = page
      .locator("#runbook-block-naming_preview")
      .getByLabel("File text", { exact: true })
    await expect(preview).toContainText("Service name: web-service")
    await naming.getByRole("textbox", { name: "App Name" }).fill("api")
    await expect(serviceName).toHaveText("api-service")
    await expect(preview).toContainText("Service name: web-service")
    await naming.getByRole("button", { name: "Submit" }).click()
    await expect(preview).toContainText("Service name: api-service")

    // Waiting on a script's output: the field says which block it waits
    // for, then shows the value once the block has run.
    const alias = linkedValue(page.locator("#runbook-block-account"), "Account Alias")
    await expect(alias).toHaveText(
      "Waits for create_account to run: the default reads its output account_id.",
    )
    const createAccount = page.locator("#runbook-block-create_account")
    await createAccount.getByRole("button", { name: "Run" }).click()
    await expect(createAccount.locator(".block-status")).toHaveText("Done")
    await expect(alias).toHaveText("acme-123456789012")

    // In a Template: Bucket Name is the project's name with -state, Replica
    // Bucket follows Bucket Name, Instance Size follows Environment, and a
    // list's item and a map's key and value follow the project's name.
    const template = page.locator("#runbook-block-linked_defaults")
    const bucket = linkedValue(template, "Bucket Name")
    const replica = linkedValue(template, "Replica Bucket")
    const size = linkedValue(template, "Instance Size")
    const repositories = linkedValue(template, "Catalog Repositories")
    const tags = linkedValue(template, "Default Tags")
    await expect(bucket).toHaveText("acme-state")
    await expect(replica).toHaveText("acme-state")
    await expect(size).toHaveText("small")
    await expect(repositories).toContainText("github.com/acme/modules")
    await expect(tags).toContainText("acme:Team: DevOps")
    await expect(tags).toContainText("Environment: dev")

    await template.getByRole("textbox", { name: /^Project Name/ }).fill("globex")
    await expect(bucket).toHaveText("globex-state")
    await expect(replica).toHaveText("globex-state")
    await expect(repositories).toContainText("github.com/globex/modules")
    await expect(tags).toContainText("globex:Team: DevOps")
    await template.getByRole("combobox", { name: "Environment" }).selectOption("prod")
    await expect(size).toHaveText("large")
    await expect(tags).toContainText("Environment: prod")

    // Cleared for a value of the person's own, Bucket Name resets to its
    // default, and Replica Bucket follows each.
    const resetBucket = template.getByRole("button", { name: "Reset Bucket Name to its default" })
    await expect(resetBucket).toHaveCount(0)
    await bucket.getByRole("button", { name: "Clear linked value" }).click()
    const bucketBox = template.getByRole("textbox", { name: "Bucket Name" })
    await expect(bucketBox).toHaveValue("")
    await expect(bucketBox).toBeFocused()
    await bucketBox.fill("my-bucket")
    await expect(replica).toHaveText("my-bucket")
    await resetBucket.click()
    await expect(bucket).toHaveText("globex-state")
    await expect(replica).toHaveText("globex-state")
    await expect(resetBucket).toHaveCount(0)
    await expect(bucketBox).toHaveCount(0)
  })
})
