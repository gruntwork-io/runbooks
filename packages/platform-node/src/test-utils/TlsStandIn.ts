import fs from "node:fs"
import path from "node:path"
import { makeFakeFetch } from "./FakeFetch.ts"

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

export interface Got {
  readonly method: string
  readonly path: string
  readonly authorization: string | null
  readonly privateToken: string | null
  readonly body: string
}

type Answer = (request: Request, origin: string) => Response | Promise<Response>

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

export const trustingTestCa = (real: typeof fetch): typeof fetch => {
  const ca = fs.readFileSync(path.join(TLS_FIXTURES, "ca.pem"), "utf8")
  return makeFakeFetch((input, init) => real(input, { ...init, tls: { ca } }))
}
