/**
 * Linked defaults in the window, end to end: the old app's
 * web/e2e/template-defaults.spec.ts on the rebuilt window, on the same
 * feature demo (testdata/feature-demos/template-defaults). A field that
 * holds a default that uses other values draws it as today's chips: its
 * text, and a chip for each value it uses, which shows what that comes to
 * and follows it as it changes, or names the block output it waits for
 * until that block has run, and links to that block. A chip takes a value
 * typed in its place, a waiting one by its pencil, which its own reset
 * takes out. Clear linked value empties the field for a
 * value of the person's own, and Reset links it again. A value typed with
 * `{{ }}` in it renders, and becomes a chip once the person leaves its box.
 * A default as written with no place to break wraps inside the form, and
 * shows on hover.
 *
 * Ruling 2c, the human's words (2026-12-02): "C. Today's behaviour in full
 * / Typed {{ }} renders as a template and becomes a chip, and linked
 * defaults get a chip for each part. - but also we should adopt the
 * previous styling for chips. The new one is inferior. Make it so
 * "waiting" chips link you to the block that it's waiting on"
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

/** The value a field that holds a template draws, its text and chips, named by the field's label. */
const linkedValue = (block: Locator, label: string) =>
  block.getByRole("group", { name: label, exact: true })

/** The lines a template's value draws: a list's items, or a map's entries. */
const linesOf = (value: Locator) => value.locator(":scope > div > div")

test.describe("Linked defaults in the window", () => {
  test("show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own", async ({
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
    await expect(serviceName.getByRole("button", { name: "App Name: web" })).toHaveAttribute(
      "data-state",
      "linked",
    )
    await expect(serviceName).toHaveAttribute("title", "{{ .AppName }}-service")
    await expect(naming.getByRole("textbox", { name: "Service Name" })).toHaveCount(0)

    // Queues' default as written wraps inside the form: what the field draws
    // ends inside the runbook's column, and the pane doesn't scroll sideways.
    const queues = linkedValue(naming, "Queues")
    await expect(linesOf(queues)).toHaveText(
      QUEUES.map((queue) => queue.replace("{{.AppName}}", "web")),
    )
    await expect(queues).toHaveAttribute("title", JSON.stringify(QUEUES))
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

    // Waiting on a script's output: the chip is yellow, names the output it
    // waits for, and goes to its block. A value typed in its place, by its
    // pencil, stands for it until its reset.
    const alias = linkedValue(page.locator("#runbook-block-account"), "Account Alias")
    await expect(alias).toHaveText("acme-create_account.account_id")
    const waiting = alias.getByRole("link", {
      name: "create_account.account_id: Waiting for create_account to run.",
    })
    const createAccount = page.locator("#runbook-block-create_account")
    // The account block at the foot of the pane puts Create Account below it.
    await page
      .locator("#runbook-block-account")
      .evaluate((frame) => frame.scrollIntoView({ block: "end" }))
    await expect(createAccount).not.toBeInViewport()
    await waiting.click()
    await expect(createAccount).toBeInViewport()
    await expect(createAccount).toBeFocused()
    // Enter on the chip goes there too.
    await waiting.focus()
    await expect(waiting).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(createAccount).toBeFocused()
    await alias
      .getByRole("button", { name: "Enter a value in place of create_account.account_id" })
      .click()
    const accountId = alias.getByLabel("Value for create_account.account_id")
    await expect(accountId).toBeFocused()
    await accountId.fill("111111111111")
    await accountId.press("Enter")
    await expect(accountId).toHaveValue("111111111111")
    await expect(accountId).toHaveAttribute("data-state", "entered")
    await alias.getByRole("button", { name: "Reset create_account.account_id" }).click()
    await expect(waiting).toBeVisible()
    // Then it shows the value once the block has run.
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

    // A value typed in place of Bucket Name's Project Name chip is what
    // Replica Bucket, linked to Bucket Name, comes to, until its reset.
    const resetBucket = template.getByRole("button", { name: "Reset Bucket Name to its default" })
    await expect(resetBucket).toHaveCount(0)
    await bucket.getByRole("button", { name: "Project Name: globex" }).click()
    const projectPart = bucket.getByLabel("Value for Project Name")
    await projectPart.fill("initech")
    await projectPart.press("Enter")
    await expect(projectPart).toHaveAttribute("data-state", "entered")
    await expect(replica).toHaveText("initech-state")
    await expect(resetBucket).toBeVisible()
    await bucket.getByRole("button", { name: "Reset Project Name" }).click()
    await expect(bucket.getByRole("button", { name: "Project Name: globex" })).toBeVisible()
    await expect(replica).toHaveText("globex-state")
    await expect(resetBucket).toHaveCount(0)

    // Cleared for a value of the person's own, Bucket Name resets to its
    // default, and Replica Bucket follows each.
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

  test("render a value typed with {{ }} in it, which becomes a chip once the person leaves its box, and a reader gets what it comes to", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)

    const naming = page.locator("#runbook-block-naming")
    const serviceName = linkedValue(naming, "Service Name")
    await serviceName.getByRole("button", { name: "Clear linked value" }).click()
    const box = naming.getByRole("textbox", { name: "Service Name" })
    await expect(box).toBeFocused()
    // A box while the person types in it, `{{ }}` and all.
    await box.fill("{{ .AppName | upper }}-svc")
    await expect(box).toHaveValue("{{ .AppName | upper }}-svc")
    await box.press("Tab")
    // Then a chip, for a string that calls a function, of what it comes to.
    await expect(serviceName).toHaveText("WEB-svc")
    await expect(
      serviceName.getByRole("button", { name: "Based on App Name: WEB-svc" }),
    ).toHaveAttribute("data-state", "linked")
    await expect(serviceName).toHaveAttribute("title", "{{ .AppName | upper }}-svc")
    await naming.getByRole("button", { name: "Submit" }).click()
    const preview = page.locator("#runbook-block-naming_preview").getByLabel("File text")
    await expect(preview).toContainText("Service name: WEB-svc")
  })
})
