import fs from "node:fs"
import path from "node:path"
import { makeFakeFetch } from "./FakeFetch.ts"

/**
 * The committed test CA and its leaf for localhost, 127.0.0.1 and ::1
 * (scripts/gen-tls-fixtures.sh), as e2e/forge-stand-in.ts serves them.
 */
const TLS_FIXTURES = path.join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "testdata",
  "test-fixtures",
  "tls",
)

/** A request a stand-in got, with the headers that carry a forge token. */
export interface Got {
  readonly method: string
  readonly path: string
  readonly authorization: string | null
  readonly privateToken: string | null
  readonly body: string
}

/** What a stand-in answers `request` with; `origin` is its own. */
type Answer = (request: Request, origin: string) => Response | Promise<Response>

/**
 * A forge stood in for on 127.0.0.1 only, over https with the test CA's
 * leaf, or over plain http with `tls: false`, answering each request with
 * `answer`, until `stop`. It records each request it `got`, in order.
 */
export const serveForge = (answer: Answer, { tls = true }: { readonly tls?: boolean } = {}) => {
  const got: Got[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...(tls
      ? {
          tls: {
            key: fs.readFileSync(path.join(TLS_FIXTURES, "localhost-key.pem"), "utf8"),
            cert: fs.readFileSync(path.join(TLS_FIXTURES, "localhost-cert.pem"), "utf8"),
          },
        }
      : {}),
    fetch: async (request: Request): Promise<Response> => {
      got.push({
        method: request.method,
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        privateToken: request.headers.get("private-token"),
        body: await request.text(),
      })
      return answer(request, origin)
    },
  })
  const host: string = `127.0.0.1:${server.port}`
  const origin: string = `${tls ? "https" : "http"}://${host}`
  return { host, origin, got, stop: () => server.stop(true) }
}

/**
 * The real `fetch`, trusting the test CA as an app told to through
 * NODE_EXTRA_CA_CERTS does: every request goes out, redirects as its
 * caller says.
 */
export const trustingTestCa = (real: typeof fetch): typeof fetch => {
  const ca = fs.readFileSync(path.join(TLS_FIXTURES, "ca.pem"), "utf8")
  return makeFakeFetch((input, init) => real(input, { ...init, tls: { ca } }))
}
