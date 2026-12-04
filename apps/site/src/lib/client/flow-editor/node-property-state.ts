export interface NodeDataWithProperties extends Record<string, unknown> {
  properties?: Record<string, unknown>
}

const UNSAFE_PROPERTY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const SAFE_CSS_COLOR_KEYWORDS = new Set([
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'black',
  'blanchedalmond', 'blue', 'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse',
  'chocolate', 'coral', 'cornflowerblue', 'cornsilk', 'crimson', 'currentcolor', 'cyan',
  'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey', 'darkkhaki',
  'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred', 'darksalmon',
  'darkseagreen', 'darkslateblue', 'darkslategray', 'darkslategrey', 'darkturquoise',
  'darkviolet', 'deeppink', 'deepskyblue', 'dimgray', 'dimgrey', 'dodgerblue', 'firebrick',
  'floralwhite', 'forestgreen', 'fuchsia', 'gainsboro', 'ghostwhite', 'gold', 'goldenrod',
  'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink', 'indianred', 'indigo',
  'ivory', 'khaki', 'lavender', 'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue',
  'lightcoral', 'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey',
  'lightpink', 'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray',
  'lightslategrey', 'lightsteelblue', 'lightyellow', 'lime', 'limegreen', 'linen', 'magenta',
  'maroon', 'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple', 'mediumseagreen',
  'mediumslateblue', 'mediumspringgreen', 'mediumturquoise', 'mediumvioletred', 'midnightblue',
  'mintcream', 'mistyrose', 'moccasin', 'navajowhite', 'navy', 'oldlace', 'olive', 'olivedrab',
  'orange', 'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise',
  'palevioletred', 'papayawhip', 'peachpuff', 'peru', 'pink', 'plum', 'powderblue', 'purple',
  'rebeccapurple', 'red', 'rosybrown', 'royalblue', 'saddlebrown', 'salmon', 'sandybrown',
  'seagreen', 'seashell', 'sienna', 'silver', 'skyblue', 'slateblue', 'slategray', 'slategrey',
  'snow', 'springgreen', 'steelblue', 'tan', 'teal', 'thistle', 'tomato', 'transparent',
  'turquoise', 'violet', 'wheat', 'white', 'whitesmoke', 'yellow', 'yellowgreen',
])

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const SIX_DIGIT_HEX_RE = /^#[0-9a-f]{6}$/i
const RGB_COMMA_RE = /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?)\s*,\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?)\s*,\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?)(?:\s*,\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?))?\s*\)$/i
const RGB_SPACE_RE = /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?)\s+([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?)\s+([0-9]+(?:\.[0-9]+)?%?)(?:\s*\/\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?))?\s*\)$/i
const HSL_COMMA_RE = /^hsla?\(\s*([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:deg|rad|grad|turn)?)\s*,\s*([0-9]+(?:\.[0-9]+)?%|\.[0-9]+%)\s*,\s*([0-9]+(?:\.[0-9]+)?%|\.[0-9]+%)(?:\s*,\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?))?\s*\)$/i
const HSL_SPACE_RE = /^hsla?\(\s*([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:deg|rad|grad|turn)?)\s+([0-9]+(?:\.[0-9]+)?%|\.[0-9]+%)\s+([0-9]+(?:\.[0-9]+)?%|\.[0-9]+%)(?:\s*\/\s*([0-9]+(?:\.[0-9]+)?%?|\.[0-9]+%?))?\s*\)$/i

function isNumericInRange(token: string, maxNumber: number, maxPercent = 100): boolean {
  const isPercent = token.endsWith('%')
  const numeric = Number(isPercent ? token.slice(0, -1) : token)
  const limit = isPercent ? maxPercent : maxNumber
  return Number.isFinite(numeric) && numeric >= 0 && numeric <= limit
}

export function isSixDigitHexColor(value: unknown): value is string {
  return typeof value === 'string' && SIX_DIGIT_HEX_RE.test(value.trim())
}

/**
 * Validate a CSS color string against a strict safe allowlist:
 * hex (#rgb/#rgba/#rrggbb/#rrggbbaa), numeric rgb()/rgba()/hsl()/hsla(),
 * or standard alphabetic CSS color keywords.
 */
export function isSafeCssColor(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/[;:{}\\"'\n\r]/.test(trimmed) || /url\s*\(/i.test(trimmed)) return false

  if (HEX_COLOR_RE.test(trimmed)) return true
  if (SAFE_CSS_COLOR_KEYWORDS.has(trimmed.toLowerCase())) return true

  const rgbMatch = RGB_COMMA_RE.exec(trimmed) || RGB_SPACE_RE.exec(trimmed)
  if (rgbMatch) {
    const [, r, g, b, alpha] = rgbMatch
    if (!isNumericInRange(r, 255) || !isNumericInRange(g, 255) || !isNumericInRange(b, 255)) {
      return false
    }
    return alpha === undefined || isNumericInRange(alpha, 1)
  }

  const hslMatch = HSL_COMMA_RE.exec(trimmed) || HSL_SPACE_RE.exec(trimmed)
  if (hslMatch) {
    const [, hue, sat, light, alpha] = hslMatch
    const hueValue = Number(hue.replace(/(?:deg|rad|grad|turn)$/i, ''))
    if (!Number.isFinite(hueValue)) return false
    if (!isNumericInRange(sat, 100) || !isNumericInRange(light, 100)) return false
    return alpha === undefined || isNumericInRange(alpha, 1)
  }

  return false
}

export function validateSafeCssColor(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') return 'Enter a valid CSS color.'
  if (value.trim() === '') return null
  return isSafeCssColor(value)
    ? null
    : 'Enter a valid CSS color (hex, rgb/rgba, hsl/hsla, or a standard CSS color name).'
}

/**
 * Return node data with one property updated from the latest graph-state value.
 * Callers must pass the current node data for every edit; this keeps sibling
 * field changes atomic without introducing component-local property state.
 */
export function withUpdatedNodeProperty(
  data: NodeDataWithProperties,
  propertyKey: string,
  value: unknown,
): NodeDataWithProperties {
  if (UNSAFE_PROPERTY_KEYS.has(propertyKey)) {
    throw new TypeError(`Unsafe property key: ${propertyKey}`)
  }

  if (
    data.properties !== undefined
    && (data.properties === null || typeof data.properties !== 'object' || Array.isArray(data.properties))
  ) {
    throw new TypeError('Node properties must be an object')
  }

  const nextProperties: Record<string, unknown> = {}
  for (const [key, existingValue] of Object.entries(data.properties ?? {})) {
    if (UNSAFE_PROPERTY_KEYS.has(key)) continue
    nextProperties[key] = existingValue
  }
  nextProperties[propertyKey] = value

  return {
    ...data,
    properties: nextProperties,
  }
}
