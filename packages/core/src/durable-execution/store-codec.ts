import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'

export interface StoreDocumentCodec {
  encode(value: unknown): string
  decode(text: string): any
  digest?(value: unknown): string
}

export interface DocumentReadScope {
  envelopes: Map<string, any>
  blobs: Map<string, any>
}

export type FrozenObjectCache = WeakMap<
  object,
  { out: { val: any; len: number }; rawBlobs: Array<[string, unknown]> }
>

const SORTED_KEY_CACHE_LIMIT = 4096
const sortedKeyCache = new Map<string, { keys: string[]; jsonKeys: string[] }>()
const BLOB_REF_PREFIX = '\u0000mh-blob:'
const LITERAL_PREFIX = '\u0000mh-literal:'
const CHUNK_ARRAY_MARKER = '\u0000mh-chunks'
const ARRAY_CHUNK_SIZE = 8
const ARRAY_ELEMENT_BLOB_THRESHOLD = 768
const BLOB_REF_JSON_LEN = JSON.stringify(`${BLOB_REF_PREFIX}${'0'.repeat(64)}`).length

function isChunkedArray(value: unknown): value is { [CHUNK_ARRAY_MARKER]: 1; len: number; size: number; chunks: unknown } {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, CHUNK_ARRAY_MARKER),
  )
}

function jsonStringLiteral(value: string): string {
  const len = value.length
  if (len <= 256) {
    for (let i = 0; i < len; i++) {
      const code = value.charCodeAt(i)
      if (code < 0x20 || code === 34 || code === 92 || (code >= 0xD800 && code <= 0xDFFF)) {
        return JSON.stringify(value)
      }
    }
    return `"${value}"`
  }
  return JSON.stringify(value)
}

function sortedKeysForCanonical(obj: Record<string, unknown>): { keys: string[]; jsonKeys: string[] } {
  const rawKeys = Object.keys(obj)
  if (rawKeys.length === 0) return { keys: [], jsonKeys: [] }
  if (rawKeys.length === 1) {
    const key = rawKeys[0]
    return { keys: [key], jsonKeys: [jsonStringLiteral(key)] }
  }
  let hasNullByte = false
  for (let i = 0; i < rawKeys.length; i++) {
    if (rawKeys[i].indexOf('\0') !== -1) {
      hasNullByte = true
      break
    }
  }
  if (!hasNullByte) {
    const sig = rawKeys.join('\0')
    const cached = sortedKeyCache.get(sig)
    if (cached) return cached
    const keys = rawKeys.slice().sort((a, b) => a.localeCompare(b))
    const jsonKeys = new Array<string>(keys.length)
    for (let i = 0; i < keys.length; i++) jsonKeys[i] = jsonStringLiteral(keys[i])
    if (sortedKeyCache.size >= SORTED_KEY_CACHE_LIMIT) sortedKeyCache.clear()
    const entry = { keys, jsonKeys }
    sortedKeyCache.set(sig, entry)
    return entry
  }
  const keys = rawKeys.slice().sort((a, b) => a.localeCompare(b))
  const jsonKeys = new Array<string>(keys.length)
  for (let i = 0; i < keys.length; i++) jsonKeys[i] = jsonStringLiteral(keys[i])
  return { keys, jsonKeys }
}

/** Stable serialization for identity/conflict checks, not semantic interpretation. */
export function canonicalJSON(value: unknown): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'string') return jsonStringLiteral(value as string)
  if (kind !== 'object') {
    const result = JSON.stringify(value)
    if (result === undefined) throw new Error('Durable values must be JSON serializable')
    return result
  }
  if (Array.isArray(value)) {
    const len = value.length
    if (len === 0) return '[]'
    let out = '[' + canonicalJSON(value[0])
    for (let i = 1; i < len; i++) out += ',' + canonicalJSON(value[i])
    return out + ']'
  }
  const obj = value as Record<string, unknown>
  const { keys, jsonKeys } = sortedKeysForCanonical(obj)
  if (keys.length === 0) return '{}'
  let out = '{'
  let first = true
  for (let i = 0; i < keys.length; i++) {
    const entry = obj[keys[i]]
    if (entry === undefined) continue
    if (!first) out += ','
    first = false
    out += jsonKeys[i] + ':' + canonicalJSON(entry)
  }
  return out + '}'
}

