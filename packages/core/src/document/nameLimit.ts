export const MAX_NAME_CHARS = 100

export const nameTooLong = (name: string): string | undefined => {
  const chars = Array.from(name).length
  return chars > MAX_NAME_CHARS
    ? `is ${chars} characters long, and can have at most ${MAX_NAME_CHARS}`
    : undefined
}
