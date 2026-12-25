import fs from "node:fs"
import path from "node:path"
import {
  expect,
  expectCleanRunbook,
  test,
  trust,
  INSECURE_SESSION_KEY,
  filesNamed,
  writtenNamed,
} from "./fixtures.ts"

const GENERATE = path.join(import.meta.dirname, "..", "blocks", "template", "testdata", "generate")

test.describe("Template in the window", () => {
  test(
    "shows the template's variables as its form, and renders them into the generated folder on Generate, not before",
    { tag: "@packaged" },
    async ({ launch, userDataDir }) => {
      const { page } = await launch({ args: [GENERATE] })
      await expectCleanRunbook(page)
      const vpc = page.locator("#runbook-block-vpc")
      await trust(page)

      const name = vpc.getByRole("textbox", { name: "Vpc Name" })
      await expect(name).toHaveValue("main")
      await expect(vpc.getByRole("textbox", { name: "Cidr Block" })).toHaveValue("10.0.0.0/16")
      await name.fill("edge")
      await expect(vpc).toHaveAttribute("data-status", "Idle")
      expect(filesNamed(userDataDir, "main.tf")).toEqual([])

      await vpc.getByRole("button", { name: "Generate" }).click()
      await expect(vpc).toHaveAttribute("data-status", "Done")
      await expect(vpc).toHaveAttribute("data-outcome", "success")
      const written = writtenNamed(userDataDir, "main.tf")
      expect(written).toEqual([
        expect.stringMatching(/^v1\/sessions\/dirs\/[\w-]+\/generated\/main\.tf$/),
      ])
      const generated = path.join(userDataDir, path.dirname(written[0]!))
      expect(fs.readFileSync(path.join(generated, "main.tf"), "utf8")).toContain(
        'Name        = "edge"',
      )
      expect(fs.readFileSync(path.join(generated, "README.md"), "utf8")).toBe(
        "# edge\n\nA VPC for dev, on 10.0.0.0/16.\n",
      )
      expect(fs.readdirSync(generated).sort()).toEqual(["README.md", "main.tf"])
    },
  )

  test("takes every letter typed while it writes the changes by itself, and ends with the whole word written", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const runbook = testInfo.outputPath("many-files")
    fs.cpSync(GENERATE, runbook, { recursive: true })
    for (let file = 0; file < 150; file++)
      fs.writeFileSync(
        path.join(runbook, "templates", "vpc", `subnet-${file}.tf`),
        "# {{ .VpcName }}\n",
      )
    const { page } = await launch({ args: [runbook] })
    await expectCleanRunbook(page)
    const vpc = page.locator("#runbook-block-vpc")
    await trust(page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-outcome", "success", { timeout: 20_000 })
    const name = vpc.getByRole("textbox", { name: "Vpc Name" })
    await name.fill("")
    await name.evaluate((box) => {
      const block = box.closest<HTMLElement>("[data-status]")!
      const seen: { status: string | undefined; letters: number }[] = []
      Object.assign(globalThis, { seen })
      new MutationObserver(() => {
        const letters = (box as HTMLInputElement).value.length
        seen.push({ status: block.dataset["status"], letters })
      }).observe(block, { attributeFilter: ["data-status"] })
    })

    const [start, rest] = ["production-network", "-of-the-platform-team"]
    const word = `${start}${rest}`
    await name.pressSequentially(start)
    await vpc.and(page.locator('[data-status="Running"]')).waitFor()
    await name.pressSequentially(rest, { delay: 40 })
    await expect(name).toHaveValue(word)
    const main = path.join(userDataDir, writtenNamed(userDataDir, "main.tf")[0]!)
    await expect
      .poll(() => fs.readFileSync(main, "utf8"), { timeout: 20_000 })
      .toContain(`Name        = "${word}"`)
    await expect(vpc).toHaveAttribute("data-outcome", "success", { timeout: 20_000 })
    await expect(name).toHaveValue(word)
    const seen = await page.evaluate(
      () => (globalThis as unknown as { seen: { status: string; letters: number }[] }).seen,
    )
    const typedAcross = seen.some(
      ({ status, letters }, at) => status === "Running" && (seen[at + 1]?.letters ?? 0) > letters,
    )
    expect(typedAcross, `letters typed across a run: ${JSON.stringify(seen)}`).toBe(true)
  })

  test("writes nothing when a session it generated in comes back", async ({
    launch,
    userDataDir,
  }) => {
    const first = await launch({ args: [GENERATE], env: INSECURE_SESSION_KEY })
    const vpc = first.page.locator("#runbook-block-vpc")
    await trust(first.page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-status", "Done")
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const [written] = writtenNamed(userDataDir, "main.tf")
    const main = path.join(userDataDir, written!)
    fs.writeFileSync(main, "edited by hand\n")
    await first.app.close()

    const second = await launch({ args: [GENERATE], env: INSECURE_SESSION_KEY })
    await expect(second.page.locator("#runbook-block-vpc")).toHaveAttribute("data-status", "Done")
    await expect(second.page.locator("#runbook-block-vpc")).toHaveAttribute(
      "data-outcome",
      "success",
    )
    expect(fs.readFileSync(main, "utf8")).toBe("edited by hand\n")
  })
})