function jsonStringLength(value: string): number {
  const len = value.length
  if (len <= 256) {
    for (let i = 0; i < len; i++) {
      const code = value.charCodeAt(i)
      if (code < 0x20 || code === 34 || code === 92 || (code >= 0xD800 && code <= 0xDFFF)) {
        return JSON.stringify(value).length
      }
    }
    return len + 2
  }
  return JSON.stringify(value).length
}

export function contentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJSON(value)).digest('hex')
}

/** Content-addressed values retain complete evidence without copying it into every checkpoint/write. */
export function stageStoreDocument(codec: StoreDocumentCodec, frozenObjects: FrozenObjectCache, value: unknown): { encoded: string; blobs: Map<string, string> } {
  const blobs = new Map<string, string>()
  let frozenCapture: Array<[string, unknown]> | null = null
  // Repeated Bridge fields and node inputs can reference the same evidence.
  // Share its encoding within this document without caching mutable values
  // across checkpoints or changing the independent values returned on read.
  const strings = new Map<string, string>()
  const objects = new WeakMap<object, { val: any; len: number }>()
  const reference = (item: unknown): string => {
    if (codec.digest) {
      const hash = codec.digest(item)
      if (!blobs.has(hash)) blobs.set(hash, codec.encode(item))
      frozenCapture?.push([hash, item])
      return `${BLOB_REF_PREFIX}${hash}`
    }
    const encoded = codec.encode(item)
    const hash = createHash('sha256').update(encoded).digest('hex')
    if (!blobs.has(hash)) blobs.set(hash, encoded)
    frozenCapture?.push([hash, item])
    return `${BLOB_REF_PREFIX}${hash}`
  }
  const packNode = (item: any): { val: any; len: number } => {
    if (item === null) return { val: null, len: 4 }
    const kind = typeof item
    if (kind === 'string') {
      if (item.length > 4096) {
        let ref = strings.get(item)
        if (!ref) {
          ref = reference(item)
          strings.set(item, ref)
        }
        return { val: ref, len: BLOB_REF_JSON_LEN }
      }
      const literal = item.startsWith('\u0000mh-') ? `${LITERAL_PREFIX}${item}` : item
      return { val: literal, len: jsonStringLength(literal) }
    }
    if (kind === 'number') return { val: item, len: Number.isFinite(item) ? String(item).length : 4 }
    if (kind === 'boolean') return { val: item, len: item ? 4 : 5 }
    if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return { val: item, len: 4 }
    if (kind === 'bigint') throw new TypeError('Do not know how to serialize a BigInt')
    if (kind === 'object') {
      const cached = objects.get(item)
      if (cached) return cached
      const isTopFrozen = Object.isFrozen(item) && frozenCapture === null
      if (isTopFrozen) {
        const cachedFrozen = frozenObjects.get(item)
        if (cachedFrozen) {
          for (const [hash, rawItem] of cachedFrozen.rawBlobs) {
            if (!blobs.has(hash)) blobs.set(hash, codec.encode(rawItem))
          }
          objects.set(item, cachedFrozen.out)
          return cachedFrozen.out
        }
        frozenCapture = []
      }
      let packed: any
      let totalLen: number
      if (Array.isArray(item)) {
        const length = item.length
        packed = new Array(length)
        const childLens = new Array<number>(length)
        totalLen = length > 0 ? 2 + (length - 1) : 2
        for (let i = 0; i < length; i++) {
          const child = packNode(item[i])
          packed[i] = child.val
          childLens[i] = child.len
          totalLen += child.len
        }
        if (totalLen > 4096 && length > 1) {
          // Content-address individual large elements first so append-only
          // collections (like nodeEntries) share prior entries in O(N) space.
          let nextTotalLen = 2 + (length - 1)
          for (let i = 0; i < length; i++) {
            const entry = packed[i]
            if (childLens[i] > ARRAY_ELEMENT_BLOB_THRESHOLD
              && !(typeof entry === 'string' && entry.startsWith(BLOB_REF_PREFIX))) {
              packed[i] = reference(entry)
              childLens[i] = BLOB_REF_JSON_LEN
            }
            nextTotalLen += childLens[i]
          }
          totalLen = nextTotalLen
          if (totalLen > 4096 && length > ARRAY_CHUNK_SIZE) {
            // Chunk growing arrays into fixed-size content-addressed blocks so
            // completed prefix blocks are stored once and never rewritten.
            const chunks: unknown[] = []
            let chunksTotalLen = 2
            for (let start = 0; start < length; start += ARRAY_CHUNK_SIZE) {
              const end = Math.min(start + ARRAY_CHUNK_SIZE, length)
              const slice = packed.slice(start, end)
              let sliceLen = slice.length > 0 ? 2 + (slice.length - 1) : 2
              for (let j = start; j < end; j++) sliceLen += childLens[j]
              const isFullChunk = slice.length === ARRAY_CHUNK_SIZE
              if (isFullChunk || sliceLen > 4096) {
                chunks.push(reference(slice))
                chunksTotalLen += BLOB_REF_JSON_LEN
              } else {
                chunks.push(slice)
                chunksTotalLen += sliceLen
              }
            }
            if (chunks.length > 1) chunksTotalLen += chunks.length - 1
            const chunksVal = chunksTotalLen > 4096 ? reference(chunks) : chunks
            const chunksEncodedLen = chunksTotalLen > 4096 ? BLOB_REF_JSON_LEN : chunksTotalLen
            const descriptor = {
              [CHUNK_ARRAY_MARKER]: 1,
              len: length,
              size: ARRAY_CHUNK_SIZE,
              chunks: chunksVal,
            }
            const out = { val: descriptor, len: 64 + chunksEncodedLen }
            if (isTopFrozen && frozenCapture) {
              frozenObjects.set(item, { out, rawBlobs: frozenCapture })
              frozenCapture = null
            }
            objects.set(item, out)
            return out
          }
        }
      } else {
        packed = {}
        const keys = Object.keys(item)
        let propCount = 0
        totalLen = 2
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]
          const entry = item[key]
          if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
          const child = packNode(entry)
          const encodedKey = key.startsWith('\u0000mh-') ? `${LITERAL_PREFIX}${key}` : key
          if (encodedKey === '__proto__') {
            Object.defineProperty(packed, encodedKey, { value: child.val, enumerable: true, configurable: true, writable: true })
          } else {
            packed[encodedKey] = child.val
          }
          totalLen += jsonStringLength(encodedKey) + 1 + child.len
          propCount++
        }
        if (propCount > 1) totalLen += propCount - 1
      }
      // Child references are formed first, so unchanged node outputs/context
      // are shared even when the surrounding scheduler state advances.
      const out = totalLen > 4096
        ? { val: reference(packed), len: BLOB_REF_JSON_LEN }
        : { val: packed, len: totalLen }
      if (isTopFrozen && frozenCapture) {
        frozenObjects.set(item, { out, rawBlobs: frozenCapture })
        frozenCapture = null
      }
      objects.set(item, out)
      return out
    }
    return { val: item, len: 4 }
  }
  const encoded = codec.encode(packNode(value).val)
  return { encoded, blobs }
}

