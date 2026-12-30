import { Effect } from "effect"
import { useState } from "react"
import type { Refused } from "./following.ts"

let presses = 0

export const nextPress = (): number => (presses += 1)

export const numbered = (
  asked: Effect.Effect<string | undefined>,
  say: (press: number, line: string | undefined) => void,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const press = nextPress()
    return Effect.flatMap(asked, (line) => Effect.sync(() => say(press, line)))
  })

interface Line {
  readonly press: number
  readonly line: string | undefined
}
type Lines = ReadonlyMap<string, Line>

interface Said extends Line {
  readonly run?: boolean
}

const NOTHING: Line = { press: 0, line: undefined }
const NONE_REFUSED: Lines = new Map()

/** An answer says anew what became of each name it sent, and of no other. */
const refusedAfter = (
  before: Lines,
  press: number,
  sent: ReadonlyArray<string>,
  now: Refused,
): Lines => {
  const next = new Map(before)
  const told = [...sent.map((name) => [name, undefined] as const), ...Object.entries(now)]
  for (const [name, line] of told) {
    if ((before.get(name)?.press ?? 0) > press) continue
    next.delete(name)
    next.set(name, { press, line })
  }
  return next
}

/** Two runs go by arrival, since the engine answers a second one first. */
const saidAfter = (before: Said, press: number, line: string | undefined, run: boolean): Said => {
  if (run && before.run) return { press: Math.max(before.press, press), line, run }
  return before.line !== undefined && before.press > press ? before : { press, line, run }
}

/** Each name keeps its number, so an older answer can't bring its line back. */
const withoutLines = (before: Lines): Lines =>
  Array.from(before.values()).every(({ line }) => line === undefined)
    ? before
    : new Map(Array.from(before, ([name, { press }]) => [name, { press, line: undefined }]))

/** What a block's presses were answered. Two runs aside, an older press leaves a newer one's line. */
export function useAnswerLines() {
  const [said, setSaid] = useState<Said>(NOTHING)
  const [refused, setRefused] = useState<Lines>(NONE_REFUSED)
  return {
    said: said.line,
    refused: Array.from(refused.values(), ({ line }) => line).filter((line) => line !== undefined),
    say: (press: number, line: string | undefined, run = false) =>
      setSaid((before) => saidAfter(before, press, line, run)),
    refuse: (press: number, sent: ReadonlyArray<string>, now: Refused) =>
      setRefused((before) => refusedAfter(before, press, sent, now)),
    forgetSaid: () => setSaid(NOTHING),
    forgetRefused: () => setRefused(withoutLines),
  }
}

/** For presses that ask the same thing: the newest answered one's line, or none. */
export function useNewestAnswer() {
  const [said, setSaid] = useState<Line>(NOTHING)
  return {
    said: said.line,
    say: (press: number, line: string | undefined) =>
      setSaid((before) => (before.press > press ? before : { press, line })),
    forget: () => setSaid(NOTHING),
  }
}
