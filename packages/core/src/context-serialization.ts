/**
 * Serialize model context without repeating identical text, JSON objects or arrays.
 * The first occurrence remains complete; later copies use a JSON Pointer $ref.
 * This changes only the wire representation, never the underlying evidence.
 */
const UNSAFE_POINTER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function isPointerReference(value: unknown): value is { $ref: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '$ref') return false;
  const ref = (value as Record<string, unknown>).$ref;
  return typeof ref === 'string' && ref.startsWith('#/');
}

function isEscapedRefWrapper(value: unknown): value is { $escapedRef: unknown } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$escapedRef';
}

function resolvePointer(root: unknown, pointer: string): { found: boolean; value: unknown } {
  if (!pointer.startsWith('#/')) return { found: false, value: undefined };
  const segments = pointer.slice(2).split('/');
  let current: unknown = root;
  for (const rawSegment of segments) {
    if (current === null || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    const key = unescapePointerSegment(rawSegment);
    if (UNSAFE_POINTER_KEYS.has(key)) {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) {
        return { found: false, value: undefined };
      }
      const index = Number(key);
      if (index >= current.length || !Object.hasOwn(current, index)) {
        return { found: false, value: undefined };
      }
      current = current[index];
    } else {
      if (!Object.hasOwn(current, key)) {
        return { found: false, value: undefined };
      }
      current = (current as Record<string, unknown>)[key];
    }
  }
  return { found: true, value: current };
}

export function serializeContext(value: unknown, deduplicateText = false): string {
  const json = JSON.stringify(value);
  const firstOccurrence = new Map<string, string>();
  function project(item: any, pointer: string, pointerAddressable: boolean): any {
    if (item === null || (typeof item !== 'object' && (!deduplicateText || typeof item !== 'string'))) return item;
    const contents = JSON.stringify(item);
    const previous = firstOccurrence.get(contents);
    if (previous !== undefined) {
      const reference = { $ref: previous };
      const referenceLength = JSON.stringify(reference).length;
      // Keep short identifiers and times literal; a text reference should save
      // at least its own representation overhead.
      if (referenceLength < contents.length
        && (typeof item !== 'string' || contents.length - referenceLength >= referenceLength)) return reference;
    } else if (pointerAddressable) {
      firstOccurrence.set(contents, pointer);
    }
    if (typeof item === 'string') return item;
    if (Array.isArray(item)) {
      return item.map((child, index) => project(child, `${pointer}/${index}`, pointerAddressable));
    }
    if (isPointerReference(item)) {
      return { $escapedRef: item.$ref };
    }
    if (isEscapedRefWrapper(item)) {
      return { $escapedRef: [project(item.$escapedRef, `${pointer}/$escapedRef/0`, pointerAddressable)] };
    }
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [
      key,
      project(
        child,
        `${pointer}/${escapePointerSegment(key)}`,
        pointerAddressable && !UNSAFE_POINTER_KEYS.has(key),
      ),
    ]));
  }
  return JSON.stringify(project(JSON.parse(json), '#', true));
}

/** Read the lossless context representation, including shared JSON Pointer values. */
export function parseContext(text: string): any {
  const root = JSON.parse(text);
  const expand = (value: any, currentPointer: string | null, activePointers: Set<string>): any => {
    if (!value || typeof value !== 'object') return value;
    if (isPointerReference(value)) {
      const pointer = value.$ref;
      if (pointer === currentPointer || activePointers.has(pointer)) {
        return { $ref: pointer };
      }
      const resolved = resolvePointer(root, pointer);
      if (!resolved.found) {
        return { $ref: pointer };
      }
      const addedCurrent = currentPointer !== null && !activePointers.has(currentPointer);
      if (addedCurrent) activePointers.add(currentPointer);
      activePointers.add(pointer);
      try {
        return expand(resolved.value, pointer, activePointers);
      } finally {
        activePointers.delete(pointer);
        if (addedCurrent) activePointers.delete(currentPointer);
      }
    }
    if (isEscapedRefWrapper(value)) {
      const inner = value.$escapedRef;
      if (typeof inner === 'string' && inner.startsWith('#/')) {
        return { $ref: inner };
      }
      if (Array.isArray(inner) && inner.length === 1) {
        const childPointer = currentPointer !== null ? `${currentPointer}/$escapedRef/0` : null;
        return { $escapedRef: expand(inner[0], childPointer, activePointers) };
      }
    }
    const addedCurrent = currentPointer !== null && !activePointers.has(currentPointer);
    if (addedCurrent) activePointers.add(currentPointer);
    try {
      if (Array.isArray(value)) {
        return value.map((child, index) =>
          expand(child, currentPointer !== null ? `${currentPointer}/${index}` : null, activePointers));
      }
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key,
        expand(child, currentPointer !== null ? `${currentPointer}/${escapePointerSegment(key)}` : null, activePointers),
      ]));
    } finally {
      if (addedCurrent) activePointers.delete(currentPointer);
    }
  };
  return expand(root, '#', new Set());
}
