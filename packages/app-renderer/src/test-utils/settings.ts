import type { Settings } from "@runbooks/core/protocol"

export const SETTINGS: Settings = {
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  autoAccept: true,
  editedFiles: "template",
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
  zoom: 0,
  contentsWithChapters: true,
  contentsWithoutChapters: false,
}
