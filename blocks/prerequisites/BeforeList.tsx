import { cn } from "@runbooks/ui/cn"
import { AnyOf, CODE, Hint, LINK, type Markdown, rowId, SignIcon, ToolHead } from "./toolParts.tsx"
import { allTools, type Tool, type ToolList, versionCommand } from "./toolList.ts"

function ToolItem({
  tool,
  place,
  rows,
  markdown,
  hints,
  optional,
}: {
  readonly tool: Tool
  readonly place: ReadonlyArray<number>
  readonly rows: string
  readonly markdown: Markdown
  readonly hints: boolean
  readonly optional: boolean
}) {
  const command = versionCommand(tool)
  return (
    <li
      id={rowId(rows, place)}
      data-testid={`tool-${tool.name}`}
      data-status="unchecked"
      className="m-0 flex gap-2"
    >
      <SignIcon sign="unchecked" />
      <div className="min-w-0 flex-1">
        <ToolHead tool={tool} place={place} markdown={markdown} optional={optional} />
        <div className="text-xs text-muted-foreground">
          {command === undefined ? (
            "Only looks for it on PATH. Doesn't run it."
          ) : (
            <>
              Runs <code className={cn(CODE, "whitespace-pre-wrap")}>{command}</code>
            </>
          )}
        </div>
        {hints ? (
          <Hint tool={tool} place={place} markdown={markdown} label="How to install: " />
        ) : null}
      </div>
    </li>
  )
}

export function BeforeList({
  list,
  rows,
  markdown,
  hints,
  onHints,
}: {
  readonly list: ToolList
  readonly rows: string
  readonly markdown: Markdown
  readonly hints: boolean
  readonly onHints: () => void
}) {
  const hinted = allTools(list).some((tool) => tool.install !== undefined)
  return (
    <>
      <div className="text-muted-foreground">
        The check looks for each tool on your PATH. It runs a tool only with the command shown under
        it.{" "}
        {hinted ? (
          <button type="button" className={LINK} onClick={onHints}>
            {hints ? "Hide install hints" : "Show install hints"}
          </button>
        ) : null}
      </div>
      <ul className="m-0 grid list-none gap-2 pl-0" aria-label="Tools">
        {list.requirements.map((requirement, at) =>
          requirement._tag === "Tool" ? (
            <ToolItem
              key={requirement.tool.name}
              tool={requirement.tool}
              place={[at]}
              rows={rows}
              markdown={markdown}
              hints={hints}
              optional={requirement.tool.optional}
            />
          ) : (
            <AnyOf
              key={requirement.tools.map(({ name }) => name).join(" ")}
              requirement={requirement}
              at={at}
              rows={rows}
              markdown={markdown}
              sign="unchecked"
              status="unchecked"
              optional={requirement.optional}
            >
              {requirement.tools.map((tool, inList) => (
                <ToolItem
                  key={tool.name}
                  tool={tool}
                  place={[at, inList]}
                  rows={rows}
                  markdown={markdown}
                  hints={hints}
                  optional={false}
                />
              ))}
            </AnyOf>
          ),
        )}
      </ul>
    </>
  )
}
