import { markedInvisible, markedOneLine } from "@runbooks/core/protocol"
import type { CheckFindings, ToolFinding } from "./results.ts"
import {
  isOptional,
  type Requirement,
  type Tool,
  type ToolList,
  toolsOf,
  versionCommand,
  writtenVersion,
} from "./toolList.ts"

export type GroupName = "fix" | "without" | "fine"
const GROUPS: ReadonlyArray<GroupName> = ["fix", "without", "fine"]
type Fault = Exclude<ToolFinding, { readonly status: "found" }>
type Place = ReadonlyArray<number>

export interface Folder {
  readonly label: string
  readonly path: string
}
export interface Advice {
  readonly paragraphs: ReadonlyArray<string>
  readonly folder?: Folder
}
interface PassedTool {
  readonly _tag: "Passed"
  readonly tool: Tool
  readonly place: Place
  readonly words: string
  readonly ran: boolean
  readonly path: string
}
interface UnneededTool {
  readonly _tag: "NotNeeded"
  readonly tool: Tool
  readonly place: Place
  readonly words: string
}
export interface FaultyTool {
  readonly _tag: "Faulty"
  readonly tool: Tool
  readonly place: Place
  readonly status: Fault["status"]
  readonly words: string
  readonly path?: string
  /** A sentence of Runbooks' own. What a tool printed is in `printed`. */
  readonly error?: string
  readonly printed?: string
  readonly more?: true
  readonly advice?: Advice
}
export interface UnmetList {
  readonly _tag: "AnyOf"
  readonly requirement: Extract<Requirement, { readonly _tag: "AnyOf" }>
  readonly at: number
  readonly tools: ReadonlyArray<FaultyTool>
}
export type Entry = PassedTool | UnneededTool | FaultyTool | UnmetList
export interface ToolGroup {
  readonly name: GroupName
  readonly entries: ReadonlyArray<Entry>
}

interface Checked {
  readonly tool: Tool
  readonly place: Place
  readonly found: ToolFinding
}
interface Placed {
  readonly requirement: Requirement
  readonly at: number
  readonly checked: ReadonlyArray<Checked>
}

function placedOf(list: ToolList, { tools }: CheckFindings): ReadonlyArray<Placed> | undefined {
  const placed = list.requirements.map((requirement, at): Placed => ({
    requirement,
    at,
    checked: toolsOf(requirement).flatMap((tool, inList) => {
      const found = Object.hasOwn(tools, tool.name) ? tools[tool.name] : undefined
      const place = requirement._tag === "Tool" ? [at] : [at, inList]
      return found === undefined ? [] : [{ tool, place, found }]
    }),
  }))
  const whole = placed.every((each) => each.checked.length === toolsOf(each.requirement).length)
  return whole ? placed : undefined
}
const groupOf = ({ requirement, checked }: Placed): GroupName =>
  checked.some(({ found }) => found.status === "found")
    ? "fine"
    : isOptional(requirement)
      ? "without"
      : "fix"

/** The only place that takes the tools out of the author's order. */
const inGroups = (placed: ReadonlyArray<Placed>) =>
  GROUPS.map((name) => ({ name, own: placed.filter((each) => groupOf(each) === name) })).filter(
    ({ own }) => own.length > 0,
  )

type Manager = "shims" | "fixed"
const FIXED = ["/mise/installs/", "/.nvm/versions/", "/fnm_multishells/"]
function managerOf(path: string): Manager | undefined {
  const folders = path.split("/").slice(0, -1)
  if (folders.includes("shims") && !folders.includes("scoop")) return "shims"
  return FIXED.some((part) => path.includes(part)) ? "fixed" : undefined
}
function shimsAdvice(repository: string | undefined, session: string | undefined): Advice {
  const picks =
    "This copy comes from a version manager, such as mise or asdf, which picks a version by folder."
  if (repository !== undefined)
    return {
      paragraphs: [
        `${picks} The check runs in the repository's folder, so a version set only in the runbook's folder has no effect.`,
        "In a terminal, go to the repository's folder and set the version there. For every folder: set your default version.",
      ],
      folder: { label: "Copy Repository Folder Path", path: repository },
    }
  return {
    paragraphs: [
      `${picks} The check runs in this session's folder, so a version set only in the runbook's folder has no effect.`,
      "For this session only: in a terminal, go to this session's folder and set the version there. A new session starts without it. For every folder: set your default version.",
    ],
    ...(session === undefined
      ? {}
      : { folder: { label: "Copy Session Folder Path", path: session } }),
  }
}
const NOTHING_INSTALLED =
  "A check installs nothing: if the version isn't installed, install it in a terminal first."
