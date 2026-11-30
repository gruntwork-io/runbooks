/**
 * GitPullRequest's form: its fields' names, and how a run reads them.
 * The title and description fields are named for the provider's noun, as
 * today's form labels them ("PR Title", "MR Title").
 */
import { Redacted } from "effect"
import type { TaskValues } from "@runbooks/blocks-core/contract"

/** A git hosting provider the block opens a request on. */
export const PROVIDERS = ["github", "gitlab"] as const
export type Provider = (typeof PROVIDERS)[number]

/** What each provider calls the request, as today's block words it. */
export const NOUN = {
  github: { abbrev: "PR", lower: "pull request", title: "Pull Request" },
  gitlab: { abbrev: "MR", lower: "merge request", title: "Merge Request" },
} as const

/** The fields of a form whose noun is `abbrev`'s. */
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

/**
 * The noun the form is named for: the provider's, when the block names one
 * (the aliases lock it), else a pull request's, as today's form shows
 * before it knows the provider.
 */
export const formNoun = (provider: Provider | undefined) => NOUN[provider ?? "github"]

/** A text field's value, trimmed; empty when there is none. */
export const textOf = (values: TaskValues, name: string): string => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return typeof value === "string" ? value.trim() : ""
}

/** A multi-line text field's value as typed, only its ends trimmed of blank lines. */
export const bodyOf = (values: TaskValues, name: string): string => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return typeof value === "string" ? value.replace(/^\s*\n/, "").trimEnd() : ""
}

/** A list field's items, each trimmed, the empty ones left out. */
export const listOf = (values: TaskValues, name: string): ReadonlyArray<string> => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return Array.isArray(value)
    ? value.flatMap((item) => (typeof item === "string" && item.trim() !== "" ? [item.trim()] : []))
    : []
}

/** Whether a yes-or-no field holds yes. */
export const isSet = (values: TaskValues, name: string): boolean => {
  const held = values.get(name)
  return held !== undefined && Redacted.value(held) === true
}

/**
 * A prop as today's block reads it: each `\n` written in it is a line
 * break, since an MDX string attribute holds no newline of its own.
 */
export const unescapeNewlines = (written: string): string => written.replace(/\\n/g, "\n")
