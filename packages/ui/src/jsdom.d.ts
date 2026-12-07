// jsdom ships no types, and the repo holds no @types/jsdom: the part of it test-dom.ts uses.
declare module "jsdom" {
  export class JSDOM {
    constructor(
      html: string,
      options: { readonly url: string; readonly pretendToBeVisual?: boolean },
    )
    readonly window: Window & typeof globalThis
  }
}
