import assert from 'node:assert/strict';
import test from 'node:test';
import { ROBOT_SPEECH_CHUNK_POLICY, splitSpeechText } from './speech-chunks.js';

test('short speech remains one chunk', () => {
  assert.deepEqual(splitSpeechText('Please stand up.'), ['Please stand up.']);
});

test('a short greeting joins the following phrase', () => {
  const text = 'Hello! This is a test of the text to speech system.';
  assert.deepEqual(splitSpeechText(text), [text]);
});

test('a short greeting joins only the next opening phrase of a long response', () => {
  const text = 'Hello, Greg! I can see the doorway, and I am waiting for your next instruction. '
    + 'The battery is ready for the next test.';
  const chunks = splitSpeechText(text);
  assert.equal(chunks[0], 'Hello, Greg! I can see the doorway,');
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(' '), text);
});

test('a standalone greeting is still spoken', () => {
  assert.deepEqual(splitSpeechText('Hello!'), ['Hello!']);
});

test('joining a greeting respects paragraph boundaries', () => {
  assert.deepEqual(splitSpeechText('Hi!\n\nWelcome back.'), ['Hi!', 'Welcome back.']);
});

test('joining a greeting respects a smaller custom chunk limit', () => {
  const text = 'Hi! Welcome back.';
  assert.deepEqual(
    splitSpeechText(text, { preferredChars: 13, maxChars: 13, minTailChars: 4 }),
    ['Hi!', 'Welcome back.'],
  );
});

test('the opening clause is released before a longer conversational sentence', () => {
  const text = 'I can see the doorway, and I am waiting for your next instruction.';
  const chunks = splitSpeechText(text);
  assert.equal(chunks[0], 'I can see the doorway,');
  assert.equal(chunks.join(' '), text);
});

test('tail merging cannot swallow the opening phrase of a three-sentence response', () => {
  const text = 'I can see the doorway, and I am waiting for your next instruction. '
    + 'The battery is at 75 percent, and the room temperature is 22 degrees. '
    + 'I will stay here until you ask me to move.';
  const chunks = splitSpeechText(text);
  assert.equal(chunks[0], 'I can see the doorway,');
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(' '), text);
});

test('splitting speech preserves decimal numbers', () => {
  const text = 'The reading is 3.14 volts. The battery is ready for the next test.';
  assert.equal(splitSpeechText(text).join(' '), text);
});

test('paragraph boundaries are preserved as immediate chunk boundaries', () => {
  assert.deepEqual(
    splitSpeechText('First paragraph.\n\nSecond paragraph.'),
    ['First paragraph.', 'Second paragraph.'],
  );
});

test('a typical response yields a playable first phrase before the full response', () => {
  const text = [
    'I understand that you are disappointed about the cat situation.',
    'I can continue looking around the room using the available camera.',
    'I will let you know if I find anything useful nearby.',
  ].join(' ');
  const chunks = splitSpeechText(text);
  assert.equal(chunks[0], 'I understand that you are disappointed about the cat situation.');
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0]!.length < text.length);
  assert.equal(chunks.join(' '), text);
});

test('robot speech chunk policy keeps short multi-sentence replies in one utterance', () => {
  const shortReply = "I'm doing really well today, Greg! All of my systems are online and ready for your next instruction.";
  assert.deepEqual(splitSpeechText(shortReply, ROBOT_SPEECH_CHUNK_POLICY), [shortReply]);

  const longReply = [
    "I'm doing well today, Greg, and my sensors are online.",
    'The battery is charged and the servos are holding a stable idle posture.',
    'Let me know if you want to test walking, run a diagnostic, or try another voice command.',
  ].join(' ');
  const chunks = splitSpeechText(longReply, ROBOT_SPEECH_CHUNK_POLICY);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], "I'm doing well today, Greg, and my sensors are online.");
  assert.equal(chunks.join(' '), longReply);
});

test('long unpunctuated speech remains bounded', () => {
  const text = Array.from({ length: 100 }, (_, index) => `word${index}`).join(' ');
  const chunks = splitSpeechText(text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 220));
  assert.equal(chunks.join(' '), text);
});

test('invalid chunk policies fail visibly', () => {
  assert.throws(
    () => splitSpeechText('text', { preferredChars: 200, maxChars: 100, minTailChars: 10 }),
    /Invalid speech chunk policy/,
  );
});

test('non-ASCII horizontal whitespace normalizes cleanly without losing characters under tight policies', () => {
  const text = 'Hello,\u00a0Greg!\u2003I\fcan\vsee\u00a0the\u00a0doorway,\u00a0and\u00a0I\u00a0am\u00a0ready\u00a0for\u00a0the\u00a0next\u00a0step.';
  const chunks = splitSpeechText(text, {
    openingChars: 24,
    preferredChars: 28,
    maxChars: 36,
    minTailChars: 6,
  });
  assert.ok(chunks.length >= 2);
  assert.equal(
    chunks.join(' '),
    'Hello, Greg! I can see the doorway, and I am ready for the next step.',
  );
  for (const chunk of chunks) {
    assert.equal(/[\u00a0\f\v\u2003]/.test(chunk), false);
    assert.ok(chunk.length <= 36);
  }
});

test('paragraph boundaries containing non-ASCII horizontal spaces stay separated', () => {
  const chunks = splitSpeechText('First\u00a0paragraph.\n\u00a0\u2003\nSecond\u00a0paragraph.');
  assert.deepEqual(chunks, ['First paragraph.', 'Second paragraph.']);
});
