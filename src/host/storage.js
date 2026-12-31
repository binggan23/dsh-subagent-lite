/**
 * Host storage adapter: opens the Lite domain on `ctx.storageDomain` and
 * exposes the small async `store` port the core uses. Records are validated
 * with the same hand-written schema the domain declares before every write.
 */
import { STORAGE_SPEC, TABLES, validateStorageSpec } from '../core/model.js'

/**
 * Open the Lite storage domain and build its port.
 * @param {object} storageDomain - host `ctx.storageDomain` service.
 * @returns {Promise<{ port: object, close: () => Promise<void> }>} store port and closer.
 */
export async function openLiteStorage(storageDomain) {
  validateStorageSpec(STORAGE_SPEC)
  const domain = await storageDomain.open(STORAGE_SPEC)
  const handles = new Map()
  for (const name of Object.values(TABLES)) handles.set(name, domain.table(name))

  function handleOf(name) {
    const handle = handles.get(name)
    if (handle === undefined) throw new Error(`subagent-lite: unknown storage table ${JSON.stringify(name)}`)
    return handle
  }

  return {
    port: {
      async read(table, key) {
        return handleOf(table).get(key)
      },
      async list(table) {
        return [...handleOf(table).entries()].map(([, value]) => value)
      },
      async write(table, key, value) {
        // The host validates stored records at the read boundary; validate on
        // write too so a malformed record never reaches the medium.
        const parse = STORAGE_SPEC.tables[table]?.valueSchema?.parse
        if (typeof parse !== 'function') throw new Error(`subagent-lite: unknown storage table ${JSON.stringify(table)}`)
        const parsed = parse(value)
        await handleOf(table).put(key, parsed)
      },
      async remove(table, key) {
        return handleOf(table).delete(key)
      },
      isUnknownOutcome(error) {
        return error !== null && typeof error === 'object' && error.code === 'unknown-state'
      },
    },
    close: async () => {
      await domain.close()
    },
  }
}
