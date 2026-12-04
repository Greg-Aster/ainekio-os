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
  if (json === undefined) return 'null';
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
  // Memoize expanded acyclic pointer targets so DAG fan-out shares expanded subtrees in O(N) instead of cloning exponentially.
  const resolvedPointers = new Map<string, any>();

  const expand = (
    value: any,
    currentPointer: string | null,
    activePointers: Set<string>,
  ): { value: any; hitCycle: boolean } => {
    if (!value || typeof value !== 'object') return { value, hitCycle: false };
    if (isPointerReference(value)) {
      const pointer = value.$ref;
      if (pointer === currentPointer || activePointers.has(pointer)) {
        return { value: { $ref: pointer }, hitCycle: true };
      }
      if (resolvedPointers.has(pointer)) {
        return { value: resolvedPointers.get(pointer), hitCycle: false };
      }
      const resolved = resolvePointer(root, pointer);
      if (!resolved.found) {
        return { value: { $ref: pointer }, hitCycle: false };
      }
      const addedCurrent = currentPointer !== null && !activePointers.has(currentPointer);
      if (addedCurrent) activePointers.add(currentPointer);
      activePointers.add(pointer);
      try {
        const expanded = expand(resolved.value, pointer, activePointers);
        if (!expanded.hitCycle) {
          resolvedPointers.set(pointer, expanded.value);
        }
        return expanded;
      } finally {
        activePointers.delete(pointer);
        if (addedCurrent) activePointers.delete(currentPointer);
      }
    }
    if (isEscapedRefWrapper(value)) {
      const inner = value.$escapedRef;
      if (typeof inner === 'string' && inner.startsWith('#/')) {
        return { value: { $ref: inner }, hitCycle: false };
      }
      if (Array.isArray(inner) && inner.length === 1) {
        const childPointer = currentPointer !== null ? `${currentPointer}/$escapedRef/0` : null;
        const expanded = expand(inner[0], childPointer, activePointers);
        return { value: { $escapedRef: expanded.value }, hitCycle: expanded.hitCycle };
      }
    }
    const addedCurrent = currentPointer !== null && !activePointers.has(currentPointer);
    if (addedCurrent) activePointers.add(currentPointer);
    try {
      let hitCycle = false;
      if (Array.isArray(value)) {
        const mapped = value.map((child, index) => {
          const expanded = expand(child, currentPointer !== null ? `${currentPointer}/${index}` : null, activePointers);
          if (expanded.hitCycle) hitCycle = true;
          return expanded.value;
        });
        return { value: mapped, hitCycle };
      }
      const entries = Object.entries(value).map(([key, child]) => {
        const expanded = expand(child, currentPointer !== null ? `${currentPointer}/${escapePointerSegment(key)}` : null, activePointers);
        if (expanded.hitCycle) hitCycle = true;
        return [key, expanded.value] as const;
      });
      return { value: Object.fromEntries(entries), hitCycle };
    } finally {
      if (addedCurrent) activePointers.delete(currentPointer);
    }
  };
  return expand(root, '#', new Set()).value;
}
