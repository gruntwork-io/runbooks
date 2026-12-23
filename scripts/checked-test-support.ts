/** Files under test-utils/ that the lint and the source scans check, though they skip the rest of test support. */
export const CHECKED_TEST_SUPPORT: ReadonlySet<string> = new Set([
  "packages/platform-node/src/test-utils/credentialFake.ts",
  "packages/platform-node/src/test-utils/pluginStub.ts",
  "packages/platform-node/src/test-utils/previewParserUnderNode.ts",
  "packages/ui/src/test-utils/test-dom.ts",
])
