import ExcelJS from 'exceljs';
import { PassThrough, Readable } from 'stream';
import { buffer } from 'stream/consumers';

/**
 * package.json overrides `exceljs > unzipper` to a release outside the range exceljs declares, to clear
 * GHSA-2756-j7rr-9464. Only the streaming READER loads unzipper, so no other spec would notice an
 * incompatible bump.
 */
describe('exceljs streaming reader on the overridden unzipper', () => {
  it('reads back the rows of a streamed workbook', async () => {
    const out = new PassThrough();
    const bytes = buffer(out);
    const writer = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: out,
      useSharedStrings: true,
    });
    const sheet = writer.addWorksheet('Sheet1');
    sheet.addRow(['name', 'count']).commit();
    sheet.addRow(['عيادة', 3]).commit();
    sheet.commit();
    await writer.commit();

    const reader = new ExcelJS.stream.xlsx.WorkbookReader(
      Readable.from([await bytes]),
      { worksheets: 'emit', sharedStrings: 'cache' },
    );
    const rows: unknown[] = [];
    for await (const worksheet of reader) {
      for await (const row of worksheet) {
        rows.push((row.values as unknown[]).slice(1));
      }
    }

    expect(rows).toEqual([
      ['name', 'count'],
      ['عيادة', 3],
    ]);
  });
});
