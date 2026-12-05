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

/** A request the stand-in got. */
export interface Received {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: string
}

/** A status, a JSON body, and any headers besides its content type. */
type Reply = readonly [status: number, body: unknown, headers?: Readonly<Record<string, string>>]

/**
 * What the stand-in answers `request` with, at once or once its promise
 * settles: a test holds an answer while another block runs. `web` is its
 * origin, which an answer may link to. A promise that rejects answers 500
 * with its message, and `close` ends a request whose promise never settles.
 */
export type Answer = (request: Received, web: string) => Reply | Promise<Reply>

/**
 * The committed test CA and its leaf for localhost, 127.0.0.1 and ::1
 * (scripts/gen-tls-fixtures.sh). Only a test's app that is told to trusts the CA.
 */
const TLS_FIXTURES = path.join(import.meta.dirname, "..", "testdata", "test-fixtures", "tls")

/**
 * The stand-in, answering each request with `answer`, until `close`: its
 * `host` (127.0.0.1 and its port), its `web` origin, the CA file a launch
 * names in NODE_EXTRA_CA_CERTS, and what it `received`, in order.
 */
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
  // The loopback address alone, which the leaf certificate names: no other
  // interface, so nothing off this machine reaches the stand-in.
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
