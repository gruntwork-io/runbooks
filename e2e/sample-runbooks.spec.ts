import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import { resizeMainWindow } from "./main-process.ts"
import { expect, type Launched, patchedTestdata, test, trust, WIDE_WINDOW } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const patched = (testInfo: TestInfo, name: string) =>
  patchedTestdata(testInfo.outputPath("copy"), `sample-runbooks/${name}`, [`${name}.patch`])

const blockId = (written: string): string => written.replaceAll("-", "_")

const block = (page: Page, id: string) => page.locator(`#runbook-block-${blockId(id)}`)

async function wide({ app, page }: Launched): Promise<void> {
  await resizeMainWindow(app, WIDE_WINDOW.width, WIDE_WINDOW.height)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(WIDE_WINDOW.width)
}

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1", GITHUB_TOKEN: "fake-github-token-0001" }

const EMPTY_REPO = "https://github.com/gruntwork-test/empty-repo"

test.describe("the sample runbooks in the window", () => {
  test("next-app: signed in by GITHUB_TOKEN, it clones the prefilled URL from a local repository, and welcome-card's Generate shows WelcomeCard.tsx, with its Title, in the repository's Changed files", async ({
    launch,
  }, testInfo) => {
    const work = testInfo.outputPath("work")
    const home = path.join(work, "home")
    const seed = path.join(work, "seed")
    for (const dir of [home, seed]) fs.mkdirSync(dir, { recursive: true })
    const bare = path.join(fs.realpathSync(work), "empty-repo.git")
    const gitEnv = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Runbooks E2E",
      GIT_AUTHOR_EMAIL: "e2e@example.com",
      GIT_COMMITTER_NAME: "Runbooks E2E",
      GIT_COMMITTER_EMAIL: "e2e@example.com",
    }
    const git = (args: ReadonlyArray<string>, cwd: string) =>
      execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" })
    git(["init", "-q", "-b", "main"], seed)
    fs.writeFileSync(path.join(seed, "README.md"), "# empty\n")
    git(["add", "."], seed)
    git(["commit", "-q", "-m", "init"], seed)
    git(["clone", "-q", "--bare", seed, bare], work)

    const launched = await launch({
      args: [patched(testInfo, "next-app")],
      env: {
        ...DEV_MODE,
        HOME: home,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.file://${bare}.insteadOf`,
        GIT_CONFIG_VALUE_0: EMPTY_REPO,
        // Skips the login shell's environment, which would set these again.
        TERM_PROGRAM: "runbooks-e2e",
      },
    })
    const { page } = launched
    await wide(launched)
    await trust(page)
    await expect(block(page, "gh-auth").getByText("Signed in.")).toBeVisible()

    const clone = block(page, "clone-repo")
    await clone.getByRole("button", seenAs("Clone")).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    await expect(clone.getByLabel("Log output", { exact: true })).toContainText(
      "Clone complete: 1 file.",
    )

    const card = block(page, "welcome-card")
    await card.getByRole("textbox", { name: "Title" }).fill("Hello Next.js")
    await card.getByRole("button", seenAs("Generate")).click()
    await expect(card).toHaveAttribute("data-status", "Done")
    await expect(card).toHaveAttribute("data-outcome", "success")

    await page.getByRole("button", { name: "Changed files 1" }).click()
    await expect(
      page.getByRole("tree", { name: "Changed files", exact: true }).getByRole("treeitem"),
    ).toHaveText(["src", "components", "WelcomeCard.tsx"])
    const diff = page
      .getByTestId("diff-file-src/components/WelcomeCard.tsx")
      .filter({ visible: true })
    await expect(diff.getByRole("row").filter({ hasText: "title =" })).toHaveText(
      /\+\s*title = "Hello Next\.js",$/,
    )
  })
})
