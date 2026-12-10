import fontkit from '@pdf-lib/fontkit';
import fs from 'fs';
import pako from 'pako';

import {
  PDFArray,
  PDFContentStream,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFPage,
  PDFRawStream,
  PageSizes,
  decodePDFRawStream,
} from 'src/index';

const ubuntuFont = fs.readFileSync('./assets/fonts/ubuntu/Ubuntu-R.ttf');
const sourceHanFont = fs.readFileSync(
  './assets/fonts/source_hans_jp/SourceHanSerifJP-Regular.otf',
);

interface EmbeddedFont {
  font: PDFDict;
  fontFile: PDFRawStream;
  toUnicode: PDFRawStream;
}

const embeddedFonts = (doc: PDFDocument): EmbeddedFont[] => {
  const fonts: EmbeddedFont[] = [];
  const objects = doc.context.enumerateIndirectObjects();
  const lookupStream = (
    dict: PDFDict,
    key: PDFName,
  ): PDFRawStream | undefined => {
    const value = dict.context.lookup(dict.get(key));
    return value instanceof PDFRawStream ? value : undefined;
  };

  for (const [, object] of objects) {
    if (
      !(object instanceof PDFDict) ||
      object.get(PDFName.of('Type')) !== PDFName.of('Font') ||
      object.get(PDFName.of('Subtype')) !== PDFName.of('Type0')
    ) {
      continue;
    }

    const descendantFonts = object.lookup(PDFName.of('DescendantFonts'));
    if (!(descendantFonts instanceof PDFArray)) continue;
    const descendants = descendantFonts.lookup(0);
    if (!(descendants instanceof PDFDict)) continue;

    const descriptor = descendants.lookup(PDFName.of('FontDescriptor'));
    if (!(descriptor instanceof PDFDict)) continue;

    const fontFile =
      lookupStream(descriptor, PDFName.of('FontFile2')) ||
      lookupStream(descriptor, PDFName.of('FontFile3'));
    const toUnicode = lookupStream(object, PDFName.of('ToUnicode'));
    if (!fontFile || !toUnicode) continue;

    fonts.push({ font: object, fontFile, toUnicode });
  }

  return fonts;
};

const decodedCmap = ({ toUnicode }: EmbeddedFont): string =>
  new TextDecoder().decode(pako.inflate(toUnicode.contents));

const cmapContains = (font: EmbeddedFont, text: string): boolean => {
  const cmap = decodedCmap(font);
  return text
    .split('')
    .map((char) => char.codePointAt(0)!.toString(16).toUpperCase())
    .every((hex) => cmap.includes(hex.padStart(4, '0')));
};

const pageContentText = (page: PDFPage): string => {
  const contents = page.node.Contents();
  if (!contents) return '';

  const streams =
    contents instanceof PDFArray
      ? Array.from({ length: contents.size() }, (_, idx) =>
          contents.lookup(idx),
        )
      : [contents];

  return streams
    .map((stream) => {
      if (stream instanceof PDFContentStream) {
        return new TextDecoder().decode(stream.getUnencodedContents());
      }
      if (stream instanceof PDFRawStream) {
        return new TextDecoder().decode(decodePDFRawStream(stream).decode());
      }
      return '';
    })
    .join('\n');
};

describe('PDF report regressions', () => {
  it('reuses font objects when text is appended after a save', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(ubuntuFont, { subset: true });

    for (let idx = 0; idx < 6; idx++) {
      doc.addPage(PageSizes.A4).drawText(`Report ${idx}`, { font, size: 10 });
    }
    const firstSave = await doc.save();

    const lastPage = doc.getPage(doc.getPageCount() - 1);
    for (let idx = 0; idx < 5; idx++) {
      lastPage.drawText(`Appendix ${idx}`, { font, size: 10 });
    }
    const appendedSave = await doc.save();

    expect(appendedSave.length).toBeLessThanOrEqual(firstSave.length * 1.2);
    expect(embeddedFonts(doc)).toHaveLength(1);
    expect(cmapContains(embeddedFonts(doc)[0], 'ReportAppendix')).toBe(true);

    const loaded = await PDFDocument.load(appendedSave, {
      updateMetadata: false,
    });
    const lastAppendix = String(font.encodeText('Appendix 4'));
    expect(pageContentText(loaded.getPage(5))).toContain(lastAppendix);
  });

  it('keeps glyphs added after the subset was first embedded', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(sourceHanFont, { subset: true });

    doc.addPage(PageSizes.A4).drawText('門診報告', { font, size: 10 });
    await doc.save();

    doc.addPage(PageSizes.A4).drawText('僌', { font, size: 10 });
    const saved = await doc.save();

    const fonts = embeddedFonts(doc);
    expect(fonts).toHaveLength(1);
    expect(cmapContains(fonts[0], '門診報告僌')).toBe(true);

    const loaded = await PDFDocument.load(saved, { updateMetadata: false });
    const rareGlyph = String(font.encodeText('僌'));
    expect(pageContentText(loaded.getPage(1))).toContain(rareGlyph);
  });

  it('embeds a font into every document that shares it', async () => {
    const doc1 = await PDFDocument.create({ updateMetadata: false });
    const doc2 = await PDFDocument.create({ updateMetadata: false });
    doc1.registerFontkit(fontkit);
    doc2.registerFontkit(fontkit);

    const font = await doc1.embedFont(ubuntuFont, { subset: true });
    doc1.addPage(PageSizes.A4).drawText('Alpha', { font, size: 10 });
    doc2.addPage(PageSizes.A4).drawText('Bravo', { font, size: 10 });

    await doc1.save();
    await doc2.save();

    const fonts1 = embeddedFonts(doc1);
    const fonts2 = embeddedFonts(doc2);
    expect(fonts1).toHaveLength(1);
    expect(fonts2).toHaveLength(1);
    expect(cmapContains(fonts1[0], 'AlphaBravo')).toBe(true);
    expect(cmapContains(fonts2[0], 'AlphaBravo')).toBe(true);
  });

  it('normalizes copied pages to the destination page size', async () => {
    const source = await PDFDocument.create({ updateMetadata: false });
    source.addPage(PageSizes.Letter);

    const destination = await PDFDocument.create({ updateMetadata: false });
    const [copied] = await destination.copyPages(source, [0]);
    destination.addPage(copied);
    destination.addPage(PageSizes.A4);

    expect(copied.getSize()).toEqual({
      width: PageSizes.A4[0],
      height: PageSizes.A4[1],
    });
    expect(destination.getPage(1).getSize()).toEqual({
      width: PageSizes.A4[0],
      height: PageSizes.A4[1],
    });
  });
});
