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

const findField = (page: Page) => page.getByRole("textbox", { name: "Find in page" })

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

  test("Find in page… opens the find bar on the start screen, from the Menu, the palette, Edit > Find… and Cmd or Ctrl+F", async ({
    launch,
  }) => {
    const { app, page } = await launch()

    await menuButton(page).click()
    await page.getByRole("menuitem", { name: /^Find in page…/ }).focus()
    await page.keyboard.press("Enter")
    await expect(findField(page)).toBeFocused()
    await page.keyboard.press("Escape")

    await page.keyboard.press("ControlOrMeta+k")
    await page.getByRole("combobox").fill("find in page")
    await page.keyboard.press("Enter")
    await expect(findField(page)).toBeFocused()
    await page.keyboard.press("Escape")

    await clickMenuItem(app, ["Edit", "Find…"])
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
      const inApplicationMenu = label === "Find in page…" ? "Find…" : label
      const accelerator = ofApplicationMenu.find(([each]) => each === inApplicationMenu)?.[1]
      return [label, accelerator ? shown(accelerator) : `no shortcut for ${inApplicationMenu}`]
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

  for (const theme of ["light", "dark", "system"] as const)
    test(`Preferences… puts the focus on the ${theme} theme, in view at 1024x600`, async ({
      launch,
    }) => {
      test.skip(process.platform !== "darwin", "Only macOS has a Preferences… menu item.")
      const { app, page } = await launch({ settings: { theme } })
      await sizeWindow(app, page, 1024, 600)
      const appName = await readFromMain(app, ({ app: electron }) => electron.name, undefined)

      await clickMenuItem(app, [appName, "Preferences…"])
      const inUse = page.getByRole("menuitemradio", { checked: true }).first()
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
