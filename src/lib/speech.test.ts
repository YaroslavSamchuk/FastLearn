import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDanishPhrasePauses,
  clampPlaybackSpeed,
  getAutoPreloadSpeechSpeeds,
  SPEECH_PLAYBACK_SPEEDS,
  toSpeechText
} from './speech.ts';

test('adds commas around a selected phrase without changing its words', () => {
  assert.equal(addDanishPhrasePauses('hyggeligt'), ', hyggeligt ,');
  assert.equal(addDanishPhrasePauses('  Det er hyggeligt.  '), ', Det er hyggeligt ,');
});

test('does not add pauses to empty or punctuation-only selections', () => {
  assert.equal(addDanishPhrasePauses(''), '');
  assert.equal(addDanishPhrasePauses(' , '), '');
});

test('uses the same synthesized speed options for messages and selected phrases', () => {
  assert.deepEqual(SPEECH_PLAYBACK_SPEEDS, [1, 0.7, 0.5]);
  assert.equal(clampPlaybackSpeed(0.7), 0.7);
  assert.equal(clampPlaybackSpeed(0.5), 0.5);
  assert.equal(clampPlaybackSpeed(0.4), 0.5);
  assert.equal(clampPlaybackSpeed(0.8), 0.7);
});

test('auto-preloads only the first playback speed without requesting 2nd and 3rd speeds', () => {
  assert.deepEqual(getAutoPreloadSpeechSpeeds(), [1]);
  assert.deepEqual(getAutoPreloadSpeechSpeeds([1, 0.7, 0.5]), [1]);
  assert.deepEqual(getAutoPreloadSpeechSpeeds([1.25, 0.85, 0.6]), [1.25]);
  assert.deepEqual(getAutoPreloadSpeechSpeeds([0.9, 0.9, 0.5]), [0.9]);
  assert.deepEqual(getAutoPreloadSpeechSpeeds([]), [1]);
});

test('strips non-target and UI correction labels from English speech text', () => {
  assert.equal(
    toSpeechText('Corrected: I went home.\n\nMore natural: I headed home.', 'en'),
    'I went home. I headed home.'
  );
  assert.equal(
    toSpeechText('Виправлено: I went home.\n\nРозмовніше: I headed home. [Link](https://example.com) 🎉', 'en'),
    'I went home. I headed home. Link'
  );
  assert.equal(
    toSpeechText('Rettet: Jeg gik hjem.\n\nDet var **hyggeligt**!', 'da'),
    'Rettet: Jeg gik hjem. Det var hyggeligt!'
  );
  assert.equal(
    toSpeechText('Se her https://example.com/test mere.', 'da'),
    'Se her mere.'
  );
  assert.equal(
    toSpeechText('«slappe af» означає розслаблятися.\n\nDet er godt at slappe af (відпочити).', 'da'),
    'Det er godt at slappe af.'
  );
  assert.equal(
    toSpeechText('## Eksempel\n\n> [!TIP] ==Godt== ord!\n\n| Ord | Eksempel |\n| --- | --- |\n| `hej` | Hej med dig! |', 'da'),
    'Eksempel Godt ord! Ord Eksempel hej Hej med dig!'
  );
});
