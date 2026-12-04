import path from "path"

export function isContainedIn(filePath: string, container: string): boolean {
  const resolved = path.resolve(filePath)
  const containerResolved = path.resolve(container)
  return resolved.startsWith(containerResolved + path.sep) || resolved === containerResolved
}
