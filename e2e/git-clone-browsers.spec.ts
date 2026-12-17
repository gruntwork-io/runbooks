import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { forgeStandIn } from "./forge-stand-in.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-clone", "testdata", name)

const TYPED = "fake-typed-token-browsers-9f31"

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const open = async (combobox: Locator) => {
  await combobox.evaluate((box) => box.scrollIntoView({ block: "center" }))
  await combobox.click()
}

const API = "/api/v3"
const ORGS = `${API}/user/orgs?per_page=100&page=1`
const page1 = (resource: string) => `${API}${resource}?per_page=100&page=1`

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

      await expect(url).toBeVisible()
      await expect(browse).toHaveCount(0)

      const git = blockOf(page, "git")
      await git.getByRole("tab", { name: "Personal Access Token" }).click()
      await git.getByLabel("GitHub host:").selectOption({ label: "Other instance…" })
      await git.getByRole("textbox", { name: "GitHub host" }).fill(forge.host)
      await git.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
      await git.getByRole("button", { name: "Authenticate" }).click()
      await expect(git.getByText("Signed in.")).toBeVisible()

      await expect(browse).toBeVisible()
      await expect(url).toHaveAttribute("placeholder", `https://${forge.host}/org/repo.git`)
      const listed = () => forge.received.map(({ url: asked }) => asked)
      expect(listed()).toEqual([`${API}/user`])

      await browse.click()
      await open(clone.getByRole("combobox", { name: /Select organization/ }))
      const options = page.getByRole("option")
      await expect(options).toHaveText(["acme", "zeta"])
      await options.filter({ hasText: /^acme$/ }).click()
      await open(clone.getByRole("combobox", { name: /Select repository/ }))
      await expect(options).toHaveText(["infra", "secrets"])
      await expect(options.first().locator("svg.lucide-lock")).toHaveCount(0)
      await expect(options.last().locator("svg.lucide-lock")).toHaveCount(1)

      await options.filter({ hasText: /^infra$/ }).click()
      await expect(url).toHaveValue(`https://${forge.host}/acme/infra`)
      await clone.getByRole("button", { name: "Additional Settings" }).click()
      const ref = clone.getByRole("textbox", { name: /^Ref/ })
      await expect(ref).toHaveValue("main")
      await open(clone.getByRole("combobox", { name: /main/ }))
      await expect(options).toHaveText(["maindefault", "release", "v1.0.0"])
      await options.filter({ hasText: /^release$/ }).click()
      await expect(ref).toHaveValue("release")

      await open(clone.getByRole("combobox", { name: /infra/ }))
      await options.filter({ hasText: /^secrets$/ }).click()
      await expect(url).toHaveValue(`https://${forge.host}/acme/secrets`)
      await expect(ref).toHaveValue("trunk")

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

      const note = /not your GitHub sign-in/
      await url.fill("git@127.0.0.1:acme/infra.git")
      await expect(clone.getByText(note)).toBeVisible()
      await clone.getByRole("button", { name: "Use HTTPS URL" }).click()
      await expect(url).toHaveValue(`https://${forge.host}/acme/infra.git`)
      await expect(clone.getByText(note)).toHaveCount(0)
      await url.fill("git@elsewhere.example:acme/infra.git")
      await expect(clone.getByText(note)).toHaveCount(0)

      expect(secretsIn(await page.content(), [TYPED])).toEqual([])
      await app.close()
      expect(secretsIn(output(), [TYPED])).toEqual([])
      expect(filesHolding(userDataDir, [TYPED])).toEqual([])
    } finally {
      await forge.close()
    }
  })
})
