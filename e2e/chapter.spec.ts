/**
 * Chapter in the window, end to end: each of Chapter's test runbooks
 * (blocks/chapter/testdata) opened in place, as a person reads it. The
 * window shows one chapter at a time, with the chapter bar, Contents and
 * links to the previous and next; each chapter draws its content as a
 * region named by its title, its title filled from the form it reads,
 * with no frame around it. The blocks inside a chapter are the runbook's:
 * one in a later chapter runs with the outputs of one in an earlier
 * chapter, and a link to a block in a hidden chapter shows that chapter
 * first. Credential blocks in one chapter sign in, with the fake
 * providers, for the commands of another. A misconfigured chapter shows its
 * error, with its line, and its content under it, and is still a chapter.
 *
 * The old app's check (web/e2e/chapters.spec.ts) runs on the `chapters`
 * runbook, the chapters feature demo on the blocks the registry has: the
 * bar, Contents's counts, the move by the links, and its runs across
 * chapters.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { resizeMainWindow } from "./main-process.ts"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", name))

/** The frame of the block with id `id`. */
const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** Runs the task with id `id` by its button, "Run" unless the task names its own, and waits until it is done. */
const run = async (page: Page, id: string, button = "Run") => {
  const block = frameOf(page, id)
  await block.getByRole("button", { name: button, exact: true }).click()
  await expect(block).toHaveAttribute("data-status", "Done")
  await expect(block).toHaveAttribute("data-outcome", "success")
}

/** The chapter bar. */
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapter bar" })

/** Opens Contents and returns its items. */
const contents = async (page: Page) => {
  await barOf(page).getByRole("button", { name: "Contents" }).click()
  return page.getByRole("menu", { name: "Contents" }).getByRole("menuitem")
}

