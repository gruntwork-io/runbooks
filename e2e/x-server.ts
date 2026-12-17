/** An X server started without -noreset resets when its last client leaves, closing any connection not yet set up, which kills a launch. */
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

const REPLY_WITHIN = 5_000

/** Set up sooner, B could run before the server acts on A leaving, and then no reset follows. */
const RESET_WITHIN = 1_000

/** The only authorization the check sends: what xvfb-run's `xauth add` writes. */
const COOKIE_NAME = "MIT-MAGIC-COOKIE-1"

/** Xauthority families (Xauth.h): an entry for this host's local connections, and one for any. */
const FAMILY_LOCAL = 256
const FAMILY_WILD = 65535

type SetUp = "success" | "failed" | "authenticate" | "closed"

type Connected = { readonly socket: net.Socket } | { readonly failed: string }

export default async function checkXServer(): Promise<void> {
  const display = process.env.DISPLAY
  if (process.platform !== "linux" || display === undefined) return
  const local = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display)
  if (local === null) return
  const [, number = ""] = local
  const socketPath = `/tmp/.X11-unix/X${number}`
  const request = setupRequest(cookieFor(number))

  const skip = (reason: string) =>
    console.warn(`Did not check the X server on DISPLAY=${display}: ${reason}.`)
  const opened: net.Socket[] = []
  try {
    // B is queued before A's setup is sent, so the server accepts B no later than it reads A's setup.
    const connectedA = await connect(socketPath)
    if ("failed" in connectedA)
      return skip(`connecting to ${socketPath} failed with ${connectedA.failed}`)
    const a = connectedA.socket
    opened.push(a)
    const connectedB = await connect(socketPath)
    if ("failed" in connectedB)
      return skip(`connecting to ${socketPath} failed with ${connectedB.failed}`)
    const b = connectedB.socket
    opened.push(b)
    const first = await setUp(a, request, display)
    if (first !== "success") return skip(`it answered the check's connection with "${first}"`)
    a.destroy()
    if (await closedWithin(b, RESET_WITHIN))
      throw new Error(
        `The X server on DISPLAY=${display} resets when its last client leaves, closing a connection it is still setting up: a launch connecting as the other worker's app quits would fail with "Missing X server or $DISPLAY". Start it with -noreset, as in xvfb-run --server-args="-screen 0 1280x1024x24 -noreset".`,
      )
    const second = await setUp(b, request, display)
    if (second !== "success")
      throw new Error(
        `The X server on DISPLAY=${display} answered a second connection with "${second}" after the first left.`,
      )
  } finally {
    for (const socket of opened) socket.destroy()
  }
}

function cookieFor(number: string): Buffer | undefined {
  const file = process.env.XAUTHORITY ?? path.join(os.homedir(), ".Xauthority")
  if (!fs.existsSync(file)) return undefined
  const data = fs.readFileSync(file)
  let at = 0
  const field = (): Buffer => {
    const length = data.readUInt16BE(at)
    const value = data.subarray(at + 2, at + 2 + length)
    at += 2 + length
    return value
  }
  while (at < data.length) {
    const family = data.readUInt16BE(at)
    at += 2
    const address = field().toString()
    const entryNumber = field().toString()
    const name = field().toString()
    const value = field()
    const forThisHost =
      family === FAMILY_WILD || (family === FAMILY_LOCAL && address === os.hostname())
    if (forThisHost && entryNumber === number && name === COOKIE_NAME) return value
  }
  return undefined
}

function setupRequest(cookie: Buffer | undefined): Buffer {
  const name = cookie === undefined ? Buffer.alloc(0) : Buffer.from(COOKIE_NAME)
  const data = cookie ?? Buffer.alloc(0)
  const prefix = Buffer.alloc(12)
  prefix.write("l", 0)
  prefix.writeUInt16LE(11, 2)
  prefix.writeUInt16LE(0, 4)
  prefix.writeUInt16LE(name.length, 6)
  prefix.writeUInt16LE(data.length, 8)
  return Buffer.concat([prefix, padded(name), padded(data)])
}

function padded(bytes: Buffer): Buffer {
  return Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)])
}

function connect(socketPath: string): Promise<Connected> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath)
    const onError = (error: NodeJS.ErrnoException) =>
      resolve({ failed: error.code ?? error.message })
    socket.once("error", onError)
    socket.once("connect", () => {
      socket.off("error", onError)
      // A write to a connection the server closed fails with EPIPE; its "close" event follows.
      socket.on("error", () => {})
      resolve({ socket })
    })
  })
}

function setUp(socket: net.Socket, request: Buffer, display: string): Promise<SetUp> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanUp()
      reject(
        new Error(`The X server on DISPLAY=${display} did not answer within ${REPLY_WITHIN} ms.`),
      )
    }, REPLY_WITHIN)
    const onData = (chunk: Buffer) => {
      cleanUp()
      resolve(chunk[0] === 1 ? "success" : chunk[0] === 2 ? "authenticate" : "failed")
    }
    const onClose = () => {
      cleanUp()
      resolve("closed")
    }
    const cleanUp = () => {
      clearTimeout(timer)
      socket.off("data", onData)
      socket.off("close", onClose)
    }
    socket.on("data", onData)
    socket.on("close", onClose)
    if (socket.closed) onClose()
    else socket.write(request)
  })
}

function closedWithin(socket: net.Socket, ms: number): Promise<boolean> {
  if (socket.closed) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off("close", onClose)
      resolve(false)
    }, ms)
    const onClose = () => {
      clearTimeout(timer)
      resolve(true)
    }
    socket.once("close", onClose)
  })
}
