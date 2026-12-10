import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import { expect, expectCleanRunbook, type LaunchOptions, test, trust } from "./fixtures.ts"

const RUNBOOK = path.join(import.meta.dirname, "runbooks", "concurrent")

const flagsFor = (testInfo: TestInfo) => {
  const folder = testInfo.outputPath("flags")
  fs.mkdirSync(folder, { recursive: true })
  const launchOptions: LaunchOptions = { args: [RUNBOOK], env: { CONCURRENT_FLAGS: folder } }
  return { flag: (name: string) => path.join(folder, name), launchOptions }
}

const frame = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const status = (block: Locator) => block.locator(".block-status")
const waiting = (block: Locator) => block.locator(".block-blockers li")

test.describe("blocks running at once", () => {
  test("runs a second block while the first runs: the second's run ends the first's wait", async ({
    launch,
  }, testInfo) => {
    const { flag, launchOptions } = flagsFor(testInfo)
    const { page } = await launch(launchOptions)
    await expectCleanRunbook(page)
    const waiter = frame(page, "waiter")
    const signaller = frame(page, "signaller")
    await trust(page)

    await waiter.getByRole("button", { name: "Run", exact: true }).click()
    await expect(status(waiter)).toHaveText("Running...")
    expect(fs.existsSync(flag("signal"))).toBe(false)

    await signaller.getByRole("button", { name: "Run", exact: true }).click()
    await expect(signaller).toHaveAttribute("data-status", "Done")
    await expect(waiter).toHaveAttribute("data-status", "Done")
    await expect(waiter).toHaveAttribute("data-outcome", "success")
  })

  test("stops one running block with its Stop, and the other keeps running", async ({
    launch,
  }, testInfo) => {
    const { flag, launchOptions } = flagsFor(testInfo)
    const { page } = await launch(launchOptions)
    const stopped = frame(page, "stopped")
    const survivor = frame(page, "survivor")
    await trust(page)

    await stopped.getByRole("button", { name: "Run", exact: true }).click()
    await expect(status(stopped)).toHaveText("Running...")
    await survivor.getByRole("button", { name: "Run", exact: true }).click()
    await expect(status(survivor)).toHaveText("Running...")

    await stopped.getByRole("button", { name: "Stop", exact: true }).click()
    await expect(status(stopped), "stopped by its Stop").toHaveText("Cancelled")
    await expect(status(survivor)).toHaveText("Running...")

    fs.writeFileSync(flag("release"), "")
    await expect(survivor).toHaveAttribute("data-status", "Done")
    await expect(survivor).toHaveAttribute("data-outcome", "success")
    await expect(status(stopped)).toHaveText("Cancelled")
  })

  test("a block waits while the block whose output it reads runs again, and its Cancel for that block leaves that block Cancelled, with the earlier run's output, which it reads", async ({
    launch,
  }, testInfo) => {
    const { flag, launchOptions } = flagsFor(testInfo)
    fs.writeFileSync(flag("produced-1"), "")
    const { page } = await launch(launchOptions)
    const producer = frame(page, "producer")
    const consumer = frame(page, "consumer")
    const cancelProducer = consumer.getByRole("button", { name: "Cancel producer", exact: true })
    await trust(page)

    await expect(waiting(consumer)).toHaveText(["producer to run successfully"])
    await expect(cancelProducer).toHaveCount(0)
    await expect(consumer.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

    await producer.getByRole("button", { name: "Run", exact: true }).click()
    await expect(producer).toHaveAttribute("data-status", "Done")
    await expect(producer.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "run 1",
    ])
    await expect(consumer).toHaveAttribute("data-status", "Idle")

    await producer.getByRole("button", { name: "Run", exact: true }).click()
    await expect(status(producer)).toHaveText("Running...")
    await expect.poll(() => fs.readFileSync(flag("runs"), "utf8")).toBe("2\n")
    await expect(waiting(consumer)).toHaveText(["producer to run successfully Cancel producer"])
    await expect(consumer.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

    await cancelProducer.click()
    await expect(producer).toHaveAttribute("data-status", "Failed")
    await expect(status(producer)).toHaveText(
      "Cancelled. Blocks that read this one still use its earlier outputs, and the cancelled run may have changed things.",
    )
    await expect(producer.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "run 1",
    ])
    await expect(consumer).toHaveAttribute("data-status", "Idle")

    await consumer.getByRole("button", { name: "Run", exact: true }).click()
    await expect(consumer).toHaveAttribute("data-status", "Done")
    await expect(consumer.getByLabel("Log output", { exact: true })).toHaveText("read run 1\n")
  })

  test("an exclusive block runs alone: it waits for a running block, which its Cancel there stops, and no other block starts while it runs", async ({
    launch,
  }, testInfo) => {
    const { flag, launchOptions } = flagsFor(testInfo)
    const { page } = await launch(launchOptions)
    const alone = frame(page, "alone")
    const waiter = frame(page, "waiter")
    const bystander = frame(page, "bystander")
    await trust(page)

    await waiter.getByRole("button", { name: "Run", exact: true }).click()
    await expect(status(waiter)).toHaveText("Running...")
    await expect(waiting(alone)).toHaveText([
      "waiter to finish: this block runs alone Cancel waiter",
    ])
    await expect(alone.getByRole("button", { name: "Run", exact: true })).toBeDisabled()
    await expect(bystander).toHaveAttribute("data-status", "Idle")

    await alone.getByRole("button", { name: "Cancel waiter", exact: true }).click()
    await expect(status(waiter)).toHaveText("Cancelled")
    await expect(alone).toHaveAttribute("data-status", "Idle")

    await alone.getByRole("button", { name: "Run", exact: true }).click()
    await expect(status(alone)).toHaveText("Running...")
    await expect(waiting(bystander)).toHaveText(["alone to finish: it runs alone Cancel alone"])
    await expect(bystander.getByRole("button", { name: "Check", exact: true })).toBeDisabled()
    await expect(status(waiter)).toHaveText("Cancelled")
    await expect(waiter.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

    fs.writeFileSync(flag("alone"), "")
    await expect(alone).toHaveAttribute("data-status", "Done")
    await expect(waiter.getByRole("button", { name: "Run", exact: true })).toBeVisible()
    await expect(bystander).toHaveAttribute("data-status", "Idle")
    await bystander.getByRole("button", { name: "Check", exact: true }).click()
    await expect(bystander).toHaveAttribute("data-status", "Done")
    await expect(bystander).toHaveAttribute("data-outcome", "success")
  })
})
