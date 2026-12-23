import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { readFromMain } from "./main-process.ts"
import { clickMenuItem, expect, runbookHeading, sizeWindow, test } from "./fixtures.ts"

function written(folder: string, note: string): string {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), `# Saved runbook\n\nThe ${note} draft.\n`)
  return folder
}

const menuButton = (page: Page) => page.getByRole("button", { name: "Menu", exact: true })

const findField = (page: Page) => page.getByRole("textbox", { name: "Find in runbook" })

test.describe("the Menu and the palette's commands", () => {
  test("the Menu's Reload, and the palette's on refresh, show the text saved since", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("saved"), "first")
    const { page } = await launch({ args: [folder] })
    await expect(runbookHeading(page, "Saved runbook")).toBeVisible()

    written(folder, "second")
    await menuButton(page).click()
    await page.getByRole("menuitem", { name: /^Reload/ }).click()
    await expect(page.getByText("The second draft.")).toBeVisible()

    written(folder, "third")
    await page.keyboard.press("ControlOrMeta+k")
    await page.getByRole("combobox").fill("refresh")
    await page.keyboard.press("Enter")
    await expect(page.getByText("The third draft.")).toBeVisible()
  })

  test("Find in Runbook… opens the find bar from the Menu, the palette, Edit and Cmd or Ctrl+F", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({ args: [written(testInfo.outputPath("saved"), "first")] })
    await expect(runbookHeading(page, "Saved runbook")).toBeVisible()

    await menuButton(page).click()
    await page.getByRole("menuitem", { name: /^Find in Runbook…/ }).focus()
    await page.keyboard.press("Enter")
    await expect(findField(page)).toBeFocused()
    await page.keyboard.press("Escape")

    await page.keyboard.press("ControlOrMeta+k")
    await page.getByRole("combobox").fill("find in runbook")
    await page.keyboard.press("Enter")
    await expect(findField(page)).toBeFocused()
    await page.keyboard.press("Escape")

    await clickMenuItem(app, ["Edit", "Find in Runbook…"])
    await expect(findField(page)).toBeFocused()
    await page.keyboard.press("Escape")

    await page.keyboard.press("ControlOrMeta+f")
    await expect(findField(page)).toBeFocused()
  })

  test("each shortcut the Menu shows is the one its application menu item has", async ({
    launch,
  }) => {
    const { app, page } = await launch()
    const ofApplicationMenu = await readFromMain(
      app,
      ({ Menu }) =>
        (Menu.getApplicationMenu()?.items ?? []).flatMap(({ submenu }) =>
          (submenu?.items ?? []).map(({ label, accelerator }) => [label, accelerator] as const),
        ),
      undefined,
    )
    const shown = (accelerator: string) => {
      const keys = accelerator.split("+")
      const [shift, key] = [keys.includes("Shift"), keys.at(-1)]
      return process.platform === "darwin"
        ? `${shift ? "⇧" : ""}⌘${key}`
        : `Ctrl+${shift ? "Shift+" : ""}${key}`
    }
    const expected = (label: string) => {
      const accelerator = ofApplicationMenu.find(([each]) => each === label)?.[1]
      return [label, accelerator ? shown(accelerator) : `no shortcut for ${label}`]
    }

    await menuButton(page).click()
    const rows = await page.getByRole("menuitem").evaluateAll((items) =>
      items.flatMap((item) => {
        const shortcut = item.querySelector('[data-slot="dropdown-menu-shortcut"]')?.textContent
        return shortcut ? [[item.textContent.slice(0, -shortcut.length).trim(), shortcut]] : []
      }),
    )
    expect(rows).toHaveLength(6)
    expect(rows).toEqual(rows.map(([label]) => expected(label!)))
  })

  test("Find is off on the start screen: grey in the Menu, not in the palette, and Edit and its keys do nothing", async ({
    launch,
  }) => {
    const { app, page } = await launch()

    await page.keyboard.press("ControlOrMeta+f")
    await page.keyboard.press("ControlOrMeta+g")
    await page.keyboard.press("ControlOrMeta+Shift+g")
    for (const item of ["Find in Runbook…", "Find Next", "Find Previous"])
      await clickMenuItem(app, ["Edit", item])

    await menuButton(page).click()
    await expect(page.getByRole("menuitem", { name: /^Find in Runbook…/ })).toBeDisabled()
    await page.keyboard.press("Escape")

    await page.keyboard.press("ControlOrMeta+k")
    await page.getByRole("combobox").fill("find")
    await expect(page.getByRole("dialog", { name: "Command Palette" })).toBeVisible()
    await expect(page.getByRole("option", { name: /^Find / })).toHaveCount(0)
    await expect(page.getByRole("search")).toHaveCount(0)
  })

  for (const theme of ["light", "dark", "system"] as const)
    test(`Preferences… puts the focus on the ${theme} theme, in view at 1024x600`, async ({
      launch,
    }) => {
      test.skip(process.platform !== "darwin", "Only macOS has a Preferences… menu item.")
      const { app, page } = await launch({ settings: { theme } })
      await sizeWindow(app, page, 1024, 600)
      const appName = await readFromMain(app, ({ app: electron }) => electron.name, undefined)

      await clickMenuItem(app, [appName, "Preferences…"])
      const themeRow = page.getByRole("group", { name: "Theme" })
      const inUse = themeRow.getByRole("menuitemradio", { checked: true })
      await expect(inUse).toHaveText(new RegExp(theme, "i"))
      await expect(inUse).toBeFocused()
      await expect(inUse).toBeInViewport({ ratio: 1 })

      const themes = ["light", "dark", "system"]
      for (const next of themes.slice(themes.indexOf(theme) + 1)) {
        await page.keyboard.press("ArrowDown")
        await expect(page.getByRole("menuitemradio", { name: new RegExp(next, "i") })).toBeFocused()
      }
      await page.keyboard.press("ArrowDown")
      const instruction = page.getByRole("menuitemcheckbox", { name: "Instruction mode" })
      await expect(instruction).toBeFocused()
      await expect(instruction).toBeInViewport({ ratio: 1 })
    })

  test("View > Actual Size, on Cmd or Ctrl+0, gives the normal zoom back", async ({ launch }) => {
    const { app } = await launch()
    const zoom = () =>
      readFromMain(
        app,
        ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomLevel(),
        undefined,
      )
    const item = await readFromMain(
      app,
      ({ Menu }) => {
        const view = Menu.getApplicationMenu()?.items.find((each) => each.label === "View")
        const found = view?.submenu?.items.find((each) => each.label === "Actual Size")
        return { role: found?.role, accelerator: found?.accelerator }
      },
      undefined,
    )
    expect(item.role).toBeFalsy()
    expect(item.accelerator).toBe("CmdOrCtrl+0")

    await clickMenuItem(app, ["View", "Zoom In"])
    await expect.poll(zoom).toBeGreaterThan(0)
    await clickMenuItem(app, ["View", "Actual Size"])
    await expect.poll(zoom).toBe(0)
  })
})
