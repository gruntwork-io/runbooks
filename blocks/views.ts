/**
 * The views: one line per block with a view of its own, its folder's
 * View.tsx component re-exported under its MDX tag.
 *
 *   export { AdmonitionView as Admonition } from "./admonition/View.tsx"
 *
 * `import * as ownViews from "./views.ts"` is the tag-to-view map, which
 * blocks/viewMap.ts checks against the registry and the window draws from.
 * The lint holds this file to such lines (`block-name-outside-its-folder`),
 * and views.test.ts to one for each View.tsx, each a registry block's.
 */
export { AdmonitionView as Admonition } from "./admonition/View.tsx"
export { ChapterView as Chapter } from "./chapter/View.tsx"
export { DirPickerView as DirPicker } from "./dir-picker/View.tsx"
export { FinishView as Finish } from "./finish/View.tsx"
export { GitCloneView as GitClone } from "./git-clone/View.tsx"
export { GitPullRequestView as GitPullRequest } from "./git-pull-request/View.tsx"
export { IframeView as Iframe } from "./iframe/View.tsx"
export { PrerequisitesView as Prerequisites } from "./prerequisites/View.tsx"
export { ShowWhenView as ShowWhen } from "./show-when/View.tsx"
export { TemplateInlineView as TemplateInline } from "./template-inline/View.tsx"
