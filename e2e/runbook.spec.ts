import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, runbookHeading, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

const MAX_NESTING = 100

const quoted = (quotes: number, text: string) => `${"> ".repeat(quotes)}${text}\n`

test.describe("a runbook given on the command line", () => {
  test("keeps an element styled to cover the window inside the body's box, and the app's header under the pointer", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("fixed-overlay")] })
    await expectCleanRunbook(page)
    const overlay = page.getByText("An overlay that would cover the window.")
    await expect(overlay).toBeVisible()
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
        .getByText("Nothing runs until you trust this runbook.")
      await expect(waiting).toBeVisible()
      under[id] = await waiting.evaluate((element) => {
        element.scrollIntoView({ block: "center" })
        const { x, y, width, height } = element.getBoundingClientRect()
        const hit = document.elementFromPoint(x + width / 2, y + height / 2)
        return element.contains(hit) ? "the block" : (hit?.textContent ?? "nothing")
      })
    }
    expect(under).toEqual({ covered: "the block", hidden: "the block", folded: "the block" })
    await page.getByText("More", { exact: true }).click()
    await expect(page.locator("#runbook-block-folded")).toBeHidden()
  })

  // Unguarded, this markup would put a block out of reach, or cover its Run.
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
      const task = (await frame.getAttribute("data-class")) === "task"
      const run = frame.getByRole("button", seenAs("Run"))
      if (task) await expect(run).toHaveCount(1)
      const target = task ? run : frame.locator(":scope > .block-body > *").first()
      reached[id] = await target.evaluate((element) => {
        const own = element.closest("section[id^='runbook-block-']")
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
    // Unguarded, 60 <small>s would shrink a block's words to 0.03px and a link would take the click on Run.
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
    // Each to MAX_NESTING levels, the most the parser takes.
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
    expect(output()).not.toContain("Runbooks could not open")
  })

  test("scrolls a runbook just opened by key, with no ring around the page", async ({
    launch,
  }, testInfo) => {
    const file = testInfo.outputPath("long.mdx")
    fs.writeFileSync(file, `# A long one\n\n${"A line to scroll past.\n\n".repeat(200)}`)
    const { page } = await launch({ args: [file] })
    await expect(runbookHeading(page, "A long one")).toBeVisible()
    const main = page.getByRole("main")
    const height = await main.evaluate((element) => element.clientHeight)
    const atRest = () =>
      main.evaluate(async (element) => {
        let top = element.scrollTop
        for (let still = 0; still < 10; still++) {
          await new Promise(requestAnimationFrame)
          if (element.scrollTop !== top) still = 0
          top = element.scrollTop
        }
        return top
      })

    await page.keyboard.press("PageDown")
    await expect.poll(atRest).toBeGreaterThan(height / 2)
    const paged = await atRest()

    await page.keyboard.press("Space")
    await expect.poll(atRest).toBeGreaterThan(paged + height / 2)
    const spaced = await atRest()

    await page.keyboard.press("ArrowUp")
    await expect.poll(atRest).toBeLessThan(spaced)
    await expect(main).toHaveCSS("outline-style", "none")
  })

  test("leaves the focus where the person pressed, for Tab to go on from there", async ({
    launch,
  }, testInfo) => {
    const file = testInfo.outputPath("linked.mdx")
    const lines = (from: number) =>
      Array.from({ length: 100 }, (_, at) => `Line ${from + at}.`).join("\n\n")
    const link = (name: string) => `[${name}](https://example.com)`
    fs.writeFileSync(
      file,
      `# A linked one\n\n${link("First")}\n\n${lines(0)}\n\n${lines(100)}\n\n${link("Last")}\n`,
    )
    const { page } = await launch({ args: [file] })
    await expect(runbookHeading(page, "A linked one")).toBeVisible()
    const main = page.getByRole("main")

    await page.getByText("Line 100.", { exact: true }).click()
    await page.keyboard.press("PageDown")
    await page.keyboard.press("Tab")
    await expect(page.getByRole("link", { name: "Last" })).toBeFocused()
    expect(await main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  })
})
