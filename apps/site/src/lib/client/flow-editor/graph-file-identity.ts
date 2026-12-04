export function normalizeGraphFileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
}

export function saveDialogFileName(currentFileName: string, graphDisplayName: string): string {
  if (currentFileName) return currentFileName

  return normalizeGraphFileName(graphDisplayName.replace(/[()]/g, ''))
    .replace(/^-+|-+$/g, '')
    .substring(0, 50)
}

export function overwritesDifferentGraph(
  currentFileName: string,
  targetFileName: string,
  knownFileNames: readonly string[],
): boolean {
  return targetFileName !== currentFileName && knownFileNames.includes(targetFileName)
}

export function cognitiveModeGraphName(mode: string | null | undefined): string | null {
  if (typeof mode !== 'string') return null
  const normalized = mode.trim().toLowerCase()
  if (normalized === 'environment') return 'environment-mode'
  if (normalized === 'dual' || normalized === 'agent' || normalized === 'emulation') return 'dual-mode'
  return null
}
