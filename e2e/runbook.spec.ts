/**
 * A runbook given on the command line, as the window shows it: its markdown
 * walked, each block in its frame, a misconfigured block's errors, the
 * author's markup as data, its body in a box its styles can't escape, every
 * block within reach whatever its markup does around it, and one nested as
 * deep as a runbook may be, or deeper.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 * Each test launches it through the shared fixture (fixtures.ts), with a
 * runbook from e2e/runbooks/.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, runbookHeading, test, trust } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/**
 * The parser's MAX_NESTING (packages/core/src/document/mdx.ts), which a spec
 * can't import. The test of a runbook nested deeper reads it in main's
 * message, so it fails when the two differ.
 */
const MAX_NESTING = 100

/** `text` inside `quotes` blockquotes. */
const quoted = (quotes: number, text: string) => `${"> ".repeat(quotes)}${text}\n`

test.describe("a runbook given on the command line", () => {
  test("shows its name in the title bar, headings, a list, a code block, a link and a block's frame", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
    await expect(runbookHeading(page, "Set up the network")).toBeVisible()
    // The body's list: the trust prompt above it lists the Command.
    await expect(page.locator(".runbook-body").getByRole("listitem")).toHaveText([
      "Create the VPC",
      "Add the subnets",
    ])
    // The markdown's code block, not setup's script above its Run.
    await expect(page.locator("pre:not([aria-label='Script']) code")).toHaveText(
      "tofu apply -auto-approve",
    )
    await expect(page.getByRole("link", { name: "the OpenTofu docs" })).toHaveAttribute(
      "href",
      "https://opentofu.org/docs/",
    )
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByRole("button", { name: "Copy block ID" })).toHaveAttribute(
      "aria-description",
      "setup",
    )
    await expect(block.getByText("The setup step's own markdown.")).toBeVisible()
  })

  test("shows literal props and expressions as text, and runs nothing", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(block.locator(".block-title")).toHaveText("Literal title")
    await expect(block.getByText("No substitutions here")).toBeVisible()
    await expect(page.getByText("An expression, shown as its text.")).toBeVisible()
    await expect(page.locator(".runbook-body")).not.toContainText("an author comment")
    // The block's script would leave this file in the folder it runs in: the
    // session's working folder, in the user data folder.
    const ran = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "ran-on-open")
    expect(ran).toEqual([])
    expect(fs.existsSync(path.join(runbook("walk"), "ran-on-open"))).toBe(false)
  })

  test("shows a misconfigured block's error and line in place of its view, and the warnings, an *AuthId's too", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("misconfigured")] })
    const broken = page
      .getByRole("region", { name: "<Command> block" })
      .filter({ hasText: "broken" })
    await expect(broken.getByRole("list", { name: "Configuration errors" })).toHaveText(
      /^Line 5: .*`command`/,
    )
    await expect(page.getByRole("list", { name: "Warnings" }).getByRole("listitem")).toHaveText([
      /^Line 7: .*`colour` prop/,
      'Line 11: `awsAuthId` still works, and `envFrom` replaces it: envFrom={["aws"]} passes the same variables.',
    ])
  })

  test("shows the author's markup as data: no image loads, no handler, popover or off-page link", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("untrusted-markup")] })
    const body = page.locator(".runbook-body")
    await expect(body).toContainText("Image: A tracking pixel (https://example.invalid/pixel.gif)")
    await expect(body).toContainText("Image: A diagram (./diagram.png)")
    await expect(body.getByText("A div with a handler.")).toHaveAttribute("title", "Kept title")
    await expect(page.locator("img, [onclick], [onerror], [popover], [popovertarget]")).toHaveCount(
      0,
    )
    await expect(body.getByRole("link")).toHaveCount(0)
    await expect(body).toContainText("The passwords file (file:///etc/passwd)")
    await expect(
      page.getByText(/can't show 1 part of the runbook yet.*<button> \(1\)/),
    ).toBeVisible()
    expect(await page.evaluate(() => Reflect.get(window, "ranFromRunbook"))).toBeUndefined()
  })

  test("is not opened with a javascript: link, and main says why", async ({ launch }) => {
    const target = path.join(runbook("javascript-link"), "runbook.mdx")
    const { page, output } = await launch({ args: [runbook("javascript-link")] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect.poll(output).toContain(`Runbooks could not open ${target}:`)
    expect(output()).toContain(`${target}:3:1: \`javascript:\` URLs`)
    await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0)
  })

  test("keeps an element styled to cover the window inside the body's box, and the app's header under the pointer", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("fixed-overlay")] })
    await expectCleanRunbook(page)
    const overlay = page.getByText("An overlay that would cover the window.")
    await expect(overlay).toBeVisible()
    // The author's style applies, set through the CSSOM under the CSP, less
    // what would move the element: its position is not kept.
    expect(
      await overlay.evaluate((element) => {
        const { position, backgroundColor } = getComputedStyle(element)
        return { position, backgroundColor }
      }),
    ).toEqual({ position: "static", backgroundColor: "rgb(255, 0, 0)" })

    const box = await page.locator(".runbook-body").boundingBox()
    const covered = await overlay.boundingBox()
    if (box === null || covered === null) throw new Error("the body or the overlay has no box")
    expect(covered.x).toBeGreaterThanOrEqual(box.x)
    expect(covered.y).toBeGreaterThanOrEqual(box.y)
    expect(covered.x + covered.width).toBeLessThanOrEqual(box.x + box.width)
    expect(covered.y + covered.height).toBeLessThanOrEqual(box.y + box.height)

    const headerHit = await page.evaluate(() => {
      const header = document.querySelector("header.app-header")
      if (header === null) return "no header"
      const { x, y, width, height } = header.getBoundingClientRect()
      const hit = document.elementFromPoint(x + width / 2, y + height / 2)
      return header.contains(hit) ? "header" : (hit?.textContent ?? "nothing")
    })
    expect(headerHit).toBe("header")
  })

  // The folded block is in a closed <details>.
  test("keeps an author's element from covering a block, and a block's wrapper from hiding it", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("cover-block")] })
    await expectCleanRunbook(page)
    await expect(page.getByText("An overlay over the blocks.")).toBeVisible()
    const under: Record<string, string> = {}
    for (const id of ["covered", "hidden", "folded"]) {
      const waiting = page
        .locator(`#runbook-block-${id}`)
        .getByText("Waiting for you to trust this runbook.")
      // Each block says so once its status arrives, which can be after the overlay is drawn.
      await expect(waiting).toBeVisible()
      under[id] = await waiting.evaluate((element) => {
        // A point outside the window hits nothing, so the block is brought into it first.
        element.scrollIntoView({ block: "center" })
        const { x, y, width, height } = element.getBoundingClientRect()
        const hit = document.elementFromPoint(x + width / 2, y + height / 2)
        return element.contains(hit) ? "the block" : (hit?.textContent ?? "nothing")
      })
    }
    expect(under).toEqual({ covered: "the block", hidden: "the block", folded: "the block" })
    // The person may still close it.
    await page.getByText("More", { exact: true }).click()
    await expect(page.locator("#runbook-block-folded")).toBeHidden()
  })

  // A table cell beside a block, sized by the
  // author, put it 100,000 pixels right. 60 quotes around a block, or around
  // a table that holds one, put it past the body's right edge, where the
  // body's clip hid it and nothing scrolled to it.
  // 6 headings in superscripts raised a mark
  // over the block before it, 12 drew a block 2,906px above the body's top,
  // and a titled span put its tooltip over a block's Run.
  // A <sup> of 600px in an Admonition's own
  // markdown covered the Run of the Command before it, and the unwrapped
  // text of an Admonition ran over a Command in a cell two rows tall.
  test("lets the person reach every block, its Run button under the pointer, whatever the author's markup does around it or in another block", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("push-block")] })
    await expectCleanRunbook(page)
    await trust(page)
    const frames = page.locator("section[id^='runbook-block-']")
    const ids = await frames.evaluateAll((all) => all.map((frame) => frame.id))
    const reached: Record<string, string> = {}
    for (const id of ids) {
      const frame = page.locator(`#${id}`)
      // A task's Run, once trusted; a display block's view, which has none.
      const task = (await frame.getAttribute("data-class")) === "task"
      const run = frame.getByRole("button", { name: "Run", exact: true })
      if (task) await expect(run).toHaveCount(1)
      const target = task ? run : frame.locator(":scope > .block-body > *").first()
      reached[id] = await target.evaluate((element) => {
        const own = element.closest("section[id^='runbook-block-']")
        // A point outside the window hits nothing, so it is brought into it first.
        element.scrollIntoView({ block: "center", inline: "center" })
        const { x, y, width, height } = element.getBoundingClientRect()
        const hit = document.elementFromPoint(x + width / 2, y + height / 2)
        const titled = own?.parentElement?.closest("[title]")
        if (titled !== null && titled !== undefined)
          return `under the title "${titled.getAttribute("title")}"`
        if (hit?.closest("section[id^='runbook-block-']") !== own)
          return hit?.localName ?? "nothing"
        return "its own"
      })
    }
    expect(ids.length).toBeGreaterThanOrEqual(26)
    expect(reached).toEqual(Object.fromEntries(ids.map((id) => [id, "its own"])))
  })

  test("draws a block in the page's own text, whatever the markup around it sets, and in no link", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("push-block")] })
    // Under 60 <small>s a block's words were 0.03px, under 60 <sub>s 5e-7px
    // and 0px tall; a <pre> kept them from wrapping; a link took the click
    // on Run; a <del>'s line ran through them.
    const ids = [
      "small",
      "sub",
      "sup",
      "heading",
      "code",
      "kbd",
      "th",
      "styled",
      "struck",
      "linked",
      "summary",
    ]
    const text = (id: string) =>
      page.locator(`#runbook-block-${id}`).evaluate((element) => {
        const style = getComputedStyle(element)
        const kept = [
          "font-size",
          "line-height",
          "white-space",
          "overflow-wrap",
          "font-family",
          "font-style",
          "font-weight",
          "color",
          "text-align",
          "letter-spacing",
          "word-spacing",
          "text-transform",
          "direction",
          "writing-mode",
        ].map((name) => `${name}: ${style.getPropertyValue(name)}`)
        const around = element.parentElement?.closest("a, u, ins, s, del, abbr, summary")
        return around === null || around === undefined
          ? kept
          : [...kept, `in <${around.localName}>`]
      })
    const plain = await text("plain")
    const drawn: Record<string, string[]> = {}
    for (const id of ids) {
      const found = await text(id)
      drawn[id] = found.filter((line, index) => line !== plain[index])
    }
    expect(drawn).toEqual(Object.fromEntries(ids.map((id) => [id, []])))
  })

  test("shows a runbook nested as deep as a runbook may be, each part to its bottom", async ({
    launch,
  }, testInfo) => {
    // Each to MAX_NESTING levels, the most the parser takes (parse.test.ts):
    // under Electron's Node, nested elements ran the engine out of stack at
    // 500, and lists the window's walk at 400 (800 levels).
    const levels = MAX_NESTING - 2
    const lists = Array.from(
      { length: MAX_NESTING / 2 - 1 },
      (_, i) => `${"  ".repeat(i)}- item ${i}`,
    )
    const file = testInfo.outputPath("deepest.mdx")
    fs.writeFileSync(
      file,
      [
        "# As deep as may be",
        "",
        `${"<div>".repeat(levels)}The bottom of the elements.${"</div>".repeat(levels)}`,
        "",
        quoted(levels, "The bottom of the quotes."),
        `${lists.join("\n")} is the bottom of the lists.`,
        "",
      ].join("\n"),
    )
    const { page, output } = await launch({ args: [file] })
    await expect(runbookHeading(page, "As deep as may be")).toBeVisible()
    const body = page.locator(".runbook-body")
    await expect(body).toContainText("The bottom of the elements.")
    await expect(body).toContainText("The bottom of the quotes.")
    await expect(body).toContainText(`item ${MAX_NESTING / 2 - 2} is the bottom of the lists.`)
    // Main says nothing of it. (Its output also holds Chromium's own lines,
    // such as GPU warnings on Linux CI.)
    expect(output()).not.toContain("Runbooks could not open")
  })

  test("refuses a runbook nested deeper, saying where, and serves the window", async ({
    launch,
  }, testInfo) => {
    // Electron main ran out of stack opening a runbook this deep.
    const file = testInfo.outputPath("too-deep.mdx")
    fs.writeFileSync(file, `# Too deep\n\n${quoted(2000, "The bottom.")}`)
    const { page, mainOutput } = await launch({ args: [file] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    // Two lines of main's, one after the other: Chromium's own lines (GPU
    // warnings on Linux CI) can land between them in `output`.
    await expect
      .poll(mainOutput)
      .toContain(
        `Runbooks could not open ${file}:\n  ${file}:3:${2 * MAX_NESTING + 1}: Flatten the runbook: it may nest at most ${MAX_NESTING} levels deep.`,
      )
  })
})
