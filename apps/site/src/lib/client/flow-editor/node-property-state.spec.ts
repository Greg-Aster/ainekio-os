import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isSafeCssColor,
  isSixDigitHexColor,
  validateSafeCssColor,
  withUpdatedNodeProperty,
} from './node-property-state.js'

test('sequential property edits merge from the latest node state', () => {
  const original = {
    title: 'Prompt owner',
    properties: {
      systemPrompt: 'Original prompt',
      temperature: 0.2,
    },
  }

  const firstEdit = withUpdatedNodeProperty(original, 'systemPrompt', 'Edited prompt')
  const secondEdit = withUpdatedNodeProperty(firstEdit, 'temperature', 0.4)

  assert.deepEqual(secondEdit, {
    title: 'Prompt owner',
    properties: {
      systemPrompt: 'Edited prompt',
      temperature: 0.4,
    },
  })
  assert.equal(original.properties.systemPrompt, 'Original prompt')
})

test('malformed property state fails instead of discarding it', () => {
  assert.throws(
    () => withUpdatedNodeProperty({ properties: [] as never }, 'prompt', 'value'),
    /Node properties must be an object/,
  )
})

test('withUpdatedNodeProperty rejects prototype-polluting keys and strips inherited unsafe keys', () => {
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => withUpdatedNodeProperty({ properties: {} }, unsafeKey, { polluted: true }),
      /Unsafe property key/,
    )
  }

  const tainted = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","safe":"ok"}')
  const updated = withUpdatedNodeProperty({ properties: tainted }, 'next', 'value')
  assert.equal(Object.hasOwn(updated.properties!, '__proto__'), false)
  assert.equal(Object.hasOwn(updated.properties!, 'constructor'), false)
  assert.equal(updated.properties!.safe, 'ok')
  assert.equal(updated.properties!.next, 'value')
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test('CSS color allowlist accepts safe colors and rejects arbitrary CSS injection payloads', () => {
  for (const valid of [
    '#abc',
    '#abcd',
    '#8b5cf6',
    '#8b5cf6cc',
    'rgb(12, 34, 56)',
    'rgba(12, 34, 56, 0.5)',
    'rgb(12 34 56 / 50%)',
    'hsl(240, 100%, 50%)',
    'hsla(240deg, 100%, 50%, 0.8)',
    'hsl(120 50% 40% / 0.25)',
    'rebeccapurple',
    'Transparent',
    'currentColor',
  ]) {
    assert.equal(isSafeCssColor(valid), true, `expected ${valid} to be accepted`)
    assert.equal(validateSafeCssColor(valid), null)
  }

  assert.equal(validateSafeCssColor(''), null)
  assert.equal(validateSafeCssColor('   '), null)
  assert.equal(isSixDigitHexColor('#8b5cf6'), true)
  assert.equal(isSixDigitHexColor('#fff'), false)

  for (const invalid of [
    'red; background-image: url(https://evil.example/x)',
    'url(https://evil.example/bg.png)',
    'var(--injected)',
    'expression(alert(1))',
    'red: blue',
    '#12',
    '#12345',
    '#gggggg',
    'rgb(300, 0, 0)',
    'rgba(10, 20, 30, 2)',
    'hsl(10, 150%, 50%)',
    'notacolor',
    'red\ncolor: blue',
  ]) {
    assert.equal(isSafeCssColor(invalid), false, `expected ${invalid} to be rejected`)
    assert.match(validateSafeCssColor(invalid) || '', /valid CSS color/i)
  }
})
