import { namedWord } from "../exec/blockEnv.ts"

export const SAID_CHARS = 60

export const said = (text: string): string => namedWord(text, SAID_CHARS)

export const saidInCode = (text: string): string => namedWord(text, SAID_CHARS, { inCode: true })

export const SAID_PATH_CHARS = 1_024

export const saidPath = (path: string): string => namedWord(path, SAID_PATH_CHARS)

export const saidBlock = (block: {
  readonly tag: string
  readonly id?: string
}): { readonly tag: string; readonly id?: string } => ({
  tag: said(block.tag),
  ...(block.id === undefined ? {} : { id: said(block.id) }),
})
