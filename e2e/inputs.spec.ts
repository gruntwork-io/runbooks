/**
 * Inputs in the window, end to end: each of Inputs' test runbooks
 * (blocks/inputs/testdata) opened in place and trusted through the trust
 * prompt, then run in the window as its runbook_test.yml runs it: the
 * values typed into the forms' fields, each form submitted, and the blocks
 * that read them run, with each block's status and outputs as the window
 * shows them. The old app's Inputs checks (kitchen-sink, demo3, next-app and
 * homepage-demo) run on these runbooks.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { expect, expectCleanRunbook, renewing, test, trust } from "./fixtures.ts"
import { secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "inputs", "testdata", name)
/** A runbook of the e2e suite's own (e2e/runbooks). */
const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/** Runs a task block and waits for it to be done. */
async function run(block: Locator) {
  await block.getByRole("button", { name: "Run" }).click()
  await expect(block).toHaveAttribute("data-status", "Done")
  await expect(block).toHaveAttribute("data-outcome", "success")
}

/** The outputs a task block shows, by name, in the order shown. */
async function expectOutputs(block: Locator, outputs: Readonly<Record<string, string>>) {
  await expect(block.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(
    Object.keys(outputs),
  )
  await expect(block.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText(
    Object.values(outputs),
  )
}

/**
 * Records what the page's Content-Security-Policy refuses from now on, as
 * the directive and what it blocked, and returns a reader of it.
 */
async function watchPolicy(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const refused: string[] = []
    Object.assign(globalThis, { refusedByPolicy: refused })
    document.addEventListener("securitypolicyviolation", (event) => {
      refused.push(`${event.effectiveDirective} ${event.blockedURI}`)
    })
  })
  return () => page.evaluate(() => [...(Reflect.get(globalThis, "refusedByPolicy") as string[])])
}

/** The blocks a blocked block waits for, each with what it waits for that block to do. */
async function expectWaitingFor(block: Locator, waiting: ReadonlyArray<string>) {
  await expect(block.locator(".block-blockers").getByRole("listitem")).toHaveText([...waiting])
}

