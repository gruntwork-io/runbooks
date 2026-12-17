import { Redacted } from "effect"
import type { TaskValues } from "@runbooks/blocks-core/contract"

export const SOURCES = ["clone", "local"] as const
export type Source = (typeof SOURCES)[number]

export const FIELD = {
  source: "source",
  gitUrl: "gitUrl",
  ref: "ref",
  repoPath: "repoPath",
  localPath: "localPath",
  localCheckout: "localCheckout",
  adoptCheckout: "adoptCheckout",
} as const

export const textOf = (values: TaskValues, name: string): string => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return typeof value === "string" ? value.trim() : ""
}

export const sourceOf = (values: TaskValues): Source =>
  textOf(values, FIELD.source) === "local" ? "local" : "clone"
