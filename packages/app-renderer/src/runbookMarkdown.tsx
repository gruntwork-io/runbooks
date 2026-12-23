import { BlockFrame } from "./frame.tsx"
import { Markdown, type MarkdownProps } from "./markdown.tsx"

export const RunbookMarkdown = (props: Omit<MarkdownProps, "Frame">) => (
  <Markdown {...props} Frame={BlockFrame} />
)
