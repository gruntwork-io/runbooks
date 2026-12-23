// These run before trust on any script, so each takes linear time: the script is read over once, and
// each repeat in a pattern is bounded or can't start again inside what it has read.
const READ = /\$(?:REPO_FILES\b|\{#?REPO_FILES\b)/
const HANDLED = [
  /\$(?<!-z[ \t]+"?\$)\{REPO_FILES:?[-=+]|(?:^|[\s;&|(])REPO_FILES=/m,
  // A test that goes on when REPO_FILES is unset, unlike one before `||`.
  /(?:^|[\n;&|(]|\b(?:if|elif|while|until)[ \t])[ \t]*(?:\[\[?|test)[ \t]+(?:-v[ \t]+|-[nd][ \t]+"?\$\{?)REPO_FILES\b(?=[^\n;&|]{0,200}(?:&&|[\n;]|$))/,
  /(?:^|[\n;&|(]|\bwhile[ \t])[ \t]*(?:IFS=[ \t]+)?read(?:[ \t]+(?:"[^"\n]*"|[^ \t\n;&|()<>"]+)){0,8}?[ \t]+REPO_FILES(?![\w=-])/,
]

/** Whether the shell reads REPO_FILES somewhere in the script, and the script doesn't see to it being unset. */
export function readsRepoFiles(script: string): boolean {
  if (!READ.test(script)) return false
  const code = expandedParts(script)
  return READ.test(code) && !HANDLED.some((handled) => handled.test(code))
}

const HEREDOC = /<<(-?)[ \t]*(\\|['"]?)([A-Za-z_][\w-]*)/y
const ANSI_QUOTED = /'[^'\\]*(?:\\[\s\S][^'\\]*)*'/y

interface Heredoc {
  readonly end: string
  readonly indented: boolean
  readonly quoted: boolean
}

/** The script without what the shell never expands: comments, single-quoted text, escaped characters and heredocs with a quoted end word. From a quote or a heredoc that doesn't end, the rest is kept as written. */
function expandedParts(script: string): string {
  const kept: string[] = []
  let from = 0
  let at = 0
  const leaveOut = (to: number, as: string): void => {
    kept.push(script.slice(from, at), as)
    from = at = to
  }
  // What `at` is inside, innermost last: a double-quoted string, or a `(`, which holds code again.
  const open: Array<'"' | "("> = []
  const heredocs: Heredoc[] = []
  let started = 0
  while (at < script.length) {
    const char = script[at]!
    const quoted = open.at(-1) === '"'
    if (char === "\\") {
      leaveOut(at + 2, script[at + 1] === "\n" ? " " : ".")
    } else if (char === "$" && script[at + 1] === "(") {
      open.push("(")
      at += 2
    } else if (char === '"') {
      if (quoted) open.pop()
      else open.push('"')
      at += 1
    } else if (quoted) {
      at += 1
    } else if (char === "(") {
      open.push("(")
      at += 1
    } else if (char === ")") {
      open.pop()
      at += 1
    } else if (char === "'") {
      ANSI_QUOTED.lastIndex = at
      const end =
        script[at - 1] !== "$"
          ? script.indexOf("'", at + 1) + 1
          : ANSI_QUOTED.test(script)
            ? ANSI_QUOTED.lastIndex
            : 0
      if (end === 0) break
      leaveOut(end, ".")
    } else if (char === "#" && (at === 0 || /[\s;&|()<>]/.test(script[at - 1]!))) {
      const end = script.indexOf("\n", at)
      leaveOut(end === -1 ? script.length : end, "")
    } else if (script.startsWith("<<<", at)) {
      at += 3
    } else if (script.startsWith("<<", at)) {
      HEREDOC.lastIndex = at
      const found = HEREDOC.exec(script)
      if (found === null) at += 2
      else {
        const [, dash, quote, end] = found
        heredocs.push({ end: end!, indented: dash === "-", quoted: quote !== "" })
        at = HEREDOC.lastIndex + (quote === "'" || quote === '"' ? 1 : 0)
      }
    } else if (char === "\n" && started < heredocs.length) {
      at += 1
      while (started < heredocs.length) {
        const body = bodyOf(script, at, heredocs[started]!)
        if (body === undefined) return kept.join("") + script.slice(from)
        started += 1
        if (heredocs[started - 1]!.quoted) leaveOut(body.after, "")
        else {
          // An unquoted body expands, so only what a `\` escapes is left out of it.
          kept.push(script.slice(from, at), script.slice(at, body.after).replace(/\\[\s\S]/g, "."))
          from = at = body.after
        }
      }
    } else {
      at += 1
    }
  }
  return kept.join("") + script.slice(from)
}

/** Where a heredoc's body, which starts at `at`, ends: after its end word's line. */
function bodyOf(
  script: string,
  at: number,
  { end, indented }: Heredoc,
): { readonly after: number } | undefined {
  for (let start = at; start < script.length;) {
    const newline = script.indexOf("\n", start)
    const next = newline === -1 ? script.length : newline + 1
    const line = script.slice(start, next).replace(/\r?\n$/, "")
    if ((indented ? line.replace(/^\t+/, "") : line) === end) return { after: next }
    start = next
  }
  return undefined
}
