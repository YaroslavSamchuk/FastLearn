import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { extractOfficeDocumentTextFromBuffer, extractRtfText } from './officeParser.ts';
import { prepareAttachmentsForSend } from './attachments.ts';

function buildZip(entries: Array<{ name: string; content: string; compress?: boolean; zeroLocalSizes?: boolean }>): ArrayBuffer {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes = encoder.encode(entry.content);
    const compressed = entry.compress ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes;
    const method = entry.compress ? 8 : 0;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, entry.zeroLocalSizes ? 0x08 : 0, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, entry.zeroLocalSizes ? 0 : compressed.length, true);
    lv.setUint32(22, entry.zeroLocalSizes ? 0 : rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    localParts.push(lh, compressed);
    centralParts.push(ch);
    offset += lh.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out.buffer;
}

test('extracts compressed DOCX paragraphs, tables, Danish characters, and streaming local headers', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
  <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:r><w:t>DIO Mundtlig Fremlæggelse &amp; Håndbog</w:t></w:r></w:p>
      <w:p><w:r><w:t>Del 1:</w:t><w:tab/><w:t>Historie og samfund</w:t><w:br/><w:t>20 minutter</w:t></w:r></w:p>
      <w:tbl>
        <w:tr>
          <w:tc><w:p><w:r><w:t>Emne</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>Tid</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc><w:p><w:r><w:t>Præsentation</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>10 min</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>
    </w:body>
  </w:document>`;

  const buffer = buildZip([
    { name: 'word/document.xml', content: docXml, compress: true, zeroLocalSizes: true },
    { name: 'word/header1.xml', content: '<w:hdr><w:p><w:r><w:t>2026 Exam</w:t></w:r></w:p></w:hdr>', compress: true }
  ]);

  const text = await extractOfficeDocumentTextFromBuffer(
    'DIO_Mundtlig_Fremlæggelse_Noter.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer
  );

  assert.match(text, /DIO Mundtlig Fremlæggelse & Håndbog/);
  assert.match(text, /Del 1:\tHistorie og samfund\n20 minutter/);
  assert.match(text, /Emne \| Tid/);
  assert.match(text, /Præsentation \| 10 min/);
  assert.match(text, /2026 Exam/);

  const docxFile = new File([buffer], 'DIO_Mundtlig_Fremlæggelse_Noter.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  });
  const prepared = await prepareAttachmentsForSend([docxFile]);
  assert.equal(prepared.rejected.length, 0);
  assert.equal(prepared.items.length, 1);
  assert.match(prepared.items[0].payload.textContent || '', /Præsentation \| 10 min/);
});

test('extracts PPTX slides, XLSX shared strings/cells, ODT, and RTF documents accurately', async () => {
  const pptxBuf = buildZip([
    {
      name: 'ppt/slides/slide1.xml',
      content: '<p:sld><a:p><a:t>Introduction Slide</a:t></a:p><a:p><a:t>Key point æøå</a:t></a:p></p:sld>',
      compress: true
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      content: '<p:notes><a:p><a:t>Speak slowly</a:t></a:p></p:notes>',
      compress: true
    }
  ]);
  const pptxText = await extractOfficeDocumentTextFromBuffer('deck.pptx', '', pptxBuf);
  assert.match(pptxText, /\[Slide 1\]/);
  assert.match(pptxText, /Introduction Slide/);
  assert.match(pptxText, /Notes: Speak slowly/);

  const xlsxBuf = buildZip([
    {
      name: 'xl/sharedStrings.xml',
      content: '<sst><si><t>Model</t></si><si><t>Speed</t></si><si><t>Hy4</t></si></sst>',
      compress: true
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content:
        '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c t="s"><v>2</v></c><c><v>90</v></c></row></sheetData></worksheet>',
      compress: true
    }
  ]);
  const xlsxText = await extractOfficeDocumentTextFromBuffer('scores.xlsx', '', xlsxBuf);
  assert.match(xlsxText, /Model \| Speed/);
  assert.match(xlsxText, /Hy4 \| 90/);

  const odtBuf = buildZip([
    {
      name: 'content.xml',
      content: '<office:document-content><text:h>Overskrift</text:h><text:p>Brødtekst</text:p></office:document-content>',
      compress: true
    }
  ]);
  const odtText = await extractOfficeDocumentTextFromBuffer('doc.odt', '', odtBuf);
  assert.match(odtText, /Overskrift\nBrødtekst/);

  const rtfText = extractRtfText('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Hej \\u230?\\\'f8\\par Verden}');
  assert.match(rtfText, /Hej æø\nVerden/);
});
