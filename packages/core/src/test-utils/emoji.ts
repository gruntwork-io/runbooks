/** Built with fromCodePoint, so no file holds a joiner or a tag character as itself, which the scan of the repo's files finds. */
const sequence = (...codePoints: ReadonlyArray<number>): string =>
  String.fromCodePoint(...codePoints)

export const taggedFlag = (letters: string): string =>
  sequence(
    0x1f3f4,
    ...Array.from(letters, (letter) => 0xe0000 + (letter.codePointAt(0) ?? 0)),
    0xe007f,
  )

export const RAINBOW_FLAG = sequence(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)
export const FAMILY = sequence(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
export const FAMILY_OF_FOUR = sequence(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466)
export const WOMAN_TECHNOLOGIST = sequence(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb)
export const ENGLAND = taggedFlag("gbeng")

export const RECOMMENDED_SEQUENCES: ReadonlyArray<readonly [description: string, text: string]> = [
  ["a rainbow flag: a flag, U+FE0F, a joiner and a rainbow", RAINBOW_FLAG],
  ["a family: three joined people", FAMILY],
  ["a family of four", FAMILY_OF_FOUR],
  ["a woman technologist with a skin tone", WOMAN_TECHNOLOGIST],
  ["a heart on fire: a heart, U+FE0F and a flame", sequence(0x2764, 0xfe0f, 0x200d, 0x1f525)],
  [
    "a couple with a heart: U+FE0F beside a joiner, inside the sequence",
    sequence(0x1f469, 0x200d, 0x2764, 0xfe0f, 0x200d, 0x1f468),
  ],
  [
    "a pirate flag: a flag, a joiner, a skull and U+FE0F",
    sequence(0x1f3f4, 0x200d, 0x2620, 0xfe0f),
  ],
  ["England's flag, whose tag characters are format characters", ENGLAND],
  ["Scotland's flag", taggedFlag("gbsct")],
  ["Wales's flag", taggedFlag("gbwls")],
]
