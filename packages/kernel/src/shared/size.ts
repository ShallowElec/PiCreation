/**
 * Bytes in words, in decimal units as sites and disks count them: 1.2 GB, 340 MB. One formatter for every place a size
 * shows, so a file reads the same in a site's menu, in 下载 and in a question about it.
 */
export function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}
