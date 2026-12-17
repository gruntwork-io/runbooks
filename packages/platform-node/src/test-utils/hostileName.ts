import { MAX_ROW_NAME } from "@runbooks/core/credential/lifecycle"

export const HOSTILE_NAME = `Fa${String.fromCodePoint(0x202e)}k${String.fromCodePoint(0x200d)}e\u001B[2J\nx\uD800${"n".repeat(1_000)}`
export const MARKED_NAME_START = "Fa[U+202E]k[U+200D]e[U+001B][2J[U+000A]x[U+D800]"

export const isGivenAsName = (name: unknown): boolean =>
  typeof name === "string" &&
  name.startsWith(MARKED_NAME_START) &&
  name.length === MAX_ROW_NAME &&
  name.endsWith("n…")
