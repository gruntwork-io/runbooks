import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { expect, expectCleanRunbook, sizeWindow, test, trust } from "./fixtures.ts"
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
      case `${API}/orgs/zeta`:
        return [200, { login: "zeta" }]
      case page1("/orgs/zeta/repos"):
        return [200, MANY.map((name, at) => repo(100 + at, name, false, "main", "zeta"))]
      case page1("/repos/zeta/site-20/branches"):
        return [200, [{ name: "main" }]]
      case page1("/repos/zeta/site-20/tags"):
        return [200, []]
      default:
        return [404, { message: "Not Found" }]
    }
  })

const MANY = ["quartz", ...Array.from({ length: 30 }, (_, at) => `site-${at + 10}`)]

const repo = (
  id: number,
  name: string,
  hidden: boolean,
  defaultBranch: string,
  owner = "acme",
) => ({
  id,
  name,
  full_name: `${owner}/${name}`,
  private: hidden,
  default_branch: defaultBranch,
  owner: { id: 1, login: owner },
})

const signIn = async (page: Page, host: string) => {
  const git = blockOf(page, "git")
  await git.getByRole("tab", { name: "Personal Access Token" }).click()
  await git.getByLabel("GitHub host:").selectOption({ label: "Other instance…" })
  await git.getByRole("textbox", { name: "GitHub host" }).fill(host)
  await git.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
  await git.getByRole("button", { name: "Authenticate" }).click()
  await expect(git.getByText("Signed in.")).toBeVisible()
}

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

      await signIn(page, forge.host)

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

  test("open a list upwards from a field low in the smallest window, with the picked row and the search field in view, and keep it there when a search leaves one row", async ({
    launch,
  }) => {
    const forge = await instance()
    try {
      const { app, page } = await launch({
        args: [testdata("browsers")],
        env: { NODE_EXTRA_CA_CERTS: forge.ca },
      })
      await expectCleanRunbook(page)
      await trust(page)
      await sizeWindow(app, page, 1024, 600)
      await signIn(page, forge.host)
      const clone = blockOf(page, "clone")
      const options = page.getByRole("option")
      await clone.getByRole("button", { name: "Browse GitHub repositories" }).click()
      await open(clone.getByRole("combobox", { name: /Select organization/ }))
      await options.filter({ hasText: /^zeta$/ }).click()
      await open(clone.getByRole("combobox", { name: /Select repository/ }))
      await expect(options).toHaveText(MANY)
      await options.filter({ hasText: /^site-20$/ }).click()

      const field = clone.getByRole("combobox", { name: /site-20/ })
      await expect(field).toBeEnabled()
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await field.evaluate((box) => box.scrollIntoView({ block: "end" }))
      await field.click()
      const list = page.getByRole("dialog")
      const search = list.getByPlaceholder("Search repositories...")
      const boxOf = async (part: Locator) => {
        const box = await part.boundingBox()
        if (box === null) throw new Error("It isn't drawn.")
        return { top: box.y, bottom: box.y + box.height }
      }
      const placed = async () => {
        await list.evaluate(async (drawn) => {
          await Promise.allSettled(drawn.getAnimations().map(({ finished }) => finished))
        })
        const [own, closed] = [await boxOf(list), await boxOf(field)]
        expect(own.top, "the list's top is inside the window").toBeGreaterThanOrEqual(0)
        expect(own.bottom, "the list is above its field").toBeLessThanOrEqual(closed.top)
        expect(closed.top, "the field is low in the window").toBeGreaterThan(400)
        expect(closed.top, "the field is in the window").toBeLessThan(600)
        return own.top
      }
      await expect(search).toBeInViewport({ ratio: 0.9 })
      await expect(page.getByRole("option", { selected: true })).toHaveText("site-20")
      await expect(options.filter({ hasText: /^site-20$/ })).toBeInViewport({ ratio: 0.99 })
      const top = await placed()

      await search.fill("quartz")
      await expect(options).toHaveText(["quartz"])
      await expect(options).toBeInViewport({ ratio: 0.99 })
      await expect(search).toBeInViewport({ ratio: 0.9 })
      expect(await placed(), "the list stays where it opened").toBeCloseTo(top, 0)
    } finally {
      await forge.close()
    }
  })
})
