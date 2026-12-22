import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import {
  dialogPicks,
  dialogShown,
  expect,
  expectCleanRunbook,
  runbookHeading,
  test,
  trust,
  watchPolicy,
} from "./fixtures.ts"

const RUNBOOK = [
  "# Command palette",
  "## Prepare",
  ...Array.from({ length: 30 }, (_, i) => `Preparation step ${i + 1}.`),
  "## Deploy",
  ...Array.from({ length: 30 }, (_, i) => `Deployment step ${i + 1}.`),
  "## Verify",
  "Verify that the deployment worked.",
].join("\n\n")

function written(folder: string, runbook = RUNBOOK): string {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), runbook)
  return fs.realpathSync(folder)
}

const palette = (page: Page) => page.getByRole("dialog", { name: "Command Palette" })

async function openPalette(page: Page) {
  await page.keyboard.press("ControlOrMeta+k")
  await expect(palette(page)).toBeVisible()
  await expect(palette(page).getByRole("combobox")).toBeFocused()
}

async function run(page: Page, query: string) {
  await page.keyboard.type(query)
  await page.keyboard.press("Enter")
}

test.describe("Command palette", () => {
  let app: ElectronApplication
  let page: Page
  let refused: () => Promise<string[]>

  test.beforeEach(async ({ launch }, testInfo) => {
    ;({ app, page } = await launch({ args: [written(testInfo.outputPath("runbook"))] }))
    await expect(
      page.locator(".runbook-body").getByRole("heading", { name: "Command palette" }),
    ).toBeVisible({ timeout: 60_000 })
    refused = await watchPolicy(page)
  })

  test.afterEach(async () => {
    expect(await refused()).toEqual([])
  })

  const clickPaletteMenuItem = () =>
    runInMain(
      app,
      ({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("command-palette")
        if (!item) throw new Error("no Command Palette menu item")
        item.click()
      },
      undefined,
    )

  test("the menu item opens and closes it, and Escape closes it", async () => {
    await clickPaletteMenuItem()
    await expect(palette(page)).toBeVisible()
    await expect(palette(page).getByRole("combobox")).toBeFocused()
    await expect(palette(page).getByRole("option", { name: /Jump to section/ })).toBeVisible()

    await clickPaletteMenuItem()
    await expect(palette(page), "closed by the menu item").toBeHidden()

    await clickPaletteMenuItem()
    await expect(palette(page).getByRole("combobox")).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()
  })

  test("Cmd/Ctrl+K opens and closes it", async () => {
    await openPalette(page)
    await page.keyboard.press("ControlOrMeta+k")
    await expect(palette(page)).toBeHidden()
    await openPalette(page)
  })

  test("the runbook behind it stays put under the wheel, and scrolls again once it closes", async () => {
    const runbook = page.getByRole("main")
    const scrolled = () => runbook.evaluate((main) => main.scrollTop)
    const { width, height } = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }))
    await page.mouse.move(width - 20, height - 20)
    await openPalette(page)
    await page.mouse.wheel(0, 600)
    // Past what the wheel's own scroll takes to land.
    await page.waitForTimeout(500)
    expect(await scrolled()).toBe(0)

    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()
    await page.mouse.wheel(0, 600)
    await expect.poll(scrolled).toBeGreaterThan(0)
  })

  test("the Header menu's Command Palette… item opens it with focus", async () => {
    const menu = page.getByRole("button", { name: "Menu" })
    await menu.click()
    await page.getByRole("menuitem", { name: /Command Palette/ }).click()
    await expect(palette(page)).toBeVisible()
    await expect(palette(page).getByRole("combobox")).toBeFocused()

    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()
    await expect(menu).toBeFocused()
  })

  test("Jump to section scrolls the runbook to the chosen heading", async () => {
    const runbook = page.getByRole("main")
    const verify = runbookHeading(page, "Verify")
    expect(await runbook.evaluate((el) => el.scrollTop)).toBe(0)

    await openPalette(page)
    await run(page, "jump")
    await expect(palette(page).getByRole("option", { name: "Verify" })).toBeVisible()
    await run(page, "verify")

    await expect(palette(page)).toBeHidden()
    await expect(verify).toBeInViewport()
    await expect.poll(() => runbook.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  })

  test("typing a heading's name jumps to it without the Jump to section step", async () => {
    const verify = runbookHeading(page, "Verify")
    await openPalette(page)
    await expect(
      palette(page).getByRole("option", { name: /Jump to section › Verify/ }),
    ).toBeHidden()

    await page.keyboard.type("verify")
    await expect(
      palette(page).getByRole("option", { name: /Jump to section › Verify/ }),
    ).toBeVisible()
    await page.keyboard.press("Enter")

    await expect(palette(page)).toBeHidden()
    await expect(verify).toBeInViewport()
  })

  test("the last row finds the typed text in the page", async () => {
    await openPalette(page)
    await page.keyboard.type("Deployment step 7")
    const findRow = palette(page).getByRole("option", { name: 'Find "Deployment step 7" in page' })
    await expect(findRow).toBeVisible()
    await expect(palette(page).getByRole("option").last()).toHaveText(/Find "Deployment step 7"/)

    await page.keyboard.press("End")
    await page.keyboard.press("Enter")
    await expect(palette(page)).toBeHidden()
    const input = page.getByRole("textbox", { name: "Find in page" })
    await expect(input).toBeFocused()
    await expect(input).toHaveValue("Deployment step 7")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 1")
  })

  test("Find in page opens the find bar with focus", async () => {
    await openPalette(page)
    await run(page, "find")
    await expect(palette(page)).toBeHidden()
    await expect(page.getByRole("textbox", { name: "Find in page" })).toBeFocused()

    await page.keyboard.type("Verify")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 2")
  })

  test("switches the theme", async () => {
    const html = page.locator("html")
    await expect(html).not.toHaveClass(/dark/)

    await openPalette(page)
    await run(page, "theme dark")
    await expect(palette(page)).toBeHidden()
    await expect(html).toHaveClass(/dark/)
  })
})

