import { describe, expect, it } from "bun:test"
import { buttonVariants } from "./button-variants.ts"

const VARIANTS = ["default", "destructive", "outline", "secondary", "ghost", "link"] as const

describe("the shared button's focus ring", () => {
  it.each(VARIANTS)("is 2 px of the ring's colour on a %s button", (variant) => {
    const ringed = buttonVariants({ variant })
      .split(/\s+/)
      .filter((name) => /(?:^|:)ring(?:-|$)/.test(name))
    expect(ringed.sort()).toEqual(["focus-visible:ring-2", "focus-visible:ring-ring"])
  })
})
