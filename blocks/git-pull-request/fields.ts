import { Redacted } from "effect"
import type { TaskValues } from "@runbooks/blocks-core/contract"

export const PROVIDERS = ["github", "gitlab"] as const
export type Provider = (typeof PROVIDERS)[number]

export const NOUN = {
  github: { abbrev: "PR", lower: "pull request", title: "Pull Request" },
  gitlab: { abbrev: "MR", lower: "merge request", title: "Merge Request" },
} as const

export const fieldsFor = (abbrev: "PR" | "MR") =>
  ({
    title: `${abbrev}Title`,
    description: `${abbrev}Description`,
    labels: "labels",
    branchName: "branchName",
    commitMessage: "commitMessage",
    baseBranch: "baseBranch",
    replaceExistingBranch: "replaceExistingBranch",
  }) as const

export const COMMIT_SECTION = "Customize commit"

export const MAX_BRANCH_CHARS = 80

export const formNoun = (provider: Provider | undefined) => NOUN[provider ?? "github"]

export const textOf = (values: TaskValues, name: string): string => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return typeof value === "string" ? value.trim() : ""
}

export const bodyOf = (values: TaskValues, name: string): string => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return typeof value === "string" ? value.replace(/^\s*\n/, "").trimEnd() : ""
}

export const listOf = (values: TaskValues, name: string): ReadonlyArray<string> => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return Array.isArray(value)
    ? value.flatMap((item) => (typeof item === "string" && item.trim() !== "" ? [item.trim()] : []))
    : []
}

export const isSet = (values: TaskValues, name: string): boolean => {
  const held = values.get(name)
  return held !== undefined && Redacted.value(held) === true
}

/** An MDX string attribute reads no escapes: a backslash and an n arrive as written. */
export const unescapeNewlines = (written: string): string => written.replace(/\\n/g, "\n")