test.describe("Command palette in a runbook with chapters", () => {
  const chapters = fs.realpathSync(
    path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", "chapters"),
  )

  test("Go to chapter… shows the chapter picked, and Jump to section lists the sections on screen", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [chapters] })
    await expectCleanRunbook(page)
    await trust(page)
    const refused = await watchPolicy(page)
    const bar = page.getByRole("navigation", { name: "Chapter bar" })
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    const options = palette(page).getByRole("option")

    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Chapters", "Name the app", "Prepare a workspace"])
    await page.keyboard.press("Escape")

    await openPalette(page)
    await expect(palette(page).getByRole("option", { name: /Go to chapter…/ })).toHaveText(
      /3 chapters/,
    )
    await run(page, "go to chapter")
    await expect(options).toHaveText([
      /^1\. Set up\s*current$/,
      "2. Deploy hello-world",
      "3. Verify",
    ])
    await run(page, "3. verify")
    await expect(palette(page)).toBeHidden()
    await expect(bar).toContainText("Chapter 3 of 3 · Verify")

    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Chapters", "Check the deployment"])
    await run(page, "check")
    await expect(palette(page)).toBeHidden()
    await expect(runbookHeading(page, "Check the deployment")).toBeInViewport()
    expect(await refused()).toEqual([])
  })
})

test.describe("Command palette, back from Go to chapter… with nothing typed", () => {
  const chapters = fs.realpathSync(
    path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", "chapters"),
  )

  test("highlights the first command, which the field names and Enter runs", async ({ launch }) => {
    const { app, page } = await launch({ args: [chapters] })
    await expectCleanRunbook(page)
    await dialogPicks(app, chapters)
    await openPalette(page)
    const field = palette(page).getByRole("combobox")
    await run(page, "go to chapter")
    await expect(field).toHaveAttribute("placeholder", "Go to chapter…")
    await page.keyboard.press("Backspace")
    await expect(field).toHaveAttribute("placeholder", "Type a command or search…")

    await expect.poll(() => highlight(page)).toEqual({ ...FIRST_IN_VIEW, named: true })
    await expect(palette(page).getByRole("option", { selected: true })).toHaveText(/^Open Runbook…/)
    await page.keyboard.press("Enter")
    await expect(palette(page)).toBeHidden()
    await expect.poll(() => dialogShown(app)).toHaveLength(1)
  })
})

test.describe("Command palette in a runbook with a closed <details>", () => {
  const FOLDED = [
    "# Folded",
    "<details>\n<summary>\nMore\n</summary>\n\n## Hidden step\n\nInside the details.\n\n</details>",
    "## Shown step",
    "Outside the details.",
  ].join("\n\n")

  test("Jump to section leaves out a heading the closed <details> hides, and lists it once it is open", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [written(testInfo.outputPath("runbook"), FOLDED)] })
    await expect(
      page.locator(".runbook-body").getByRole("heading", { name: "Folded" }),
    ).toBeVisible({ timeout: 60_000 })
    const refused = await watchPolicy(page)
    const options = palette(page).getByRole("option")

    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Folded", "Shown step"])
    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()

    await page.getByText("More", { exact: true }).click()
    await expect(runbookHeading(page, "Hidden step")).toBeVisible()
    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Folded", "Hidden step", "Shown step"])
    expect(await refused()).toEqual([])
  })
})

