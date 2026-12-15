import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeHttpUrl, parseMarkdownDocument, tokenizeInlineMarkdown } from './markdown.ts';

test('parses headings, subtext, inline styles, and maintains sequential global token indices', () => {
  const md = [
    '# Stort **Emne**',
    '-# En lille note under overskriften',
    '',
    'Her er **fed**, *kursiv*, ***begge***, ~~fejl~~, ==fokus==, ++streg++, `ord` og <small>småt</small> tekst.'
  ].join('\n');

  const doc = parseMarkdownDocument(md);
  assert.equal(doc.blocks.length, 3);
  assert.equal(doc.blocks[0].kind, 'heading');
  if (doc.blocks[0].kind === 'heading') {
    assert.equal(doc.blocks[0].level, 1);
  }
  assert.equal(doc.blocks[1].kind, 'subtext');
  assert.equal(doc.blocks[2].kind, 'paragraph');

  // Every clickable token has consecutive 0..N-1 index for word drag selection
  doc.tokens.forEach((tok, idx) => {
    assert.equal(tok.index, idx);
  });

  const fedTok = doc.tokens.find((t) => t.text === 'fed');
  assert.equal(fedTok?.style?.bold, true);

  const kursivTok = doc.tokens.find((t) => t.text === 'kursiv');
  assert.equal(kursivTok?.style?.italic, true);

  const beggeTok = doc.tokens.find((t) => t.text === 'begge');
  assert.equal(beggeTok?.style?.bold, true);
  assert.equal(beggeTok?.style?.italic, true);

  const fejlTok = doc.tokens.find((t) => t.text === 'fejl');
  assert.equal(fejlTok?.style?.strike, true);

  const fokusTok = doc.tokens.find((t) => t.text === 'fokus');
  assert.equal(fokusTok?.style?.highlight, true);

  const stregTok = doc.tokens.find((t) => t.text === 'streg');
  assert.equal(stregTok?.style?.underline, true);

  const ordTok = doc.tokens.find((t) => t.text === 'ord');
  assert.equal(ordTok?.style?.code, true);

  const lilleTok = doc.tokens.find((t) => t.text === 'småt');
  assert.equal(lilleTok?.style?.small, true);
});

test('parses callouts, blockquotes, nested/task lists, tables, hr, and fenced/streaming code blocks', () => {
  const md = [
    '> [!TIP] Husk V2-reglen!',
    '> I dag **går** jeg.',
    '',
    '- [x] Lær *verber*',
    '- [ ] Øv **udtale**',
    '  - Indryk punkt',
    '',
    '| Dansk | Betydning |',
    '| :--- | ---: |',
    '| `hygge` | ==coziness== |',
    '',
    '---',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '```js',
    'const unclosed = true;'
  ].join('\n');

  const doc = parseMarkdownDocument(md);
  assert.equal(doc.blocks[0].kind, 'callout');
  if (doc.blocks[0].kind === 'callout') {
    assert.equal(doc.blocks[0].variant, 'tip');
    assert.equal(doc.blocks[0].blocks.length, 1);
    assert.ok(doc.tokens.some((t) => t.text === 'går' && t.style?.bold === true));
  }

  assert.equal(doc.blocks[1].kind, 'list');
  if (doc.blocks[1].kind === 'list') {
    assert.equal(doc.blocks[1].items[0].checked, true);
    assert.equal(doc.blocks[1].items[1].checked, false);
    assert.equal(doc.blocks[1].items[1].children.length, 1);
  }

  assert.equal(doc.blocks[2].kind, 'table');
  if (doc.blocks[2].kind === 'table') {
    assert.deepEqual(doc.blocks[2].alignments, ['left', 'right']);
    assert.equal(doc.blocks[2].headers.length, 2);
    assert.equal(doc.blocks[2].rows.length, 1);
  }

  assert.equal(doc.blocks[3].kind, 'hr');
  assert.equal(doc.blocks[4].kind, 'code_block');
  if (doc.blocks[4].kind === 'code_block') {
    assert.equal(doc.blocks[4].language, 'ts');
    assert.equal(doc.blocks[4].code, 'const x = 1;');
  }

  // Streaming unclosed fence still renders safely as code block
  assert.equal(doc.blocks[5].kind, 'code_block');
  if (doc.blocks[5].kind === 'code_block') {
    assert.equal(doc.blocks[5].language, 'js');
    assert.equal(doc.blocks[5].code, 'const unclosed = true;');
  }

  // Words inside tables/callouts/lists are clickable; fenced code internals are not clickable word tokens
  assert.ok(doc.tokens.some((t) => t.text === 'hygge'));
  assert.equal(doc.tokens.some((t) => t.text === 'unclosed'), false);
});

test('blocks unsafe link schemes while preserving http/https links and underscores inside identifiers', () => {
  assert.equal(isSafeHttpUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), null);

  const tokens = tokenizeInlineMarkdown('foo_bar_baz og [God](https://ordnet.dk) men [Ond](javascript:alert(1))');
  assert.equal(tokens.find((t) => t.text === 'foo_bar_baz')?.isItalic, undefined);
  assert.equal(tokens.find((t) => t.text === 'God')?.style?.linkHref, 'https://ordnet.dk/');
  assert.equal(tokens.find((t) => t.text === 'Ond)')?.style?.linkHref, undefined);
});