export function commitStoreDocument(db: Database.Database, stmt: (sql: string) => Database.Statement, executionId: string, document: { blobs: Map<string, string> }): void {
  if (!db.inTransaction) throw new Error('Evidence writes require the owning transaction')
  if (document.blobs.size === 0) return
  const hasBlob = stmt('SELECT 1 FROM execution_blobs WHERE hash = ?')
  const insertBlob = stmt('INSERT INTO execution_blobs VALUES (?, ?)')
  const insertRef = stmt('INSERT OR IGNORE INTO execution_blob_refs VALUES (?, ?)')
  for (const [hash, value] of document.blobs) {
    if (!hasBlob.get(hash)) insertBlob.run(hash, value)
    insertRef.run(executionId, hash)
  }
}

export function decodeStoreDocument(codec: StoreDocumentCodec, stmt: (sql: string) => Database.Statement, readScope: DocumentReadScope | null, value: string, path: readonly (string | number)[] = [], stagedBlobs?: ReadonlyMap<string, string>): any {
  const scope = readScope
  const documents = new Map<string, any>()
  let selectBlob: Database.Statement | undefined
  const dereference = (item: any): any => {
    if (typeof item !== 'string' || !item.startsWith(BLOB_REF_PREFIX)) return item
    const hash = item.slice(BLOB_REF_PREFIX.length)
    if (documents.has(hash)) return documents.get(hash)
    if (stagedBlobs?.has(hash)) {
      const decoded = codec.decode(stagedBlobs.get(hash)!)
      documents.set(hash, decoded)
      return decoded
    }
    if (scope?.blobs.has(hash)) {
      const cached = scope.blobs.get(hash)
      documents.set(hash, cached)
      return cached
    }
    selectBlob ??= stmt('SELECT value FROM execution_blobs WHERE hash = ?')
    const row = selectBlob.get(hash) as any
    if (!row) throw new Error('Execution evidence blob is missing')
    const decoded = codec.decode(row.value)
    documents.set(hash, decoded)
    scope?.blobs.set(hash, decoded)
    return decoded
  }
  const unpack = (item: any): any => {
    if (typeof item === 'string') {
      if (item.startsWith(LITERAL_PREFIX)) return item.slice(LITERAL_PREFIX.length)
      if (item.startsWith(BLOB_REF_PREFIX)) {
        const packed = dereference(item)
        return packed && typeof packed === 'object' ? unpack(packed) : packed
      }
      return item
    }
    if (Array.isArray(item)) {
      const len = item.length
      const out = new Array(len)
      for (let i = 0; i < len; i++) out[i] = unpack(item[i])
      return out
    }
    if (item && typeof item === 'object') {
      if (isChunkedArray(item)) {
        const chunkList = dereference(item.chunks) as unknown[]
        const out = new Array(item.len)
        let pos = 0
        for (let c = 0; c < chunkList.length; c++) {
          const chunk = dereference(chunkList[c]) as unknown[]
          for (let j = 0; j < chunk.length; j++) {
            out[pos++] = unpack(chunk[j])
          }
        }
        return out
      }
      const keys = Object.keys(item)
      const out: Record<string, any> = {}
      for (let i = 0; i < keys.length; i++) {
        const rawKey = keys[i]
        const key = rawKey.startsWith(LITERAL_PREFIX) ? rawKey.slice(LITERAL_PREFIX.length) : rawKey
        const val = unpack(item[rawKey])
        if (key === '__proto__') {
          Object.defineProperty(out, key, { value: val, enumerable: true, configurable: true, writable: true })
        } else {
          out[key] = val
        }
      }
      return out
    }
    return item
  }
  // Status projections read only their owned checkpoint fields. Resolve the
  // path before expanding descendants; unrelated model context stays saved.
  let selected: any
  if (scope) {
    if (scope.envelopes.has(value)) {
      selected = scope.envelopes.get(value)
    } else {
      selected = codec.decode(value)
      scope.envelopes.set(value, selected)
    }
  } else {
    selected = codec.decode(value)
  }
  for (const key of path) {
    selected = dereference(selected)
    if (isChunkedArray(selected)) {
      if (key === 'length') {
        selected = selected.len
        continue
      }
      const idx = typeof key === 'number'
        ? key
        : (typeof key === 'string' && /^\d+$/.test(key) ? Number(key) : -1)
      if (Number.isInteger(idx) && idx >= 0 && idx < selected.len) {
        const chunkList = dereference(selected.chunks) as unknown[]
        const chunkIdx = Math.floor(idx / selected.size)
        const offset = idx % selected.size
        const chunk = dereference(chunkList?.[chunkIdx]) as unknown[] | undefined
        selected = chunk?.[offset]
        continue
      }
      selected = undefined
      continue
    }
    const lookupKey = typeof key === 'string' && key.startsWith('\u0000mh-') ? `${LITERAL_PREFIX}${key}` : key
    selected = selected?.[lookupKey]
  }
  return unpack(selected)
}
