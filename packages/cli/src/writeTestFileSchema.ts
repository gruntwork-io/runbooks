#!/usr/bin/env bun
import { writeFileSync } from "node:fs"
import { testFileJsonSchema } from "./testFile.ts"

const [out] = process.argv.slice(2)
if (out === undefined) process.stdout.write(testFileJsonSchema())
else writeFileSync(out, testFileJsonSchema())
