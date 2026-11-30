/**
 * Where the auth specs look for a secret: a page's text, a message, a log,
 * a user data folder. A secret can leak encoded as well as typed, so each
 * is looked for in every form a store or a message is likely to give it
 * (`formsOf`), the baseline gate's check (index row 1236). Its tests are
 * baseline/gate/secrets.test.ts, as unit tests skip e2e/.
 */
import fs from "node:fs"
import path from "node:path"

/**
 * The base64 characters `bytes` alone decide when they start 0, 1 or 2
 * bytes into an encoded run: where they sit in a longer value decides
 * their first and last characters, so those are left off. A value whose
 * last few bits alone differ from them reads as them.
 */
function base64Cores(bytes: Buffer): ReadonlyArray<string> {
  return [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64")
    return encoded.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * (offset + bytes.length)) / 6))
  })
}

/**
 * The forms `secret` may take in text, each once: as typed, base64 at each
 * of the three alignments, hex in either case, URL-escaped and
 * JSON-escaped.
 */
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

/** Which of `secrets` `text` holds, in any of its forms, each as "secret (form)". */
export const secretsIn = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.flatMap((secret) =>
    formsOf(secret)
      .filter((form) => text.includes(form.text))
      .map(({ form }) => `${secret} (${form})`),
  )

/**
 * The files under `folder`, by their path in it, that hold any of
 * `secrets`, in any of its forms, in UTF-8 or in UTF-16, as Chromium keeps
 * some of its strings. Throws if the folder holds no file, so an empty or
 * wrong folder is not a pass.
 */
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