const ENABLED = '[role="option"]:not([aria-disabled="true"])'
const highlight = (page: Page) =>
  page.evaluate((enabled) => {
    const field = document.querySelector('[role="combobox"]')
    const list = document.querySelector("[cmdk-list]")
    const rows = [...(list?.querySelectorAll(enabled) ?? [])]
    const row = list?.querySelector('[role="option"][aria-selected="true"]')
    if (!list || !row) return { place: -1, inView: false, scrollTop: list?.scrollTop, named: false }
    const shown = list.getBoundingClientRect()
    const { top, bottom } = row.getBoundingClientRect()
    return {
      place: rows.indexOf(row),
      inView: top >= shown.top && bottom <= shown.bottom,
      scrollTop: list.scrollTop,
      named: field?.getAttribute("aria-activedescendant") === row.id,
    }
  }, ENABLED)
const FIRST_IN_VIEW = { place: 0, inView: true, scrollTop: 0 }

const naming = (page: Page) =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame)
    const field = document.querySelector('[role="combobox"]')
    const row = document.querySelector('[cmdk-list] [role="option"][aria-selected="true"]')
    return { named: field?.getAttribute("aria-activedescendant") ?? "", row: row?.id ?? "" }
  })

async function expectNamed(page: Page, step: string) {
  const { named, row } = await naming(page)
  expect(row, `${step}: a row is highlighted`).not.toBe("")
  expect(named, `${step}: the field names it`).toBe(row)
}

async function pressNamed(page: Page, key: string, step = key) {
  await page.keyboard.press(key)
  await expectNamed(page, step)
}

async function typeAndDeleteNamed(page: Page, word: string) {
  const field = palette(page).getByRole("combobox")
  for (let typed = 1; typed <= word.length; typed++) {
    await page.keyboard.press(word.charAt(typed - 1))
    await expect(field).toHaveValue(word.slice(0, typed))
    await expectNamed(page, `typed ${word.slice(0, typed)}`)
  }
  for (let left = word.length - 1; left >= 0; left--) {
    await page.keyboard.press("Backspace")
    await expect(field).toHaveValue(word.slice(0, left))
    await expectNamed(page, `deleted to "${word.slice(0, left)}"`)
  }
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox()
  if (box === null) throw new Error("it isn't drawn")
  return box
}

