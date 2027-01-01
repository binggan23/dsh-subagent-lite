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
      /**
       * Atomic read-modify-write on one record, run at the host domain's write
       * chain slot (`KvTable.update`). `mutate` sees the fresh stored record;
       * returning `undefined` leaves it untouched. Used by the T09 shutdown
       * pass, which cannot take the tree lock while an in-flight operation may
       * be holding it across a hung host call.
       * @returns {Promise<{applied: boolean, record: object|undefined}>}
       */
      async update(table, key, mutate) {
        const parse = STORAGE_SPEC.tables[table]?.valueSchema?.parse
        if (typeof parse !== 'function') throw new Error(`subagent-lite: unknown storage table ${JSON.stringify(table)}`)
        let applied = false
        let next
        const record = await handleOf(table).update(key, (current) => {
          const candidate = mutate(current)
          if (candidate === undefined || candidate === null) {
            applied = false
            return current
          }
          applied = true
          next = candidate
          return parse(candidate)
        })
        return { applied, record: applied ? next : record }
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
