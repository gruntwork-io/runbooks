import fs from "node:fs"
import path from "node:path"

/** The first and last base64 characters depend on where the bytes sit in a longer value, so they are left off. */
function base64Cores(bytes: Buffer): ReadonlyArray<string> {
  return [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64")
    return encoded.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * (offset + bytes.length)) / 6))
  })
}

export function formsOf(
  secret: string,
): ReadonlyArray<{ readonly form: string; readonly text: string }> {
  const bytes = Buffer.from(secret, "utf8")
  const hex = bytes.toString("hex")
  const forms = [
    { form: "as typed", text: secret },
    ...base64Cores(bytes).map((text, offset) => ({ form: `base64, offset ${offset}`, text })),
    { form: "hex", text: hex },
    { form: "upper-case hex", text: hex.toUpperCase() },
    { form: "URL-escaped", text: encodeURIComponent(secret) },
    { form: "JSON-escaped", text: JSON.stringify(secret).slice(1, -1) },
  ]
  return forms.filter(
    ({ text }, at) => text !== "" && forms.findIndex((other) => other.text === text) === at,
  )
}

export const secretsIn = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.flatMap((secret) =>
    formsOf(secret)
      .filter((form) => text.includes(form.text))
      .map(({ form }) => `${secret} (${form})`),
  )

/** Throws if the folder holds no file, so an empty or wrong folder is not a pass. */
export const filesHolding = (folder: string, secrets: ReadonlyArray<string>) => {
  const files = fs
    .readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => fs.lstatSync(path.join(folder, file)).isFile())
  if (files.length === 0) throw new Error(`${folder} holds no file.`)
  const needles = secrets.flatMap((secret) =>
    formsOf(secret).flatMap(({ text }) => [
      Buffer.from(text, "utf8"),
      Buffer.from(text, "utf16le"),
    ]),
  )
  return files.filter((file) => {
    const bytes = fs.readFileSync(path.join(folder, file))
    return needles.some((needle) => bytes.includes(needle))
  })
}