test.describe("Command palette's highlighted row", () => {
  const SECTIONS = [
    "# Highlighted row",
    ...Array.from({ length: 30 }, (_, i) => `## Part ${i + 1}\n\nThe text of part ${i + 1}.`),
  ].join("\n\n")
  let app: ElectronApplication
  let page: Page

  test.beforeEach(async ({ launch }, testInfo) => {
    ;({ app, page } = await launch({ args: [written(testInfo.outputPath("runbook"), SECTIONS)] }))
    await expect(runbookHeading(page, "Highlighted row")).toBeVisible({ timeout: 60_000 })
    await openPalette(page)
  })

  async function downToJump() {
    const jump = palette(page).getByRole("option", { name: /Jump to section…/ })
    for (let row = (await highlight(page)).place; row < 10; row++) {
      if ((await jump.getAttribute("aria-selected")) === "true") break
      await page.keyboard.press("ArrowDown")
      await expect.poll(async () => (await highlight(page)).place).toBe(row + 1)
    }
    await expect(jump).toHaveAttribute("aria-selected", "true")
    return jump
  }

  test("is the first one, in view with the list at its top, after each letter typed", async () => {
    for (const word of ["roll", "dark"]) {
      for (let typed = 1; typed <= word.length; typed++) {
        await page.keyboard.press(word.charAt(typed - 1))
        await expect(palette(page).getByRole("combobox")).toHaveValue(word.slice(0, typed))
        await expect
          .poll(() => highlight(page), word.slice(0, typed))
          .toMatchObject({ ...FIRST_IN_VIEW, named: true })
      }
      await palette(page).getByRole("combobox").fill("")
      await expect.poll(() => highlight(page)).toMatchObject({ ...FIRST_IN_VIEW, named: true })
    }
  })

  test("stays in view under the arrow keys, End and Home", async () => {
    const last = (await palette(page).locator(ENABLED).count()) - 1
    await expect.poll(() => highlight(page)).toMatchObject({ ...FIRST_IN_VIEW, named: true })
    const press = async (key: string, place: number) => {
      await page.keyboard.press(key)
      await expect
        .poll(() => highlight(page), `${key} to row ${place}`)
        .toMatchObject({ place, inView: true, named: true })
    }
    for (let i = 1; i <= 40; i++) await press("ArrowDown", Math.min(i, last))
    for (let i = 1; i <= 40; i++) await press("ArrowUp", Math.max(last - i, 0))
    await press("End", last)
    await press("Home", 0)
  })

  test("is brought into view by Enter when the wheel left it out of view, and runs on the next Enter", async () => {
    const field = palette(page).getByRole("combobox")
    const list = palette(page).getByRole("listbox")
    const box = await list.boundingBox()
    if (box === null) throw new Error("the list isn't drawn")
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.press("Home")
    const jump = await downToJump()
    await expect.poll(() => highlight(page)).toMatchObject({ inView: true, named: true })

    await page.mouse.wheel(0, 2000)
    await expect.poll(() => highlight(page)).toMatchObject({ inView: false })
    await expect(jump).toHaveAttribute("aria-selected", "true")

    await page.keyboard.press("Enter")
    await expect.poll(() => highlight(page)).toMatchObject({ inView: true })
    await expect(jump).toHaveAttribute("aria-selected", "true")
    await expect(field).toHaveAttribute("placeholder", "Type a command or search…")

    await page.keyboard.press("Enter")
    await expect(field).toHaveAttribute("placeholder", "Jump to section…")
  })

  test("is not run by the repeats of the Enter that brought it into view, and is by a new press", async () => {
    const field = palette(page).getByRole("combobox")
    const list = palette(page).getByRole("listbox")
    const box = await list.boundingBox()
    if (box === null) throw new Error("the list isn't drawn")
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.press("Home")
    const jump = await downToJump()
    await page.mouse.wheel(0, 2000)
    await expect.poll(() => highlight(page)).toMatchObject({ inView: false })

    // A key put down again with no release in between is a repeat.
    for (let held = 0; held < 4; held++) await page.keyboard.down("Enter")
    await expect.poll(() => highlight(page)).toMatchObject({ inView: true })
    await expect(jump).toHaveAttribute("aria-selected", "true")
    await expect(field).toHaveAttribute("placeholder", "Type a command or search…")

    await page.keyboard.up("Enter")
    await page.keyboard.press("Enter")
    await expect(field).toHaveAttribute("placeholder", "Jump to section…")
  })

  test("is a list's first one once the list opens with nothing typed, and after each change of its text", async () => {
    await downToJump()
    await page.keyboard.press("Enter")
    const field = palette(page).getByRole("combobox")
    await expect(field).toHaveAttribute("placeholder", "Jump to section…")
    await expect.poll(() => highlight(page)).toMatchObject({ ...FIRST_IN_VIEW, named: true })
    await page.keyboard.press("End")
    await expect.poll(() => highlight(page)).toMatchObject({ place: 30, inView: true, named: true })
    for (const letter of ["p", "a", "r"]) {
      await page.keyboard.press(letter)
      await expect.poll(() => highlight(page)).toMatchObject({ ...FIRST_IN_VIEW, named: true })
    }
  })

  test("is named by the field when the palette opens and after each letter typed or deleted", async () => {
    await expectNamed(page, "opened")
    for (const word of ["roll", "dark", "section"]) await typeAndDeleteNamed(page, word)
  })

  test("is named by the field after each key and pointer move that moves it", async () => {
    for (let down = 1; down <= 3; down++) await pressNamed(page, "ArrowDown", `Down ${down}`)
    await pressNamed(page, "End")
    await pressNamed(page, "Home")
    const fourth = palette(page).getByRole("option").nth(3)
    await fourth.hover()
    await expect(fourth).toHaveAttribute("aria-selected", "true")
    await expectNamed(page, "the pointer over the fourth row")
  })

  test("leaves the field the focus on a click on a heading or the keys", async () => {
    const field = palette(page).getByRole("combobox")
    await palette(page).locator("[cmdk-group-heading]").first().click()
    await page.keyboard.type("r")
    await palette(page).getByText("Navigate", { exact: true }).last().click()
    await page.keyboard.type("o")
    await expect(field).toHaveValue("ro")
    await expect(field).toBeFocused()
  })

  test("leaves the field's text to the mouse, which selects it and asks for its menu", async () => {
    // The menu main would open is recorded instead: an open one takes the screen.
    await runInMain(
      app,
      ({ Menu }) => {
        Menu.prototype.popup = function (this: Electron.Menu) {
          const shown = this.items.map((item) => item.role ?? item.label)
          Reflect.set(globalThis, "poppedUp", shown)
        }
      },
      undefined,
    )
    await page.evaluate(() => {
      window.addEventListener("contextmenu", (event) => {
        document.body.dataset.menuPrevented = String(event.defaultPrevented)
      })
    })
    const field = palette(page).getByRole("combobox")
    await page.keyboard.type("roll")
    const box = await boxOf(field)
    const onTheWord = { x: 10, y: box.height / 2 }
    await field.dblclick({ position: onTheWord })
    expect(
      await field.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd]),
    ).toEqual([0, 4])

    await field.click({ button: "right", position: onTheWord })
    await expect(page.locator("body")).toHaveAttribute("data-menu-prevented", "false")
    await expect
      .poll(() => readFromMain(app, () => Reflect.get(globalThis, "poppedUp"), undefined))
      .toContain("paste")
    await expect(field).toBeFocused()
  })

  test("lets the list's scrollbar be dragged, and a row clicked", async () => {
    await palette(page)
      .getByRole("option", { name: /Jump to section…/ })
      .click()
    const field = palette(page).getByRole("combobox")
    await expect(field).toHaveAttribute("placeholder", "Jump to section…")
    const list = palette(page).getByRole("listbox")
    const box = await boxOf(list)
    const scrolled = () => list.evaluate((element) => element.scrollTop)
    expect(await scrolled()).toBe(0)

    const edge = box.x + box.width - 4
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 1)
    await expect.poll(scrolled).toBeGreaterThan(0)
    await page.mouse.move(edge, box.y + 8)
    await page.mouse.down()
    await page.mouse.move(edge, box.y + box.height - 2, { steps: 10 })
    await page.mouse.up()
    await expect.poll(scrolled).toBeGreaterThan(300)
    await expect(field).toBeFocused()

    await palette(page).getByRole("option", { name: "Part 30", exact: true }).click()
    await expect(palette(page)).toBeHidden()
    await expect(runbookHeading(page, "Part 30")).toBeInViewport()
  })
})

