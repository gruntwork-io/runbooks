/**
 * Named setup sequences: the fixed steps that bring the app to where a
 * journey starts. Each step acts the way a user would and then checks the
 * state it should leave; the sequence stops at the first step whose state
 * doesn't appear. They're preconditions, never the behavior under test.
 */
import type { Page } from "@playwright/test"
import { UsageError } from "./args.ts"

interface Step {
  /** What the step does, as the user would put it. */
  readonly does: string
  /** The state it leaves, as the user would see it. */
  readonly leaves: string
  readonly act: (page: Page) => Promise<void>
  readonly check: (page: Page) => Promise<boolean>
}

export interface Sequence {
  readonly name: string
  readonly usage: string
  readonly endState: string
  readonly steps: (args: readonly string[]) => Step[]
}

const trustStep: Step = {
  does: "Click I trust this Runbook, if the runbook asks",
  leaves: "No trust prompt, so the blocks can run",
  act: async (page) => {
    const button = page.getByRole("button", { name: "I trust this Runbook" })
    if (await button.count()) await button.click()
  },
  check: async (page) =>
    (await page.getByRole("button", { name: "I trust this Runbook" }).count()) === 0,
}

export const SEQUENCES: readonly Sequence[] = [
  {
    name: "trust",
    usage: "setup trust",
    endState: "The runbook is trusted: no trust prompt, blocks can run.",
    steps: () => [trustStep],
  },
]

export function sequence(name: string | undefined): Sequence {
  const found = SEQUENCES.find((s) => s.name === name)
  if (found) return found
  throw new UsageError(
    name ? `No setup sequence "${name}".` : "Name a setup sequence.",
    `Sequences: ${SEQUENCES.map((s) => `${s.usage} (${s.endState})`).join(" | ")}`,
  )
}

/** Runs the steps in order, stopping at the first whose state doesn't appear. */
export async function run(page: Page, steps: readonly Step[]) {
  const done: string[] = []
  for (const step of steps) {
    try {
      await step.act(page)
    } catch (err) {
      if (err instanceof UsageError) throw err
      return {
        ok: false as const,
        done,
        failedAt: step.does,
        expected: step.leaves,
        error: String(err),
      }
    }
    const deadline = Date.now() + 5000
    let ok = false
    while (!ok && Date.now() < deadline) {
      ok = await step.check(page).catch(() => false)
      if (!ok) await page.waitForTimeout(200)
    }
    if (!ok) return { ok: false as const, done, failedAt: step.does, expected: step.leaves }
    done.push(step.does)
  }
  return { ok: true as const, done }
}
