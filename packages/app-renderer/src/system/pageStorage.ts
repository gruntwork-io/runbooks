export function readPage(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}

export function writePage(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value)
  } catch {
    return
  }
}

export function removePage(key: string): boolean {
  try {
    window.sessionStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}
