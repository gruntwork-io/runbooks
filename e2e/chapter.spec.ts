import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { resizeMainWindow } from "./main-process.ts"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", name))

const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const run = async (page: Page, id: string, button = "Run") => {
  const block = frameOf(page, id)
  await block.getByRole("button", { name: button, exact: true }).click()
  await expect(block).toHaveAttribute("data-status", "Done")
  await expect(block).toHaveAttribute("data-outcome", "success")
}

const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapter bar" })

const contents = async (page: Page) => {
  await barOf(page).getByRole("button", { name: "Contents" }).click()
  return page.getByRole("menu", { name: "Contents" }).getByRole("menuitem")
}

test.describe("Chapter in the window", () => {
  test("chapters: one chapter at a time, with the chapter bar, Contents and links, whose blocks use each other's outputs", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("chapters")] })
    await expectCleanRunbook(page)
    await trust(page)
    const bar = barOf(page)

    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    const setUp = page.getByRole("region", { name: "Set up", exact: true })
    await expect(setUp.getByRole("heading", { name: "Name the app" })).toBeVisible()
    await expect(page.getByRole("heading", { name: "Deploy the app" })).toBeHidden()
    const intro = page.getByText("Content outside every chapter, like this introduction")
    await expect(intro).toBeVisible()

    await expect(frameOf(page, "set_up").locator(":scope > .block-header")).toHaveCount(0)
    await expect(
      frameOf(page, "set_up").getByRole("region", { name: "<Inputs> block" }),
    ).toBeVisible()

    await bar.getByRole("button", { name: "Next chapter: Deploy hello-world" }).click()
    await expect(bar).toContainText("Chapter 2 of 3 · Deploy hello-world")
    await expect(page.locator(".runbook-page:not([hidden])")).toBeFocused()
    await frameOf(page, "deploy")
      .locator(".block-blockers")
      .getByRole("link", { name: "prepare" })
      .click()
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    await expect(frameOf(page, "prepare")).toBeInViewport()

    await frameOf(page, "app").getByRole("button", { name: "Submit" }).click()
    await expect(frameOf(page, "app")).toHaveAttribute("data-status", "Done")
    await run(page, "prepare")
    await expect(frameOf(page, "prepare")).toHaveAttribute("data-status", "Done")
    await expect(await contents(page)).toHaveText([
      /Set up\s*2\/2/,
      /Deploy hello-world\s*0\/1/,
      /Verify\s*0\/2/,
    ])
    await expect(
      page.getByRole("menuitem", { name: /Set up/ }).getByRole("img", { name: "Done" }),
    ).toBeVisible()
    await page.keyboard.press("Escape")

    await page
      .getByRole("navigation", { name: "Chapter pages" })
      .getByRole("button", { name: /Deploy/ })
      .click()
    await expect(bar).toContainText("Chapter 2 of 3 · Deploy hello-world")
    await expect(page.getByRole("heading", { name: "Name the app" })).toBeHidden()
    await expect(intro).toBeVisible()

    await expect(
      frameOf(page, "deploy").getByRole("region", { name: "Environment variables" }).locator("dd"),
    ).toHaveText(["hello-world", "/tmp/hello-world"])
    await run(page, "deploy")
    await expect(
      frameOf(page, "deploy").getByLabel("Outputs", { exact: true }).locator("dd"),
    ).toHaveText(["/tmp/hello-world"])
    await bar.getByRole("button", { name: "Next chapter: Verify" }).click()
    await expect(frameOf(page, "verify").getByRole("button", { name: "Run" })).toHaveCount(0)
    await run(page, "verify", "Check")
    await expect(
      frameOf(page, "verify").getByLabel("Outputs", { exact: true }).locator("dd"),
    ).toHaveText(["up from /tmp/hello-world"])

    await (await contents(page)).filter({ hasText: "Set up" }).click()
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")

    await resizeMainWindow(app, 1024, 600)
    const pane = page.locator(".app-main")
    await pane.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect.poll(() => pane.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    const paneBox = await pane.boundingBox()
    const barBox = await bar.boundingBox()
    if (paneBox === null || barBox === null) throw new Error("the pane or the bar has no box")
    expect(Math.abs(barBox.y - paneBox.y)).toBeLessThanOrEqual(1)
    const toggle = await page
      .getByRole("group", { name: "Show the runbook or its files" })
      .boundingBox()
    if (toggle === null) throw new Error("the toggle has no box")
    expect(toggle.y + toggle.height).toBeLessThanOrEqual(paneBox.y)
    for (const name of ["Contents", "Previous chapter", "Next chapter: Deploy hello-world"])
      expect(
        await bar.getByRole("button", { name }).evaluate((button) => {
          const box = button.getBoundingClientRect()
          const hit = button.ownerDocument.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          )
          const own = button.hasAttribute("disabled") ? button.closest("nav") : button
          return hit !== null && own !== null && own.contains(hit)
        }),
        name,
      ).toBe(true)

    await bar.getByRole("button", { name: "Next chapter: Deploy hello-world" }).click()
    const shown = page.locator(".runbook-page:not([hidden])")
    await expect(shown.getByRole("heading", { name: "Deploy the app" })).toBeVisible()
    await expect
      .poll(async () => ((await shown.boundingBox())?.y ?? Number.NaN) - paneBox.y)
      .toBeCloseTo(0, 0)
  })

  test("sign-in: credential blocks sign in for the commands of the next chapter, one of which shows once a login's project is known", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("sign-in")],
      env: {
        RUNBOOKS_FAKE_CREDENTIALS: "1",
        PROD_AWS_ACCESS_KEY_ID: "ASIAFAKE0001",
        PROD_AWS_SECRET_ACCESS_KEY: "fake-aws-role-0001",
        CI_ARM_CLIENT_SECRET: "fake-azure-secret-0001",
        PROD_GOOGLE_CREDENTIALS: "fake-google-key-0001",
        BOT_GITHUB_TOKEN: "fake-bot-token-0001",
        APP_GITHUB_TOKEN: "fake-github-token-0001",
        APP_GITLAB_TOKEN: "fake-gitlab-token-0001",
      },
    })
    await expectCleanRunbook(page)
    const bar = barOf(page)

    await bar.getByRole("button", { name: "Next chapter: Deploy" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Deploy")
    await expect(frameOf(page, "on_aws")).toBeVisible()
    await expect(frameOf(page, "in_project")).toBeHidden()
    await bar.getByRole("button", { name: "Previous chapter: Sign in" }).click()

    await trust(page)
    await expect(bar).toContainText("Chapter 1 of 2 · Sign in")

    for (const id of ["aws", "azure", "google", "git", "github", "gitlab"]) {
      const frame = frameOf(page, id)
      const signedIn = frame.getByText("Signed in.", { exact: true })
      const useIt = frame.getByRole("button", { name: "Use this login" })
      await expect(signedIn.or(useIt)).toBeVisible()
      if (await useIt.isVisible()) await useIt.click()
      await expect(signedIn).toBeVisible()
    }

    await bar.getByRole("button", { name: "Next chapter: Deploy" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Deploy")
    await expect(frameOf(page, "aws")).toBeHidden()
    for (const id of ["on_aws", "on_azure", "on_google", "on_git", "on_github", "on_gitlab"])
      await run(page, id)
    await expect(frameOf(page, "in_project")).toBeVisible()
    await run(page, "in_project")
  })

  test("keeps a block after the last chapter as far below the chapter's page links as they are below the chapter", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("after-chapters")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      [
        "# After the chapters",
        '<Chapter id="one" title="One">\n\n<Command id="first" title="First" command="echo one" />\n\n</Chapter>',
        '<Chapter id="two" title="Two">\n\n<Command id="second" title="Second" command="echo two" />\n\n</Chapter>',
        '<Command id="after" title="After every chapter" command="echo after" />',
      ].join("\n\n"),
    )
    const { page } = await launch({ args: [folder] })
    await expectCleanRunbook(page)
    const links = page.getByRole("navigation", { name: "Chapter pages" })
    const after = frameOf(page, "after")
    for (const chapter of ["One", "Two"]) {
      await expect(barOf(page)).toContainText(chapter)
      await expect(links).toBeVisible()
      await expect(after).toBeVisible()
      const above = await links.evaluate((nav) =>
        Number.parseFloat(getComputedStyle(nav).marginTop),
      )
      const linksBox = await links.boundingBox()
      const afterBox = await after.boundingBox()
      if (linksBox === null || afterBox === null)
        throw new Error("the links or the block have no box")
      expect(above).toBeGreaterThan(0)
      expect(afterBox.y - (linksBox.y + linksBox.height), chapter).toBeGreaterThanOrEqual(
        above - 0.5,
      )
      if (chapter === "One") await links.getByRole("button", { name: /Two/ }).click()
    }
  })

  test("misconfigured: each error with its line, and its content under it, in a chapter of its own", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const bar = barOf(page)
    const next = bar.getByRole("button", { name: /^Next chapter/ })

    await expect(bar).toContainText("Chapter 1 of 4 · Chapter 1")
    await expect(frameOf(page, "untitled")).toHaveAttribute("aria-label", "<Chapter> block")
    await expect(
      frameOf(page, "untitled").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText("Line 7: <Chapter> needs the `title` prop.")
    await expect(page.getByText("This chapter has no title.")).toBeVisible()

    await next.click()
    await expect(bar).toContainText("Chapter 2 of 4 · Chapter 2")
    await expect(
      frameOf(page, "blank").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText(
      'Line 13: the `title` prop of <Chapter>: it holds no text: name the chapter, such as title="Deploy"',
    )
    await expect(page.getByText("This chapter's title holds no text.")).toBeVisible()

    await next.click()
    await expect(bar).toContainText("Chapter 3 of 4 · Chapter 3")
    await expect(
      frameOf(page, "numbered").getByLabel("Configuration errors", { exact: true }),
    ).toContainText("Line 19: the `title` prop of <Chapter>: Expected string")
    await expect(page.getByText("This chapter's title is a number, not text.")).toBeVisible()

    await next.click()
    await expect(bar).toContainText("Chapter 4 of 4 · Fine")
    await expect(page.getByRole("region", { name: "Fine", exact: true })).toContainText(
      "The runbook's other chapters still work.",
    )
    await expect(frameOf(page, "still_runs")).toBeVisible()
    await expect(
      frameOf(page, "nested").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText(
      "Line 31: A <Chapter> must be at the top level of the runbook, not inside another block or chapter.",
    )
    await expect(page.getByText("A chapter inside another chapter.")).toBeVisible()
    await expect(await contents(page)).toHaveText([
      /Chapter 1$/,
      /Chapter 2$/,
      /Chapter 3$/,
      /Fine\s*0\/1$/,
    ])
  })
})