test.describe("Inputs in the window", () => {
  test("end-to-end: the form in its order, Name's required error once the person leaves it, a Submit Name holds sends nothing, then Submit; deploy reads it, greet its own form", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const config = page.locator("#runbook-block-config")
    const deploy = page.locator("#runbook-block-deploy")
    const greet = page.locator("#runbook-block-greet")
    await trust(page)

    // Name's `order` is lowest, so it comes first.
    await expect(config.locator(".form-label")).toHaveText(["Name*", "Region", "Count"])
    await expect(config.getByRole("combobox", { name: "Region" })).toHaveValue("us-east-1")
    await expect(config.getByRole("spinbutton", { name: "Count" })).toHaveValue("2")
    // Name's required error shows once the person leaves the field, as today's.
    await expect(config).toHaveAttribute("data-status", "NeedsInput")
    await expect(config.getByTestId("field-Name").locator(".form-error")).toHaveCount(0)
    await config.getByRole("textbox", { name: "Name" }).focus()
    await config.getByRole("textbox", { name: "Name" }).blur()
    await expect(config.getByTestId("field-Name").locator(".form-error")).toHaveText(
      "Name is required",
    )
    // Submit stays on while only Name holds it, as today's Generate: a press submits nothing, and
    // says how many errors there are.
    await config.getByRole("button", { name: "Submit" }).click()
    await expect(config.getByRole("alert")).toHaveText(
      "There is 1 validation error above. Please fix it before generating.",
    )
    await expect(config).toHaveAttribute("data-status", "NeedsInput")
    await expectWaitingFor(deploy, ["Name in config"])
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()

    await config.getByRole("textbox", { name: "Name" }).fill("web")
    await config.getByRole("combobox", { name: "Region" }).selectOption("eu-west-1")
    await expect(config.locator(".form-error")).toHaveCount(0)
    await expect(config.getByRole("alert")).toHaveCount(0)
    await expect(config).toHaveAttribute("data-status", "Idle")
    await config.getByRole("button", { name: "Submit" }).click()
    await expect(config).toHaveAttribute("data-status", "Done")
    await expect(config).toHaveAttribute("data-outcome", "success")
    // A submitted form offers Submit again, and Undo Submit.
    await expect(config.locator(".block-actions").getByRole("button")).toHaveText([
      "Submit",
      "Undo Submit",
    ])

    await expect(deploy).toHaveAttribute("data-status", "Idle")
    await run(deploy)
    await expectOutputs(deploy, { seen: "web/eu-west-1/2" })

    // greet's own form draws inside it, with its default and no Submit.
    const who = greet.getByRole("region", { name: "<Inputs> block" })
    await expect(who.getByRole("textbox", { name: "Who" })).toHaveValue("world")
    await expect(greet.getByRole("button", { name: "Submit" })).toHaveCount(0)
    await run(greet)
    await expectOutputs(greet, { said: "hello world" })
  })

  test("rules: a Submit pressed straight from a field that turns invalid takes the press, and its error is not what moves the button out from under it", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("rules")] })
    await expectCleanRunbook(page)
    await trust(page)
    const account = page.locator("#runbook-block-account")
    const submit = account.getByRole("button", { name: "Submit" })
    // Typed into a text box, and the box still focused: the press is what leaves it. Its error
    // shows from then, which must not move Submit between the mouse's down and up.
    await account.getByRole("textbox", { name: "Storage Account" }).fill("ab")
    await submit.click()
    await expect(account.getByRole("alert")).toHaveText(
      "There is 1 validation error above. Please fix it before generating.",
    )
    await expect(account).toHaveAttribute("data-status", "NeedsInput")
    // The same from a list, whose entries the last Add left focus on: four, where three is most.
    await account.getByRole("textbox", { name: "Storage Account" }).fill("myaccount01")
    const tags = account.getByTestId("field-Tags")
    for (const tag of ["a", "b", "c", "d"]) {
      await tags.locator('input[type="text"]').fill(tag)
      await tags.getByRole("button", { name: "Add", exact: true }).click()
    }
    await submit.click()
    await expect(account.getByRole("alert")).toHaveText(
      "There is 1 validation error above. Please fix it before generating.",
    )
  })

  test("rules: a field's error shows once the keyboard leaves it for Submit, as for any other control", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("rules")] })
    await expectCleanRunbook(page)
    await trust(page)
    const account = page.locator("#runbook-block-account")
    await account.getByRole("textbox", { name: "Storage Account" }).fill("ab")
    await expect(account.locator(".form-error")).toHaveCount(0)
    // Focus, not a press: only a press by the pointer holds the error back.
    await account.getByRole("button", { name: "Submit" }).focus()
    await expect(account.getByTestId("field-StorageAccount").locator(".form-error")).toHaveText(
      "Must be 3 to 24 characters long",
    )
    await expect(account.getByRole("alert")).toHaveCount(0)
  })

  test("end-to-end: every keystroke typed fast is kept, and a reader gets all of it", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    const config = page.locator("#runbook-block-config")
    const deploy = page.locator("#runbook-block-deploy")
    await trust(page)

    const name = config.getByRole("textbox", { name: "Name" })
    const typed = "web-frontend-in-eu-west-1-for-the-payments-team-0123456789"
    await name.pressSequentially(typed.slice(0, 1))
    const submit = config.getByRole("button", { name: "Submit" })
    await expect(submit).toBeVisible()
    // The rest with no delay between keys, then Submit at once, while the engine may still be answering them.
    await name.pressSequentially(typed.slice(1))
    await submit.click()
    await expect(name).toHaveValue(typed)
    await expect(config).toHaveAttribute("data-status", "Done")
    await expect(config).toHaveAttribute("data-outcome", "success")

    await run(deploy)
    await expectOutputs(deploy, { seen: `${typed}/us-east-1/2` })
  })

  test("path: forms read from a folder's boilerplate.yaml and from a file", async ({ launch }) => {
    const { page } = await launch({ args: [testdata("path")] })
    await expectCleanRunbook(page)
    const network = page.locator("#runbook-block-network")
    const tags = page.locator("#runbook-block-tags")
    const describe = page.locator("#runbook-block-describe")
    await trust(page)

    await expect(network.getByRole("textbox", { name: "Cidr Block" })).toHaveValue("10.0.0.0/16")
    await expect(network.locator(".form-description")).toHaveText("The VPC's CIDR block")
    await expect(tags.locator(".form-description")).toHaveText("Who owns what this makes")
    await expectWaitingFor(describe, ["Owner in tags"])

    await network.getByRole("button", { name: "Submit" }).click()
    await expect(network).toHaveAttribute("data-status", "Done")
    await expect(network).toHaveAttribute("data-outcome", "success")
    await tags.getByRole("textbox", { name: "Owner" }).fill("platform")
    await tags.getByRole("button", { name: "Submit" }).click()
    await expect(tags).toHaveAttribute("data-status", "Done")
    await expect(tags).toHaveAttribute("data-outcome", "success")

    await run(describe)
    await expectOutputs(describe, { summary: "platform:10.0.0.0/16" })
  })

  test("prefilled: the runbook's values over a shared file's defaults, a locked field read-only and marked locked", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("prefilled")] })
    await expectCleanRunbook(page)
    const settings = page.locator("#runbook-block-settings")
    const show = page.locator("#runbook-block-show")
    await trust(page)

    await expect(settings.getByRole("textbox", { name: "Region" })).toHaveValue("eu-west-1")
    const environment = settings.getByRole("combobox", { name: "Environment (locked)" })
    await expect(environment).toHaveValue("production")
    await expect(environment).toBeDisabled()

    await settings.getByRole("button", { name: "Submit" }).click()
    await expect(settings).toHaveAttribute("data-status", "Done")
    await expect(settings).toHaveAttribute("data-outcome", "success")
    await run(show)
    await expectOutputs(show, { where: "production@eu-west-1" })
  })

  test("prefilled: a reader gets the form's starting values until its first Submit, then each change as it is typed", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("prefilled")] })
    const settings = page.locator("#runbook-block-settings")
    const show = page.locator("#runbook-block-show")
    const region = settings.getByRole("textbox", { name: "Region" })
    await trust(page)

    // The typed value renews show's next run, though it still reads eu-west-1.
    await renewing(show, () => region.fill("ap-south-1"))
    await run(show)
    await expectOutputs(show, { where: "production@eu-west-1" })

    await settings.getByRole("button", { name: "Submit" }).click()
    await expect(settings).toHaveAttribute("data-status", "Done")
    await expect(settings).toHaveAttribute("data-outcome", "success")
    await run(show)
    await expectOutputs(show, { where: "production@ap-south-1" })

    await region.fill("us-west-2")
    await expect(show.getByRole("region", { name: "Environment variables" })).toContainText(
      "us-west-2",
    )
    await run(show)
    await expectOutputs(show, { where: "production@us-west-2" })
  })

  test("all-types: a control for each type, with its default and description; an empty map says it has no entries; the sensitive field is a password box", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("all-types")] })
    await expectCleanRunbook(page)
    const form = page.locator("#runbook-block-all_types")
    const show = page.locator("#runbook-block-show")
    const field = (name: string) => form.getByTestId(`field-${name}`)
    await trust(page)

    await expect(form.locator(".form-description")).toHaveText([
      "A plain string with a default",
      "This field is required",
      "Must be a valid email address",
      "An integer input",
      "A decimal input",
      "A boolean toggle",
      "Pick an environment",
      "A dynamic list of items",
      "Pick any regions",
      "A key-value map",
      "A sensitive password field",
    ])
    await expect(form.getByRole("textbox", { name: "Plain String" })).toHaveValue("hello world")
    await expect(form.getByRole("textbox", { name: "Required String" })).toHaveValue("")
    await expect(form.getByRole("textbox", { name: "Email Field" })).toHaveValue("user@example.com")
    await expect(form.getByRole("spinbutton", { name: "Int Field" })).toHaveValue("42")
    await expect(form.getByRole("spinbutton", { name: "Float Field" })).toHaveValue("0.5")
    await expect(form.getByRole("checkbox", { name: "Bool Field" })).toBeChecked()
    await expect(form.getByRole("combobox", { name: "Enum Field" })).toHaveValue("dev")
    await expect(field("list_field").getByRole("listitem")).toHaveCount(0)
    // An options list is a picker, then a chip for each chosen option.
    const choices = form.getByRole("group", { name: "Choices Field" })
    await expect(choices.getByRole("combobox", { name: "Choices Field" })).toHaveText("1 selected")
    // Each chip is its option and an X that removes it, the X named for what it removes.
    await expect(choices.getByRole("listitem")).toHaveText(["us-east-1"])
    await expect(choices.getByRole("listitem").getByRole("button")).toHaveAccessibleName(
      "Remove us-east-1",
    )
    await expect(field("map_field").getByRole("listitem")).toHaveCount(0)
    // An empty map says it has no entries yet; an empty list, as today, says nothing.
    await expect(
      field("map_field").getByText("No entries added yet.", { exact: false }),
    ).toHaveText("No entries added yet. Add key-value pairs above to get started.")
    await expect(
      field("list_field").getByText("No entries added yet.", { exact: false }),
    ).toHaveCount(0)

    // The sensitive field holds its default, which the window never shows, and has no Show toggle.
    const secret = form.getByRole("textbox", { name: "Secret Field" })
    await expect(secret).toHaveAttribute("type", "password")
    await expect(secret).toHaveValue("")
    await expect(secret).toHaveAttribute("placeholder", "Hidden: it is sensitive.")
    await expect(field("secret_field").getByRole("button")).toHaveCount(0)

    await expect(form).toHaveAttribute("data-status", "NeedsInput")
    await expectWaitingFor(show, ["Required String in all_types"])
  })

  test("all-types: a changed field's Reset shows beside its label, moves nothing, and puts the default back", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("all-types")] })
    const form = page.locator("#runbook-block-all_types")
    const plain = form.getByTestId("field-plain_string")
    const box = plain.getByRole("textbox", { name: "Plain String" })
    const reset = plain.getByRole("button", { name: "Reset Plain String to its default" })
    const below = form.getByTestId("field-required_string")
    await trust(page)

    await expect(reset).toHaveCount(0)
    const before = { box: await box.boundingBox(), below: await below.boundingBox() }
    await box.fill("goodbye")
    await expect(reset).toBeVisible()
    // In the label's row, above the box, and neither the box nor the field below it moved.
    const [label, shown] = [await plain.locator("label").boundingBox(), await reset.boundingBox()]
    if (label === null || shown === null || before.box === null) throw new Error("no box")
    expect(shown.x).toBeGreaterThan(label.x + label.width - 1)
    expect(shown.y + shown.height).toBeLessThanOrEqual(before.box.y)
    expect(await box.boundingBox()).toEqual(before.box)
    expect(await below.boundingBox()).toEqual(before.below)

    await reset.click()
    await expect(box).toHaveValue("hello world")
    await expect(reset).toHaveCount(0)
  })

  test("all-types: a value entered in each control, each list and map counting its entries, then Submit; show reads each", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("all-types")] })
    const form = page.locator("#runbook-block-all_types")
    const show = page.locator("#runbook-block-show")
    const field = (name: string) => form.getByTestId(`field-${name}`)
    await trust(page)

    await form.getByRole("textbox", { name: "Required String" }).fill("given")
    const email = form.getByRole("textbox", { name: "Email Field" })
    await email.fill("not an address")
    // Its rule's error shows once the person leaves the field, as today's.
    await expect(field("email_field").locator(".form-error")).toHaveCount(0)
    await email.blur()
    await expect(field("email_field").locator(".form-error")).toBeVisible()
    await email.fill("ops@example.com")
    await expect(field("email_field").locator(".form-error")).toHaveCount(0)
    await form.getByRole("spinbutton", { name: "Int Field" }).fill("7")
    await form.getByRole("spinbutton", { name: "Float Field" }).fill("2.25")
    await form.getByRole("checkbox", { name: "Bool Field" }).uncheck()
    await form.getByRole("combobox", { name: "Enum Field" }).selectOption("prod")

    const list = field("list_field")
    await list.getByRole("textbox").fill("a")
    await list.getByRole("textbox").press("Enter")
    await list.getByRole("textbox").fill("b")
    await list.getByRole("button", { name: "Add" }).click()
    await expect(list.getByRole("listitem").locator("span")).toHaveText(["a", "b"])
    await expect(list.getByText(/^\d+ entr/)).toHaveText("2 entries")
    // What is chosen keeps the options' order, not the order chosen in the popover.
    const choices = form.getByRole("group", { name: "Choices Field" })
    await choices.getByRole("combobox", { name: "Choices Field" }).click()
    const options = page.getByRole("dialog", { name: "Choices Field" })
    await options.getByRole("option", { name: "ap-south-1" }).click()
    await options.getByRole("option", { name: "eu-west-1" }).click()
    await page.keyboard.press("Escape")
    await expect(choices.getByRole("listitem")).toHaveText(["us-east-1", "eu-west-1", "ap-south-1"])
    await expect(choices.getByRole("listitem").getByRole("button")).toHaveCount(3)
    const map = field("map_field")
    await map.getByRole("textbox", { name: "Map Field" }).fill("team")
    await map.getByRole("textbox", { name: "Value" }).fill("platform")
    await map.getByRole("button", { name: "Add" }).click()
    await expect(map.getByText(/^\d+ entr/)).toHaveText("1 entry")
    await expect(map.getByText("No entries added yet.", { exact: false })).toHaveCount(0)
    // The entry sits right under the count, as wide: no list indent or paragraph gap from the runbook's text.
    const [count, entry] = [
      await map.getByText("1 entry").boundingBox(),
      await map.getByRole("listitem").boundingBox(),
    ]
    if (count === null || entry === null) throw new Error("no box")
    expect([entry.x, entry.y, entry.width]).toEqual([count.x, count.y + count.height, count.width])
    await form.getByRole("textbox", { name: "Secret Field" }).fill("hunter22")

    await form.getByRole("button", { name: "Submit" }).click()
    await expect(form).toHaveAttribute("data-status", "Done")
    await expect(form).toHaveAttribute("data-outcome", "success")
    await run(show)
    await expectOutputs(show, {
      plain: "hello world",
      required: "given",
      email: "ops@example.com",
      int: "7",
      float: "2.25",
      bool: "false",
      enum: "prod",
      list: '["a","b"]',
      choices: '["us-east-1","eu-west-1","ap-south-1"]',
      map: '{"team":"platform"}',
      secret_length: "8",
    })
  })

  test("sensitive number: an unfinished one typed in its password box is nothing yet, not an error; once typed it is the number", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("sensitive-number")] })
    await expectCleanRunbook(page)
    const form = page.locator("#runbook-block-secrets")
    const show = page.locator("#runbook-block-show")
    const pin = form.getByRole("textbox", { name: "Pin" })
    const note = form.getByTestId("field-note")
    await trust(page)

    await pin.pressSequentially("-")
    // The engine reads changes in order: once it has read the note's, it has read the pin's.
    await note.getByRole("textbox", { name: "Note" }).fill("second")
    await expect(note.getByRole("button", { name: "Reset Note to its default" })).toBeVisible()
    await expect(form.getByTestId("field-pin").locator(".form-error")).toHaveCount(0)

    // Focused again, the box has its caret at the start: "5" goes after the "-".
    await pin.focus()
    await pin.evaluate((box: HTMLInputElement) => {
      box.setSelectionRange(box.value.length, box.value.length)
    })
    await page.keyboard.type("5")
    await expect(pin).toHaveValue("-5")
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(form).toHaveAttribute("data-status", "Done")
    await expect(form).toHaveAttribute("data-outcome", "success")
    await run(show)
    await expectOutputs(show, { pin_plus_one: "-4" })
  })

  test("all-types: an options list's popover draws in the window, searches, chooses by keyboard, and the CSP refuses nothing", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("all-types")] })
    const form = page.locator("#runbook-block-all_types")
    const choices = form.getByRole("group", { name: "Choices Field" })
    const picker = choices.getByRole("combobox", { name: "Choices Field" })
    const options = page.getByRole("dialog", { name: "Choices Field" })
    const search = options.getByRole("combobox", { name: "Search Choices Field" })
    await trust(page)
    const refused = await watchPolicy(page)

    await picker.focus()
    const at = await picker.boundingBox()
    await page.keyboard.press("Enter")
    await expect(search).toBeFocused()
    await expect(search).toHaveAttribute("placeholder", "Search options...")
    await expect(options.getByRole("option")).toHaveText(["✓us-east-1", "eu-west-1", "ap-south-1"])
    // Opening it added nothing the CSP refuses: a modal popover's scroll lock adds a <style>.
    expect(await refused()).toEqual([])
    // Drawn with the page's stylesheet, whole in the window, and beside the picker, not over it.
    // Its white is the theme's popover colour (packages/ui/src/theme.css), which the browser gives as oklch.
    await expect(options).toHaveCSS("background-color", "oklch(1 0 0)")
    const drawn = await options.boundingBox()
    const height = await page.evaluate(() => innerHeight)
    if (at === null || drawn === null) throw new Error("no box")
    // At the picker's start. Radix puts it on whole device pixels: on a 1x
    // screen a picker at x 265.5 puts it at 266.
    const pixel = await page.evaluate(() => 1 / devicePixelRatio)
    expect(Math.abs(drawn.x - at.x)).toBeLessThanOrEqual(pixel / 2)
    expect(drawn.y >= at.y + at.height || drawn.y + drawn.height <= at.y).toBe(true)
    expect(drawn.y).toBeGreaterThanOrEqual(0)
    expect(drawn.y + drawn.height).toBeLessThanOrEqual(height)

    await search.fill("west")
    await expect(options.getByRole("option")).toHaveText(["eu-west-1"])
    await search.fill("nowhere")
    await expect(options).toContainText("No match found.")
    await search.fill("")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
    await expect(options.getByRole("option", { name: "eu-west-1" })).toHaveAttribute(
      "aria-checked",
      "true",
    )
    await page.keyboard.press("Escape")
    await expect(options).toHaveCount(0)
    await expect(picker).toBeFocused()
    await expect(picker).toHaveText("2 selected")
    await choices.getByRole("button", { name: "Remove us-east-1" }).click()
    await expect(choices.getByRole("listitem")).toHaveText(["eu-west-1"])
    await expect(choices.getByRole("listitem").getByRole("button")).toHaveAccessibleName(
      "Remove eu-west-1",
    )
    expect(await refused()).toEqual([])
  })

  test("merge: a reader of two forms gets the later form's value for a field both have", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("merge")] })
    await expectCleanRunbook(page)
    const defaults = page.locator("#runbook-block-defaults")
    const overrides = page.locator("#runbook-block-overrides")
    const merged = page.locator("#runbook-block-merged")
    await trust(page)

    await expect(defaults.getByRole("textbox", { name: "Color" })).toHaveValue("blue")
    await expect(overrides.getByRole("textbox", { name: "Size" })).toHaveValue("large")
    await defaults.getByRole("textbox", { name: "Size" }).fill("small")
    await defaults.getByRole("button", { name: "Submit" }).click()
    await expect(defaults).toHaveAttribute("data-status", "Done")
    await expect(defaults).toHaveAttribute("data-outcome", "success")
    await overrides.getByRole("button", { name: "Submit" }).click()
    await expect(overrides).toHaveAttribute("data-status", "Done")
    await expect(overrides).toHaveAttribute("data-outcome", "success")

    await run(merged)
    await expectOutputs(merged, { picked: "blue/large" })
  })

  test("embedded: a Command waits for its own form's required field, then runs with it and the defaults", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("embedded")] })
    await expectCleanRunbook(page)
    const createRepo = page.locator("#runbook-block-create_repo")
    const scaffold = page.locator("#runbook-block-scaffold")
    await trust(page)

    const org = createRepo.getByRole("textbox", { name: "GitHub Org Name" })
    await expect(org).toHaveValue("")
    await expect(createRepo.getByRole("textbox", { name: "Repo Name" })).toHaveValue("my-next-app")
    await expectWaitingFor(createRepo, ["GitHub Org Name in repo_inputs"])
    await expect(createRepo.getByRole("button", { name: "Run" })).toBeDisabled()
    await org.fill("acme")
    await run(createRepo)
    await expectOutputs(createRepo, { repo: "acme/my-next-app" })

    await expect(scaffold.getByRole("combobox", { name: "Language" })).toHaveValue("TypeScript")
    await expect(scaffold.getByRole("combobox", { name: "Use Tailwind" })).toHaveValue("Yes")
    await expect(scaffold.getByRole("combobox", { name: "Bundler" })).toHaveValue("Turbopack")
    await expect(scaffold.getByRole("textbox", { name: "Import Alias" })).toHaveValue("@/*")
    await expect(scaffold.getByRole("button", { name: "Submit" })).toHaveCount(0)
    await run(scaffold)
    await expectOutputs(scaffold, { options: "TypeScript Yes Turbopack @/*" })
  })

  test("derived-secrets: no value a secret reads shows, directly, through a function, as one part of several, from an output, or typed over a part", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("derived-secrets")] })
    await expectCleanRunbook(page)
    const derived = page.locator("#runbook-block-derived")
    // Token's default, what functions make of it, mint's output, and a value typed over a part.
    const secrets = [
      "tok-SECRET-1",
      "TOK-SECRET-1",
      "out-SECRET-3",
      "OUT-SECRET-3",
      "TYPED-SECRET-2",
    ]
    const shown = async () =>
      secretsIn(
        [
          await page.content(),
          ...(await page
            .locator("input, textarea")
            .evaluateAll((boxes) => boxes.map((box) => (box as HTMLInputElement).value))),
        ].join("\n"),
        secrets,
      )
    await trust(page)
    await run(page.locator("#runbook-block-mint"))
    // Out and OutFn read mint's key: once mint has run, no part waits.
    await expect(derived.locator('[data-state="waiting"]')).toHaveCount(0)
    expect(await shown()).toEqual([])

    // Over's Token typed over, in a password box that starts empty.
    const over = derived.getByRole("group", { name: "Over", exact: true })
    await over.getByRole("button", { name: "Token: The value of Token." }).click()
    const typing = over.locator("input")
    await expect(typing).toBeFocused()
    await expect(typing).toHaveAttribute("type", "password")
    await expect(typing).toHaveValue("")
    await typing.fill("TYPED-SECRET-2")
    await typing.press("Enter")
    await expect(typing).toHaveAttribute("data-state", "entered")
    await expect(typing).toHaveValue("")
    expect(await shown()).toEqual([])

    await derived.getByRole("button", { name: "Submit" }).click()
    await run(page.locator("#runbook-block-use"))
    expect(await shown()).toEqual([])
  })
})