test.describe("Chapter in the window", () => {
  test("chapters: one chapter at a time, with the chapter bar, Contents and links, whose blocks use each other's outputs", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("chapters")] })
    // web/e2e/chapters.spec.ts: no MDX errors.
    await expectCleanRunbook(page)
    await trust(page)
    const bar = barOf(page)

    // web/e2e/chapters.spec.ts: the first chapter shows, and a later one is hidden.
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    const setUp = page.getByRole("region", { name: "Set up", exact: true })
    await expect(setUp.getByRole("heading", { name: "Name the app" })).toBeVisible()
    await expect(page.getByRole("heading", { name: "Deploy the app" })).toBeHidden()
    // Content outside every chapter shows with each.
    const intro = page.getByText("Content outside every chapter, like this introduction")
    await expect(intro).toBeVisible()

    // The frame draws nothing around a chapter: its view draws all of it.
    await expect(frameOf(page, "set_up").locator(":scope > .block-header")).toHaveCount(0)
    await expect(
      frameOf(page, "set_up").getByRole("region", { name: "<Inputs> block" }),
    ).toBeVisible()

    // A link to a block in a hidden chapter shows that chapter first: the
    // Deploy chapter's command waits for the Set up chapter's.
    await bar.getByRole("button", { name: "Next chapter: Deploy hello-world" }).click()
    await expect(bar).toContainText("Chapter 2 of 3 · Deploy hello-world")
    await expect(page.locator(".runbook-page:not([hidden])")).toBeFocused()
    await frameOf(page, "deploy")
      .locator(".block-blockers")
      .getByRole("link", { name: "prepare" })
      .click()
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    await expect(frameOf(page, "prepare")).toBeInViewport()

    // web/e2e/chapters.spec.ts: the table of contents counts each chapter's
    // steps, the Verify chapter's Finish among them.
    await frameOf(page, "app").getByRole("button", { name: "Submit" }).click()
    // The Submit renews prepare's next run: a Run of the one drawn before it is refused.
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

    // web/e2e/chapters.spec.ts: the links at the chapter's end go to the next.
    await page
      .getByRole("navigation", { name: "Chapter pages" })
      .getByRole("button", { name: /Deploy/ })
      .click()
    await expect(bar).toContainText("Chapter 2 of 3 · Deploy hello-world")
    await expect(page.getByRole("heading", { name: "Name the app" })).toBeHidden()
    await expect(intro).toBeVisible()

    // web/e2e/chapters.spec.ts: the Deploy chapter's command gets the workspace the Set up chapter's
    // wrote, which its env shows before Run (:47).
    await expect(
      frameOf(page, "deploy").getByRole("region", { name: "Environment variables" }).locator("dd"),
    ).toHaveText(["hello-world", "/tmp/hello-world"])
    await run(page, "deploy")
    await expect(
      frameOf(page, "deploy").getByLabel("Outputs", { exact: true }).locator("dd"),
    ).toHaveText(["/tmp/hello-world"])
    await bar.getByRole("button", { name: "Next chapter: Verify" }).click()
    // verify is a Check: its button says "Check" (`TaskBlock.labels`), not "Run".
    await expect(frameOf(page, "verify").getByRole("button", { name: "Run" })).toHaveCount(0)
    await run(page, "verify", "Check")
    await expect(
      frameOf(page, "verify").getByLabel("Outputs", { exact: true }).locator("dd"),
    ).toHaveText(["up from /tmp/hello-world"])

    // Contents goes to the chapter picked.
    await (await contents(page)).filter({ hasText: "Set up" }).click()
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")

    // The bar stays at the top of the runbook's pane as it scrolls.
    // The window's least size.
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
    // Nothing covers the stuck bar: the narrow window's Markdown and Code
    // toggle has a row of its own above the pane.
    const toggle = await page
      .getByRole("group", { name: "Show the runbook or its files" })
      .boundingBox()
    if (toggle === null) throw new Error("the toggle has no box")
    expect(toggle.y + toggle.height).toBeLessThanOrEqual(paneBox.y)
    // What is at the middle of each of the bar's buttons is the button, or
    // for Previous, disabled in the first chapter and so not hit at all
    // (`pointer-events: none`), the bar.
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

    // A move from below the page's start brings the next page's start to the pane's top.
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
      // The fake providers, and the variables blocks/chapter/testdata/sign-in's "signed in" test case gives.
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

    // Untrusted, nothing has signed in: in the Deploy chapter the commands
    // wait for their logins, and the one inside the ShowWhen is hidden, as
    // `google`'s project is unknown.
    await bar.getByRole("button", { name: "Next chapter: Deploy" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Deploy")
    await expect(frameOf(page, "on_aws")).toBeVisible()
    await expect(frameOf(page, "in_project")).toBeHidden()
    await bar.getByRole("button", { name: "Previous chapter: Sign in" }).click()

    await trust(page)
    await expect(bar).toContainText("Chapter 1 of 2 · Sign in")

    // Each signs in with the login it finds, used as a person would use it.
    for (const id of ["aws", "azure", "google", "git", "github", "gitlab"]) {
      const frame = frameOf(page, id)
      const signedIn = frame.getByText("Signed in.", { exact: true })
      const useIt = frame.getByRole("button", { name: "Use this login" })
      await expect(signedIn.or(useIt)).toBeVisible()
      if (await useIt.isVisible()) await useIt.click()
      await expect(signedIn).toBeVisible()
    }

    // The Deploy chapter's commands each run with the login they name, and
    // the one inside the ShowWhen shows, as GoogleAuth is in the production project.
    await bar.getByRole("button", { name: "Next chapter: Deploy" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Deploy")
    await expect(frameOf(page, "aws")).toBeHidden()
    for (const id of ["on_aws", "on_azure", "on_google", "on_git", "on_github", "on_gitlab"])
      await run(page, id)
    await expect(frameOf(page, "in_project")).toBeVisible()
    await run(page, "in_project")
  })

  test("misconfigured: each error with its line, and its content under it, in a chapter of its own", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const bar = barOf(page)
    const next = bar.getByRole("button", { name: /^Next chapter/ })

    // An untitled chapter is named by its number.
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
    // A chapter inside another is an error, its content shown where it is.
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