test.describe("Command palette's field, over a runbook in chapters", () => {
  const chapters = fs.realpathSync(
    path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", "chapters"),
  )
  let page: Page

  test.beforeEach(async ({ launch }) => {
    ;({ page } = await launch({ args: [chapters] }))
    await expectCleanRunbook(page)
    await openPalette(page)
  })

  const goToChapter = () => palette(page).getByRole("option", { name: /Go to chapter…/ })

  test("names the highlighted row on entering a list, in it, and after Back", async () => {
    const field = palette(page).getByRole("combobox")
    await goToChapter().click()
    await expect(field).toHaveAttribute("placeholder", "Go to chapter…")
    await expectNamed(page, "in the list")
    await typeAndDeleteNamed(page, "st")
    await pressNamed(page, "Backspace", "Back")
    await expect(field).toHaveAttribute("placeholder", "Type a command or search…")
  })

  test("takes what is typed after a click opens a list", async () => {
    const field = palette(page).getByRole("combobox")
    await goToChapter().click()
    await expect(field).toHaveAttribute("placeholder", "Go to chapter…")
    await page.keyboard.type("st")
    await expect(field).toHaveValue("st")
    await expect(palette(page).getByRole("option")).toHaveText([/^1\. Set up/])
  })
})

test.describe("Command palette's field with no runbook open", () => {
  test("names no row when nothing matches", async ({ launch }) => {
    const { page } = await launch()
    await expect(page.getByRole("heading", { name: "Open a runbook to get started." })).toBeVisible(
      {
        timeout: 60_000,
      },
    )
    await openPalette(page)
    await expectNamed(page, "opened")
    const field = palette(page).getByRole("combobox")
    for (const typed of ["z", "zz", "zzq", "zzqx"]) {
      await page.keyboard.press(typed.slice(-1))
      await expect(field).toHaveValue(typed)
      const { named, row } = await naming(page)
      expect(named, typed).toBe(row)
    }
    await expect(palette(page).getByText("No matching commands.")).toBeVisible()
    expect(await naming(page)).toEqual({ named: "", row: "" })
  })
})
