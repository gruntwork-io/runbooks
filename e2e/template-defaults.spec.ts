import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const DEMO = path.join(import.meta.dirname, "..", "testdata", "feature-demos", "template-defaults")

const QUEUES = ["orders", "payments", "invoices", "shipments", "refunds", "returns"].map(
  (kind) => `${kind}_{{.AppName}}`,
)

const linkedValue = (block: Locator, label: string) =>
  block.getByRole("group", { name: label, exact: true })

const linesOf = (value: Locator) => value.locator(":scope > div > div")

test.describe("Linked defaults in the window", () => {
  test("show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)

    const naming = page.locator("#runbook-block-naming")
    const serviceName = linkedValue(naming, "Service Name")
    await expect(serviceName).toHaveText("web-service")
    await expect(serviceName.getByRole("button", { name: "App Name: web" })).toHaveAttribute(
      "data-state",
      "linked",
    )
    await expect(serviceName).toHaveAttribute("title", "{{ .AppName }}-service")
    await expect(naming.getByRole("textbox", { name: "Service Name" })).toHaveCount(0)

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

    const alias = linkedValue(page.locator("#runbook-block-account"), "Account Alias")
    await expect(alias).toHaveText("acme-create_account.account_id")
    const waiting = alias.getByRole("link", {
      name: "create_account.account_id: Waiting for create_account to run.",
    })
    const createAccount = page.locator("#runbook-block-create_account")
    await page
      .locator("#runbook-block-account")
      .evaluate((frame) => frame.scrollIntoView({ block: "end" }))
    await expect(createAccount).not.toBeInViewport()
    await waiting.click()
    await expect(createAccount).toBeInViewport()
    await expect(createAccount).toBeFocused()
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
    await expect(accountId).toHaveAttribute("type", "password")
    await expect(accountId).toHaveValue("")
    await expect(accountId).toHaveAttribute("data-state", "entered")
    await alias.getByRole("button", { name: "Reset create_account.account_id" }).click()
    await expect(waiting).toBeVisible()
    await createAccount.getByRole("button", { name: "Run" }).click()
    await expect(createAccount.locator(".block-status")).toHaveText("Done")
    await expect(alias).toHaveText("acme-123456789012")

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
    await box.fill("{{ .AppName | upper }}-svc")
    await expect(box).toHaveValue("{{ .AppName | upper }}-svc")
    await box.press("Tab")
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
