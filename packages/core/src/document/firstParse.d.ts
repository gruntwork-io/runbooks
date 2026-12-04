/**
 * A module of this folder imported with `?first-parse`: Bun loads it anew,
 * as no other import names that query, so a test's next parse is that
 * module's processor's first (mdx.test.ts, markdown.test.ts). Each test
 * casts it to the module's own type.
 */
declare module "*?first-parse"
