/**
 * Filesystem port for role discovery. Host-only adapter: the core role catalog
 * only sees `{ homeDir, readDir }`. Tests inject the same shape through the
 * host's `liteRoleFs` seam, so discovery logic never depends on `node:fs`
 * inside `src/core`.
 */
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'

export function createRoleFileSystem() {
  return {
    homeDir() {
      return homedir()
    },
    async readDir(dir) {
      let names
      try {
        names = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
        throw error
      }
      const entries = []
      for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        try {
          entries.push({ fileName: entry.name, text: await readFile(`${dir}/${entry.name}`, 'utf8') })
        } catch (error) {
          entries.push({ fileName: entry.name, text: '', error })
        }
      }
      return entries
    },
  }
}
