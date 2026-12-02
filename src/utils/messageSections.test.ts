import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTruncatePreview, parseAssistantMessage } from './messageSections.ts';

test('extracts Danish correction + explanation and natural blocks above the main reply', () => {
  const parsed = parseAssistantMessage(
    'Rettet: I dag gik jeg på arbejde.\nForklaring: Efter "i dag" står udsagnsordet før "jeg".\n\nMere naturligt: Jeg tog på arbejde i dag.\n\nHej! Hvordan var din dag på kontoret?'
  );

  assert.deepEqual(parsed.correction, {
    text: 'I dag gik jeg på arbejde.',
    explanation: 'Efter "i dag" står udsagnsordet før "jeg".',
    copyText: 'I dag gik jeg på arbejde.\nEfter "i dag" står udsagnsordet før "jeg".',
    speechText: 'I dag gik jeg på arbejde.'
  });
  assert.deepEqual(parsed.natural, {
    text: 'Jeg tog på arbejde i dag.',
    copyText: 'Jeg tog på arbejde i dag.',
    speechText: 'Jeg tog på arbejde i dag.'
  });
  assert.equal(parsed.reply, 'Hej! Hvordan var din dag på kontoret?');
});

test('supports English labels, Markdown bold labels, and explanation separated by blank line', () => {
  const parsed = parseAssistantMessage(
    '**Corrected:** Yesterday I went to the store.\n\n**Why:** Use past simple "went" with "yesterday".\n\nMore natural: I ran to the store yesterday.\n\nNice! What did you end up cooking?'
  );

  assert.equal(parsed.correction?.text, 'Yesterday I went to the store.');
  assert.equal(parsed.correction?.explanation, 'Use past simple "went" with "yesterday".');
  assert.equal(parsed.natural?.text, 'I ran to the store yesterday.');
  assert.equal(parsed.reply, 'Nice! What did you end up cooking?');
});

test('supports messages with only natural phrasing, only correction, or neither', () => {
  const onlyNatural = parseAssistantMessage(
    'More natural: I grabbed coffee before work.\n\nSounds like a solid morning.'
  );
  assert.equal(onlyNatural.correction, null);
  assert.equal(onlyNatural.natural?.text, 'I grabbed coffee before work.');
  assert.equal(onlyNatural.reply, 'Sounds like a solid morning.');

  const noCoaching = parseAssistantMessage('Tip: Check out the latest release notes!\n\nWhat do you think?');
  assert.equal(noCoaching.correction, null);
  assert.equal(noCoaching.natural, null);
  assert.equal(noCoaching.reply, 'Tip: Check out the latest release notes!\n\nWhat do you think?');
});

test('handles streaming coaching headers before main reply tokens arrive', () => {
  const streamingHeader = parseAssistantMessage('Rettet: Det giver god mening.');
  assert.equal(streamingHeader.correction?.text, 'Det giver god mening.');
  assert.equal(streamingHeader.natural, null);
  assert.equal(streamingHeader.reply, '');
});

test('lifts trailing coaching block after *** divider into collapsible sections', () => {
  const parsed = parseAssistantMessage(
    'Flama er et værktøj til Python.\n\nBruger du ofte nye frameworks?\n\n***\n\nRettet: Hvad betyder Flama, og hvad er det?\nForklaring: "Mener" bruges om personer.'
  );

  assert.equal(parsed.correction?.text, 'Hvad betyder Flama, og hvad er det?');
  assert.equal(parsed.correction?.explanation, '"Mener" bruges om personer.');
  assert.equal(parsed.natural, null);
  assert.equal(
    parsed.reply,
    'Flama er et værktøj til Python.\n\nBruger du ofte nye frameworks?'
  );
});

test('builds a short 4-6 word preview for truncate confirmation', () => {
  assert.equal(
    buildTruncatePreview('Er du sikre på det giver mening i dag?', 5),
    'Er du sikre på det...'
  );
  assert.equal(buildTruncatePreview('Hej med dig!', 5), 'Hej med dig!');
});

test('strips echoed timestamp prefix before extracting coaching sections', () => {
  const parsed = parseAssistantMessage(
    '[Wed 2026-12-02 15:15 GMT+1]\nRettet: Kig på Tencent Hy4.\nForklaring: Bydeform.\n\nMere naturligt: Prøv at tjekke Tencent Hy4 ud.\n\nJeg har kigget på billederne.'
  );

  assert.equal(parsed.correction?.text, 'Kig på Tencent Hy4.');
  assert.equal(parsed.correction?.explanation, 'Bydeform.');
  assert.equal(parsed.natural?.text, 'Prøv at tjekke Tencent Hy4 ud.');
  assert.equal(parsed.reply, 'Jeg har kigget på billederne.');
});
