/**
 * The props each block's docs page lists today, read from the page's
 * "Props" sections: bullet lists (`- \`name\` (type): ...`) and tables
 * (`| \`name\` | ...`). The frozen copy is `props.json`; regenerate it on
 * purpose with `bun baseline/props.ts`, never to make a check pass.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

/** A block's docs page is blocks/<folder>/docs.mdx, which the docs site serves. */
export const DOCS_DIR = path.resolve(import.meta.dir, "../blocks")
export const FROZEN = path.resolve(import.meta.dir, "props.json")

const HEADING = /^(#{2,6})\s+(.*)$/
const BULLET = /^\s*-\s+`([A-Za-z][A-Za-z0-9]*)`\s+\(/
const ROW = /^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|/

/** The props one page documents, in the order it lists them. */
export function propsOnPage(markdown: string): string[] {
  const props: string[] = []
  let inProps = false
  let inFence = false
  for (const line of markdown.split("\n")) {
    if (line.trimStart().startsWith("```")) inFence = !inFence
    if (inFence) continue
    const heading = HEADING.exec(line)
    if (heading) {
      inProps = /\bprops\b/i.test(heading[2]!)
      continue
    }
    if (!inProps) continue
    const name = BULLET.exec(line)?.[1] ?? ROW.exec(line)?.[1]
    if (name !== undefined && !props.includes(name)) props.push(name)
  }
  return props
}

/**
 * Aliases, which their block's page documents in a sentence: "They take
 * every other prop of GitAuth's".
 */
const SAME_PROPS_AS: Record<
  string,
  { readonly as: string; readonly except: ReadonlyArray<string> }
> = {
  GitHubAuth: { as: "GitAuth", except: ["provider", "hideProviderSelect"] },
  GitLabAuth: { as: "GitAuth", except: ["provider", "hideProviderSelect"] },
  GitHubPullRequest: { as: "GitPullRequest", except: ["provider"] },
  GitLabMergeRequest: { as: "GitPullRequest", except: ["provider"] },
}

/** The tag a page documents: `title: <AwsAuth>`. */
const TITLE = /^title: <(\w+)>$/mu

/** Every documented tag and its props, keyed by tag. */
export function documentedProps(dir: string = DOCS_DIR): Record<string, string[]> {
  const pages: Record<string, string[]> = {}
  for (const folder of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
    const file = path.join(dir, folder, "docs.mdx")
    if (!existsSync(file)) continue
    const page = readFileSync(file, "utf8")
    const tag = TITLE.exec(page)?.[1]
    if (tag === undefined) throw new Error(`${file}: no "title: <Tag>" line`)
    const props = propsOnPage(page)
    if (props.length === 0)
      throw new Error(`${tag}: no props found under a "Props" heading in ${file}`)
    pages[tag] = props
  }
  for (const [tag, same] of Object.entries(SAME_PROPS_AS))
    pages[tag] = (pages[same.as] ?? []).filter((p) => !same.except.includes(p))
  return pages
}

if (import.meta.main) {
  writeFileSync(FROZEN, `${JSON.stringify(documentedProps(), null, 2)}\n`)
  console.log(`Wrote ${path.relative(process.cwd(), FROZEN)}`)
}
