/**
 * GitClone's form, as its run and its `paths` read it: the fields by name,
 * and the value each holds. The fields themselves are built from the props
 * in block.ts.
 */
import { Redacted } from "effect"
import type { TaskValues } from "@runbooks/blocks-core/contract"

/** Where the repository comes from: a clone, or a checkout already in the working folder. */
export const SOURCES = ["clone", "local"] as const
export type Source = (typeof SOURCES)[number]

/** The form's fields, by name: what a person sees as a label, an agent sets, and the run reads. */
export const FIELD = {
  source: "source",
  gitUrl: "gitUrl",
  ref: "ref",
  repoPath: "repoPath",
  localPath: "localPath",
  localCheckout: "localCheckout",
  /** A checkout anywhere on the person's machine, which the clone copies its commits from. */
  adoptCheckout: "adoptCheckout",
} as const

/** A field's text as the form holds it, trimmed: `""` for an empty one. */
export const textOf = (values: TaskValues, name: string): string => {
  const held = values.get(name)
  const value = held === undefined ? undefined : Redacted.value(held)
  return typeof value === "string" ? value.trim() : ""
}

/** The source the form holds. */
export const sourceOf = (values: TaskValues): Source =>
  textOf(values, FIELD.source) === "local" ? "local" : "clone"
