/**
 * GitClone's repository browsers and the note under its Git URL, in the
 * window, end to end: the block's test runbook
 * (blocks/git-clone/testdata/browsers) opened in place and trusted, a
 * GitHub instance signed in to with a token typed under Other instance…,
 * and that instance's API an HTTPS server in this process, on 127.0.0.1
 * only, with the committed test CA's certificate, which the app trusts
 * through NODE_EXTRA_CA_CERTS (e2e/forge-stand-in.ts). It records each
 * request, so the test sees which token each got.
 *
 * The button under Git URL, only once the sign-in is done; what the three
 * lists show; what picking fills in the form; the note under an SSH URL on
 * the instance's host, and the button that rewrites it; and that the token
 * is in no page, output or file the app left.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { forgeStandIn } from "./forge-stand-in.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-clone", "testdata", name)

/** The token typed in, which nothing else holds. */
const TYPED = "fake-typed-token-browsers-9f31"

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/**
 * Opens `combobox` with its box in the middle of the window: a list opens
 * below its box, as today's does, and one opened near the window's foot
 * runs past it.
 */
const open = async (combobox: Locator) => {
  await combobox.evaluate((box) => box.scrollIntoView({ block: "center" }))
  await combobox.click()
}

const API = "/api/v3"
const ORGS = `${API}/user/orgs?per_page=100&page=1`
const page1 = (resource: string) => `${API}${resource}?per_page=100&page=1`

/** The instance's API: a user, two organizations, one with a public and a private repository. */
const instance = () =>
  forgeStandIn(({ method, url }) => {
    if (method !== "GET") return [404, { message: "Not Found" }]
    switch (url) {
      case `${API}/user`:
        return [200, { login: "octo-e2e", name: "Octo E2E" }]
      case ORGS:
        return [
          200,
          [
            { id: 2, login: "zeta", description: null },
            { id: 1, login: "acme", description: null },
          ],
        ]
      case `${API}/orgs/acme`:
        return [200, { login: "acme" }]
      case page1("/orgs/acme/repos"):
        return [200, [repo(11, "secrets", true, "trunk"), repo(10, "infra", false, "main")]]
      case page1("/repos/acme/infra/branches"):
        return [200, [{ name: "main" }, { name: "release" }]]
      case page1("/repos/acme/infra/tags"):
        return [200, [{ name: "v1.0.0" }]]
      case page1("/repos/acme/secrets/branches"):
        return [200, [{ name: "trunk" }]]
      case page1("/repos/acme/secrets/tags"):
        return [200, []]
      default:
        return [404, { message: "Not Found" }]
    }
  })

/** A repository as GitHub lists one. */
const repo = (id: number, name: string, hidden: boolean, defaultBranch: string) => ({
  id,
  name,
  full_name: `acme/${name}`,
  private: hidden,
  default_branch: defaultBranch,
  owner: { id: 1, login: "acme" },
})

test.describe("GitClone's repository browsers in the window", () => {
  test("browse the account signed in to, fill the Git URL and the Ref, and say an SSH URL on its host doesn't use the sign-in", async ({
    launch,
    userDataDir,
  }) => {
    const forge = await instance()
    try {
      const { app, page, output } = await launch({
        args: [testdata("browsers")],
        env: { NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)
      const clone = blockOf(page, "clone")
      const url = clone.getByRole("textbox", { name: /^Git URL/ })
      const browse = clone.getByRole("button", { name: "Browse GitHub repositories" })

      // Waiting for the sign-in, the block has no account to browse.
      await expect(url).toBeVisible()
      await expect(browse).toHaveCount(0)

      // Sign in to the instance with the token typed, at the host typed.
      const git = blockOf(page, "git")
      await git.getByRole("tab", { name: "Personal Access Token" }).click()
      await git.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await git.getByRole("button", { name: "Authenticate" }).click()
      await git.getByRole("button", { name: "Other instance…" }).press("Enter")
      await git.getByRole("textbox", { name: "Host" }).fill(forge.host)
      await git.getByRole("button", { name: "Use" }).click()
      await expect(git.getByText("Signed in.")).toBeVisible()

      // The button, and the instance's own URL in the empty box.
      await expect(browse).toBeVisible()
      await expect(url).toHaveAttribute("placeholder", `https://${forge.host}/org/repo.git`)
      const listed = () => forge.received.map(({ url: asked }) => asked)
      expect(listed()).toEqual([`${API}/user`])

      // Opened, it lists the organizations by name; picking one lists its repositories.
      await browse.click()
      await open(clone.getByRole("combobox", { name: /Select organization/ }))
      const options = page.getByRole("option")
      await expect(options).toHaveText(["acme", "zeta"])
      await options.filter({ hasText: /^acme$/ }).click()
      await open(clone.getByRole("combobox", { name: /Select repository/ }))
      await expect(options).toHaveText(["infra", "secrets"])
      await expect(options.first().locator("svg.lucide-lock")).toHaveCount(0)
      await expect(options.last().locator("svg.lucide-lock")).toHaveCount(1)

      // Picking a repository fills the URL, and the Ref with its default branch.
      await options.filter({ hasText: /^infra$/ }).click()
      await expect(url).toHaveValue(`https://${forge.host}/acme/infra`)
      await clone.getByRole("button", { name: "Additional Settings" }).click()
      const ref = clone.getByRole("textbox", { name: /^Ref/ })
      await expect(ref).toHaveValue("main")
      await open(clone.getByRole("combobox", { name: /main/ }))
      await expect(options).toHaveText(["maindefault", "release", "v1.0.0"])
      await options.filter({ hasText: /^release$/ }).click()
      await expect(ref).toHaveValue("release")

      // Another repository clears that ref and takes its own default branch.
      await open(clone.getByRole("combobox", { name: /infra/ }))
      await options.filter({ hasText: /^secrets$/ }).click()
      await expect(url).toHaveValue(`https://${forge.host}/acme/secrets`)
      await expect(ref).toHaveValue("trunk")

      // Every request carried the token typed, and only the lists asked for were made.
      expect(forge.received.every(({ authorization }) => authorization === `Bearer ${TYPED}`)).toBe(
        true,
      )
      expect(listed()).toEqual([
        `${API}/user`,
        ORGS,
        `${API}/orgs/acme`,
        page1("/orgs/acme/repos"),
        page1("/repos/acme/infra/branches"),
        page1("/repos/acme/infra/tags"),
        page1("/repos/acme/secrets/branches"),
        page1("/repos/acme/secrets/tags"),
      ])

      // An SSH URL on the instance's host uses SSH keys: the note says so, and rewrites the URL.
      const note = /not your GitHub sign-in/
      await url.fill("git@127.0.0.1:acme/infra.git")
      await expect(clone.getByText(note)).toBeVisible()
      await clone.getByRole("button", { name: "Use HTTPS URL" }).click()
      await expect(url).toHaveValue(`https://${forge.host}/acme/infra.git`)
      await expect(clone.getByText(note)).toHaveCount(0)
      await url.fill("git@elsewhere.example:acme/infra.git")
      await expect(clone.getByText(note)).toHaveCount(0)

      // The token is in no page, main's output or file the app left.
      expect(secretsIn(await page.content(), [TYPED])).toEqual([])
      await app.close()
      expect(secretsIn(output(), [TYPED])).toEqual([])
      expect(filesHolding(userDataDir, [TYPED])).toEqual([])
    } finally {
      await forge.close()
    }
  })
})
