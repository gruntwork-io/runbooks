import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { quitContract } from "@runbooks/core/test-utils/quitContract"
import { nodeSessionDatabase } from "./NodeSessionDatabase.ts"

quitContract("SQLite", async () => {
  const root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-quit-")))
  return {
    layer: nodeSessionDatabase(root),
    release: async () => nodeFs.rmSync(root, { recursive: true, force: true }),
  }
})
