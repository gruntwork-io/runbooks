import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron"
import type { IpcChannelMap, IpcEventMap, InvokeChannel, EventChannel } from "../shared/channels.ts"
import { cleanIpcErrorMessage } from "../shared/ipc-error-message.ts"
import { errorMessage } from "../../src/errors/message.ts"

// Channels the renderer may use. `satisfies Record<InvokeChannel, true>` (and
// `Record<EventChannel, true>` below) makes tsc fail if a channel declared in
// channels.ts is missing here or an unknown one is listed, so every channel
// added there needs a matching entry.
const INVOKE_CHANNELS = {
  "runbook:get": true,
  "runbook:open-remote": true,
  "runbook:executables": true,
  "runbook:script-change": true,
  "runbook:reload-script": true,
  "session:get": true,
  "session:reset": true,
  "session:set-env": true,
  "session:rename": true,
  "session:record-event": true,
  "session:finish": true,
  "session:list": true,
  "session:switch": true,
  "session:delete": true,
  "exec:run": true,
  "exec:cancel": true,
  "boilerplate:variables": true,
  "boilerplate:render": true,
  "boilerplate:render-inline": true,
  "boilerplate:resolve-inputs": true,
  "tf-module:read": true,
  "tf-module:generate": true,
  "terragrunt-apply:preflight": true,
  "terragrunt-apply:units": true,
  "terragrunt-apply:plan": true,
  "terragrunt-apply:apply": true,
  "terragrunt-apply:cancel": true,
  "simulation:state": true,
  "simulation:set-scenario": true,
  "simulation:respond": true,
  "aws:validate": true,
  "aws:profiles": true,
  "aws:sso-start": true,
  "aws:sso-roles": true,
  "aws:sso-poll": true,
  "aws:sso-complete": true,
  "aws:env-credentials": true,
  "aws:env-credentials-confirm": true,
  "aws:profile-auth": true,
  "aws:check-region": true,
  "aws:send": true,
  "google:validate-credentials": true,
  "google:oauth-available": true,
  "google:oauth-start": true,
  "google:oauth-poll": true,
  "google:oauth-cancel": true,
  "google:gcloud-configurations": true,
  "google:gcloud-auth": true,
  "google:env-credentials": true,
  "google:env-credentials-confirm": true,
  "google:projects": true,
  "google:set-project": true,
  "google:check-project": true,
  "google:credential-committed": true,
  "google:send": true,
  "azure:detect": true,
  "azure:confirm-detected": true,
  "azure:login-start": true,
  "azure:login-poll": true,
  "azure:cancel": true,
  "azure:service-principal": true,
  "azure:select-context": true,
  "azure:validate-session": true,
  "github:validate": true,
  "github:oauth-start": true,
  "github:oauth-poll": true,
  "github:env-credentials": true,
  "github:cli-credentials": true,
  "github:orgs": true,
  "github:repos": true,
  "github:refs": true,
  "github:labels": true,
  "github:enumerate-hosts": true,
  "github:host-picked": true,
  "gitlab:validate": true,
  "gitlab:env-credentials": true,
  "gitlab:cli-credentials": true,
  "gitlab:labels": true,
  "gitlab:namespaces": true,
  "gitlab:projects": true,
  "gitlab:refs": true,
  "gitlab:enumerate-hosts": true,
  "gitlab:host-picked": true,
  "gitlab:refresh-cli-credential": true,
  "vcs:cli-status": true,
  "vcs:invalidate-cache": true,
  "vcs:apply-git-schannel": true,
  "git:clone": true,
  "git:clone-cancel": true,
  "git:local-repo": true,
  "git:push": true,
  "git:init-default-branch": true,
  "git:pull-request": true,
  "git:merge-request": true,
  "git:delete-branch": true,
  "git:pr-merge-state": true,
  "git:pr-merge": true,
  "git:commits-ahead": true,
  "workspace:tree": true,
  "workspace:dirs": true,
  "workspace:file": true,
  "workspace:changes": true,
  "workspace:register": true,
  "workspace:set-active": true,
  "generated-files:check": true,
  "generated-files:delete": true,
  "cli:check-install": true,
  "cli:install": true,
  "cli:install-with-dialog": true,
  "cli:uninstall-with-dialog": true,
  "file:read": true,
  "watch:subscribe": true,
  "native:open-external": true,
  "native:show-open-dialog": true,
  "native:open-runbook-dialog": true,
  "native:app-version": true,
  "native:close-runbook": true,
  "native:reset-session": true,
  "native:get-home-dir": true,
  "native:get-cli-config": true,
  "native:set-theme": true,
  "tls:custom-ca-status": true,
  "tls:choose-custom-ca": true,
  "tls:clear-custom-ca": true,
  "agent:status": true,
  "agent:update": true,
  "agent:respond": true,
} satisfies Record<InvokeChannel, true>

const EVENT_CHANNELS = {
  "exec:log": true,
  "terragrunt-apply:event": true,
  "exec:log-file": true,
  "exec:files-captured": true,
  "watch:file-change": true,
  "watch:script-change": true,
  "git:clone-progress": true,
  "git:log": true,
  "git:status": true,
  "git:pr-result": true,
  "git:outputs": true,
  "git:error": true,
  "file:open-runbook": true,
  "menu:open-url-prompt": true,
  "menu:close-runbook": true,
  "menu:rename-session": true,
  "menu:switch-session": true,
  "menu:preferences": true,
  "menu:custom-ca": true,
  "menu:find": true,
  "menu:open-command-palette": true,
  "registry:updated": true,
  "vcs:session-changed": true,
  "gitlab:cli-credential-refreshed": true,
  "agent:request": true,
  "agent:activity": true,
  "agent:status-changed": true,
} satisfies Record<EventChannel, true>

const ALLOWED_INVOKE_CHANNELS: Set<string> = new Set(Object.keys(INVOKE_CHANNELS))
const ALLOWED_EVENT_CHANNELS: Set<string> = new Set(Object.keys(EVENT_CHANNELS))

export interface TypedApi {
  invoke<C extends InvokeChannel>(
    channel: C,
    ...args: IpcChannelMap[C]["params"] extends void ? [] : [IpcChannelMap[C]["params"]]
  ): Promise<IpcChannelMap[C]["result"]>
  on<C extends EventChannel>(channel: C, callback: (payload: IpcEventMap[C]) => void): () => void
}

contextBridge.exposeInMainWorld("api", {
  invoke: (channel: string, ...args: unknown[]) => {
    if (!ALLOWED_INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`Blocked IPC invoke on unknown channel: ${channel}`))
    }
    // Strip Electron's "Error invoking remote method '<channel>': Error: "
    // wrapper once here, so every caller (useIpc and direct api.invoke catch
    // blocks alike) gets just the handler's message.
    return ipcRenderer.invoke(channel, ...args).catch((err: unknown) => {
      throw new Error(cleanIpcErrorMessage(errorMessage(err)))
    })
  },

  on: (channel: string, callback: (...args: unknown[]) => void) => {
    if (!ALLOWED_EVENT_CHANNELS.has(channel)) {
      console.warn(`Blocked IPC listener on unknown channel: ${channel}`)
      return () => {}
    }
    const subscription = (_event: IpcRendererEvent, ...args: unknown[]) => callback(...args)
    ipcRenderer.on(channel, subscription)
    return () => {
      ipcRenderer.removeListener(channel, subscription)
    }
  },
} satisfies Record<keyof TypedApi, unknown>)
