/**
 * A forge's API, stood in for in the test's own process: an HTTPS server
 * on 127.0.0.1 only, with the committed test CA's certificate, which only
 * the test's app trusts, through NODE_EXTRA_CA_CERTS. It records each
 * request it gets, so a test sees what was sent and with which token, and
 * answers each as the test says.
 */
import fs from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import path from "node:path"

export interface Received {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: string
}

type Reply = readonly [status: number, body: unknown, headers?: Readonly<Record<string, string>>]

export type Answer = (request: Received, web: string) => Reply | Promise<Reply>

const TLS_FIXTURES = path.join(import.meta.dirname, "..", "testdata", "test-fixtures", "tls")

export async function forgeStandIn(answer: Answer) {
  const received: Received[] = []
  const server = https.createServer(
    {
      key: fs.readFileSync(path.join(TLS_FIXTURES, "localhost-key.pem")),
      cert: fs.readFileSync(path.join(TLS_FIXTURES, "localhost-cert.pem")),
    },
    (request, response) => {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
      request.on("end", () => {
        const { method = "", url = "" } = request
        const got = { method, url, authorization: request.headers.authorization, body }
        received.push(got)
        const reply = ([status, value, headers = {}]: Reply) => {
          response.writeHead(status, { ...headers, "content-type": "application/json" })
          response.end(JSON.stringify(value))
        }
        void Promise.resolve(answer(got, web)).then(reply, (error: unknown) =>
          reply([500, { message: String(error) }]),
        )
      })
    },
  )
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  const web = `https://${host}`
  return {
    host,
    web,
    ca: path.join(TLS_FIXTURES, "ca.pem"),
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        // A request still held, its answer unsettled, would keep close waiting.
        server.closeAllConnections()
      }),
  }
}
