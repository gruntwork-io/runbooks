/**
 * The registry: one line per block or alias, re-exported under its MDX tag.
 *
 *   export { command as Command } from "./command/block.ts"
 *
 * `import * as registry from "@runbooks/blocks"` is the tag-to-entry map
 * (`@runbooks/blocks-core/registry`).
 */
export { admonition as Admonition } from "./admonition/block.ts"
export { awsAuth as AwsAuth } from "./aws-auth/block.ts"
export { azureAuth as AzureAuth } from "./azure-auth/block.ts"
export { chapter as Chapter } from "./chapter/block.ts"
export { check as Check } from "./check/block.ts"
export { command as Command } from "./command/block.ts"
export { dirPicker as DirPicker } from "./dir-picker/block.ts"
export { finish as Finish } from "./finish/block.ts"
export { gitAuth as GitAuth } from "./git-auth/block.ts"
export { gitHubAuth as GitHubAuth } from "./git-auth/block.ts"
export { gitLabAuth as GitLabAuth } from "./git-auth/block.ts"
export { gitClone as GitClone } from "./git-clone/block.ts"
export { gitPullRequest as GitPullRequest } from "./git-pull-request/block.ts"
export { gitHubPullRequest as GitHubPullRequest } from "./git-pull-request/block.ts"
export { gitLabMergeRequest as GitLabMergeRequest } from "./git-pull-request/block.ts"
export { googleAuth as GoogleAuth } from "./google-auth/block.ts"
export { iframe as Iframe } from "./iframe/block.ts"
export { inputs as Inputs } from "./inputs/block.ts"
export { prerequisites as Prerequisites } from "./prerequisites/block.ts"
export { showWhen as ShowWhen } from "./show-when/block.ts"
export { template as Template } from "./template/block.ts"
export { templateInline as TemplateInline } from "./template-inline/block.ts"
