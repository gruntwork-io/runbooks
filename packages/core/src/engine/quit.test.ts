import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { quitContract } from "../test-utils/quitContract.ts"

quitContract("the database in memory", async () => ({
  layer: memorySessionDatabase().layer,
  release: async () => {},
}))
