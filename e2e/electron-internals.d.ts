// Electron internals the specs read that its published types leave out; one may have moved after an upgrade.
declare namespace Electron {
  interface WebContents {
    getLastWebPreferences(): WebPreferences | null
  }
}
