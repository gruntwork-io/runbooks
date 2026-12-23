import { expect, it } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { Predicate } from "effect"
import { blocksOf, folderOf, isAlias } from "@runbooks/blocks-core/registry"
import * as registry from "./index.ts"

const ONE_USER: Readonly<Record<string, string>> = {
  alwaysFindsSignIns: "another sign-in block whose provider looks for a login by itself",
  "children.ownForm": "one block's: only what is inside a Finish comes after the block it is in",
  finishesSession: "one block's: only a Finish says that the runbook is done",
  freshPath: "GitClone, for a git installed while the app is open",
  gitCredential: "AzureAuth, for repositories in Azure DevOps",
  inheritsFields: "one block's: the forms a Template names win over its own values",
  outsideState: "a task whose outputs tell of a cloud's resources, which change after its run",
  page: "one block's: a Chapter splits the document into pages",
  question: "GitPullRequest, for a branch that is already there",
  reach: "AwsAuth, for the accounts one sign-in reaches",
  repository: "a block that makes a repository from a template",
  runbookFileNoun: "Inputs, for a path that names a template's folder",
  runbookFilesFrom: "a block whose file names further files, as a script does those it sources",
  showWhen: "one block's: a ShowWhen holds the condition for what is inside it",
  "shown.nestedMarkdown": "a block whose YAML holds a text for each row",
  sourceFolders: "a task whose files in the runbook name folders to take files from",
  "taskProp.older": "one block's: earlier versions had two props that named a git sign-in",
  templates: "a task that writes a rendered file to a path the author gives",
  "viewData.pass": "a display block that draws a form's values",
  "viewData.passes": "a display block that draws a form's values",
  writtenChecks: "another sign-in block that pins a URL",
}

const KEYED_BY_PROPS: ReadonlyArray<string> = ["references", "templates"]

const TOYS = path.join(import.meta.dir, "../baseline/gate/toys")
const isToy = (tag: string): boolean => existsSync(path.join(TOYS, `${folderOf(tag)}.patch`))

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && Object.getPrototypeOf(value) === Object.prototype

const usersOf = new Map<string, Set<string>>()
const record = (member: string, tag: string) =>
  usersOf.set(member, (usersOf.get(member) ?? new Set()).add(tag))
for (const [tag, entry] of Object.entries(registry)) {
  if (isAlias(entry) || isToy(tag)) continue
  for (const block of blocksOf(registry, tag))
    for (const [member, value] of Object.entries(block)) {
      if (value === undefined) continue
      record(member, tag)
      if (KEYED_BY_PROPS.includes(member) || !isPlain(value)) continue
      for (const [part, inner] of Object.entries(value))
        if (inner !== undefined) record(`${member}.${part}`, tag)
    }
}

const hasOneUser = (member: string): boolean => usersOf.get(member)?.size === 1
const byOneBlock = [...usersOf.keys()].filter((member) => {
  const [whole = "", part] = member.split(".")
  return hasOneUser(member) && (part === undefined || !hasOneUser(whole))
})

const saysWho = (why: string): boolean =>
  /^(?:one block's: |an? |another )\S/u.test(why) ||
  Object.hasOwn(registry, why.slice(0, why.indexOf(", ")))

it("names each member of the block contract only one block sets, with its next user or why it has none", () => {
  expect({
    unnamed: byOneBlock
      .filter((member) => !Object.hasOwn(ONE_USER, member))
      .map((member) => `${member}, only ${[...(usersOf.get(member) ?? [])].join()}`),
    notOneBlocks: Object.keys(ONE_USER).filter((member) => !byOneBlock.includes(member)),
    withNoReason: Object.keys(ONE_USER).filter((member) => !saysWho(ONE_USER[member] ?? "")),
  }).toEqual({ unnamed: [], notOneBlocks: [], withNoReason: [] })
})
