/** For getByRole: a button by the word seen on it. A step's is heard as the word, then its step's name; any other as the word alone. */
export const seenAs = (word: string) => ({
  name: new RegExp(`^${word.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")}(: |$)`, "u"),
})
