// The parts of @cdktf/hcl2json the tf-module domain uses, for the main
// process's type check (see tsconfig.main.json's paths). The package's own
// types reference the DOM library, which would change Node's Buffer and
// stream types for every file in the main process.

/** Parses one HCL file to JSON. */
export declare function parse(filename: string, contents: string): Promise<Record<string, unknown>>
