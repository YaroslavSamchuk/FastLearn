import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_SELECTION_WORDS,
  clampSelectionRange,
  normalizeAssistantText,
  tokenizeMessage
} from './textTokens.ts';

test('removes whitespace before punctuation and strips echoed timestamp lines', () => {
  assert.equal(
    normalizeAssistantText('Tak\n, det vil jeg huske.'),
    'Tak, det vil jeg huske.'
  );
  assert.equal(
    normalizeAssistantText('[Wed 2026-12-02 15:15 GMT+1]\nRettet: Hej!\n\nMere naturligt: Dav!'),
    'Rettet: Hej!\n\nMere naturligt: Dav!'
  );
});

test('preserves spaces around bold/italic segments when tokenizing', () => {
  const tokens = tokenizeMessage('f.eks. **Amazon Ergo** (17,81 s) til at **starte** svaret og **A** *B*');
  const reconstructed = tokens.map((t) => t.text + t.separator).join('');
  assert.equal(reconstructed, 'f.eks. Amazon Ergo (17,81 s) til at starte svaret og A B');
});

test('preserves intentional paragraph breaks', () => {
  assert.equal(
    normalizeAssistantText('Første sætning.\n\nAnden sætning.'),
    'Første sætning.\n\nAnden sætning.'
  );
});

test('clamps word drag selection to at most 20 words in either direction', () => {
  assert.equal(MAX_SELECTION_WORDS, 20);
  assert.deepEqual(clampSelectionRange(5, 35), { start: 5, end: 24 });
  assert.deepEqual(clampSelectionRange(30, 0), { start: 30, end: 11 });
  assert.deepEqual(clampSelectionRange(4, 10), { start: 4, end: 10 });
});
