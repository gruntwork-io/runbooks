import { caseFoldingFileSystem } from "./CaseFoldingFileSystem.ts"
import { caseFoldingContract } from "./fileSystemContract.ts"

caseFoldingContract(
  "case folding in memory",
  () => ({
    fs: caseFoldingFileSystem({}, ["/rb"]),
    root: "/rb",
  }),
  { case: true, unicode: true },
)