function adviser(repository: string | undefined, session: string | undefined) {
  const first = new Map<Manager, string>()
  const managedAdvice = (tool: Tool, manager: Manager): Advice => {
    const above = first.get(manager)
    if (above !== undefined)
      return {
        paragraphs: [
          `This copy comes from a version manager too. Set its version as described under ${above}.`,
        ],
      }
    first.set(manager, tool.name)
    return manager === "shims"
      ? shimsAdvice(repository, session)
      : {
          paragraphs: [
            "This copy comes from a version manager. Setting its version for one folder may have no effect here. Set your default version, then check again. If it still finds this one, quit Runbooks and open it again, from a new terminal if you started it from one.",
          ],
        }
  }
  return (tool: Tool, fault: Fault): Advice | undefined => {
    if (fault.status === "missing") return undefined
    const manager = managerOf(fault.path)
    if (manager === undefined) {
      if (fault.status === "wrongVersion")
        return {
          paragraphs: ["Change its version the way you installed it, such as with Homebrew."],
        }
      return fault.status === "broken" && fault.how === "printed"
        ? {
            paragraphs: [
              "What it printed usually says why. Installing it again is only one of the fixes.",
            ],
          }
        : undefined
    }
    const advice = managedAdvice(tool, manager)
    return fault.status === "broken"
      ? { ...advice, paragraphs: [NOTHING_INSTALLED, ...advice.paragraphs] }
      : advice
  }
}
function faultyOf({ tool, place }: Checked, fault: Fault, advice: Advice | undefined): FaultyTool {
  const common = { _tag: "Faulty" as const, tool, place, ...(advice && { advice }) }
  const command = markedOneLine(versionCommand(tool) ?? tool.name)
  switch (fault.status) {
    case "missing":
      return {
        ...common,
        status: fault.status,
        words: "Not found. It isn't installed, or its folder isn't on your PATH.",
      }
    case "wrongVersion":
      return {
        ...common,
        status: fault.status,
        path: fault.path,
        words: `Wrong version: you have ${fault.version}, and this runbook needs ${markedOneLine(writtenVersion(tool.version ?? ""))}.`,
      }
    case "unknownVersion": {
      const { printed = "", more } = fault
      const silent = fault.printed === "" && more !== true
      return {
        ...common,
        status: fault.status,
        path: fault.path,
        words: `Version unknown: "${command}" printed ${silent ? "nothing" : "no version number"}.`,
        ...(printed === "" ? {} : { printed: markedInvisible(printed) }),
        ...(more && { more }),
      }
    }
    case "broken": {
      const { how, error, more } = fault
      return {
        ...common,
        status: fault.status,
        path: fault.path,
        words: "Found, but it doesn't run.",
        ...(how === undefined || how === "printed"
          ? { printed: markedInvisible(error) }
          : { error: markedOneLine(error) }),
        ...(more && { more }),
      }
    }
  }
}
export function groupsOf(
  list: ToolList,
  findings: CheckFindings,
  sessionFolder?: string,
): ReadonlyArray<ToolGroup> | undefined {
  const placed = placedOf(list, findings)
  if (placed === undefined) return undefined
  const advise = adviser(findings.folder, sessionFolder)
  const entriesOf = ({ requirement, at, checked }: Placed): ReadonlyArray<Entry> => {
    const instead = checked.find(({ found }) => found.status === "found")?.tool.name
    if (instead !== undefined)
      return checked.map(({ tool, place, found }): Entry => {
        if (found.status !== "found")
          return {
            _tag: "NotNeeded",
            tool,
            place,
            words: `Not needed, because ${instead} was found.`,
          }
        const ran = tool.versionArgs !== undefined
        return {
          _tag: "Passed",
          tool,
          place,
          ran,
          path: found.path,
          words: found.version ?? (ran ? "It runs" : "Found, not run"),
        }
      })
    const tools = checked.flatMap((each) =>
      each.found.status === "found"
        ? []
        : [faultyOf(each, each.found, advise(each.tool, each.found))],
    )
    return requirement._tag === "Tool" ? tools : [{ _tag: "AnyOf", requirement, at, tools }]
  }
  return inGroups(placed).map(({ name, own }) => ({ name, entries: own.flatMap(entriesOf) }))
}
