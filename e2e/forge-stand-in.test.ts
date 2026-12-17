import { expect, it } from "bun:test"
import fs from "node:fs"
import https from "node:https"
import { type Answer, forgeStandIn } from "./forge-stand-in.ts"

const ANSWERED_WITHIN_MS = 2_000
const CLOSES_WITHIN_MS = 1_000

const requestTo = (stand: Awaited<ReturnType<typeof forgeStandIn>>, url: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = https
      .get(
        `${stand.web}${url}`,
        { ca: fs.readFileSync(stand.ca), timeout: ANSWERED_WITHIN_MS },
        (response) => {
          let body = ""
          response.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }))
        },
      )
      .on("error", reject)
      .on("timeout", () => request.destroy(new Error("The stand-in gave no answer.")))
  })

it("answers 500 with the message of an answer that rejects", async () => {
  const stand = await forgeStandIn((): Promise<never> => Promise.reject(new Error("no answer")))
  try {
    const { status, body } = await requestTo(stand, "/user")
    expect({ status, message: (JSON.parse(body) as { message: string }).message }).toEqual({
      status: 500,
      message: "Error: no answer",
    })
  } finally {
    await stand.close()
  }
})

it("closes though a request's answer never settles", async () => {
  const never: Answer = () => new Promise(() => {})
  const stand = await forgeStandIn(never)
  const held = requestTo(stand, "/user").catch(() => undefined)
  while (stand.received.length === 0) await Bun.sleep(10)
  const closed = await Promise.race([
    stand.close().then(() => "closed"),
    Bun.sleep(CLOSES_WITHIN_MS).then(() => "still waiting"),
  ])
  expect(closed).toBe("closed")
  await held
})
