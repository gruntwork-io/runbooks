import { Result, Schema } from "effect"

const ADJECTIVES = [
  "agile",
  "amber",
  "ardent",
  "bold",
  "brave",
  "breezy",
  "bright",
  "brisk",
  "calm",
  "candid",
  "cheerful",
  "clever",
  "cosmic",
  "cozy",
  "crisp",
  "curious",
  "dapper",
  "daring",
  "deft",
  "eager",
  "earnest",
  "elegant",
  "fearless",
  "fluffy",
  "friendly",
  "gentle",
  "gleaming",
  "golden",
  "graceful",
  "happy",
  "hardy",
  "honest",
  "humble",
  "jolly",
  "jovial",
  "keen",
  "kind",
  "lively",
  "lucid",
  "lucky",
  "mellow",
  "merry",
  "mighty",
  "modest",
  "nimble",
  "noble",
  "patient",
  "peppy",
  "placid",
  "plucky",
  "polite",
  "proud",
  "quick",
  "quiet",
  "radiant",
  "rapid",
  "relaxed",
  "sage",
  "serene",
  "shiny",
  "silver",
  "sleek",
  "snappy",
  "spry",
  "steady",
  "sturdy",
  "sunny",
  "swift",
  "tidy",
  "trusty",
  "upbeat",
  "valiant",
  "vivid",
  "warm",
  "witty",
  "zesty",
] as const

const NOUNS = [
  "acorn",
  "anchor",
  "arrow",
  "badger",
  "beacon",
  "birch",
  "breeze",
  "bridge",
  "brook",
  "canyon",
  "cedar",
  "cello",
  "cloud",
  "comet",
  "compass",
  "coral",
  "cove",
  "creek",
  "delta",
  "dune",
  "eagle",
  "elephant",
  "ember",
  "falcon",
  "fern",
  "fjord",
  "forest",
  "garden",
  "glacier",
  "harbor",
  "heron",
  "island",
  "juniper",
  "kettle",
  "kite",
  "lagoon",
  "lantern",
  "ledger",
  "lighthouse",
  "maple",
  "meadow",
  "mesa",
  "meteor",
  "mountain",
  "nebula",
  "oasis",
  "orchard",
  "otter",
  "pebble",
  "pine",
  "planet",
  "pond",
  "prairie",
  "quartz",
  "quill",
  "rain",
  "reef",
  "ridge",
  "river",
  "rocket",
  "sail",
  "sparrow",
  "spruce",
  "summit",
  "sunrise",
  "thicket",
  "thunder",
  "tundra",
  "valley",
  "violin",
  "walnut",
  "wave",
  "willow",
  "window",
  "yarn",
  "zebra",
] as const

export const SESSION_NAME_MAX_LENGTH = 63

const SESSION_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const SessionName = Schema.String.check(
  Schema.isMaxLength(SESSION_NAME_MAX_LENGTH),
  Schema.isPattern(SESSION_NAME, { expected: "a session name" }),
).pipe(Schema.brand("SessionName"))
export type SessionName = typeof SessionName.Type

const toName = Schema.decodeSync(SessionName)

/** A name is 1 to 63 lowercase letters, digits and hyphens, with a letter or digit at each end and no two hyphens in a row. */
export function sessionNameProblem(name: string): string | undefined {
  if (name === "") return "Enter a name."
  if (name.length > SESSION_NAME_MAX_LENGTH) {
    return `A session name can be at most ${SESSION_NAME_MAX_LENGTH} characters.`
  }
  if (!SESSION_NAME.test(name)) {
    return "Use lowercase letters, digits and hyphens, with a letter or digit at each end and no two hyphens in a row."
  }
  return undefined
}

export const sessionNameOf = (name: string): Result.Result<SessionName, string> => {
  const problem = sessionNameProblem(name)
  return problem === undefined ? Result.succeed(toName(name)) : Result.fail(problem)
}

const PLAIN_CANDIDATES = 10

const HIGHEST_SUFFIX = 20

export function sessionNameCandidates(random: () => number, uniqueSuffix: string): SessionName[] {
  const pair = () => `${pick(ADJECTIVES, random)}-${pick(NOUNS, random)}`
  const plain = Array.from({ length: PLAIN_CANDIDATES }, pair)
  const base = pair()
  const numbered = Array.from({ length: HIGHEST_SUFFIX - 1 }, (_, i) => `${base}-${i + 2}`)
  return [...plain, ...numbered, `${base}-${uniqueSuffix}`].map((name) => toName(name))
}

function pick(words: readonly string[], random: () => number): string {
  return words[Math.min(Math.floor(random() * words.length), words.length - 1)]!
}
