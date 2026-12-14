import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

before(() => {
  const code = readFileSync(path.join(ROOT, 'extension/lib/xlsx.full.min.js'), 'utf8');
  const load = new Function('exports', 'module', 'require', 'window', `${code}\nreturn (typeof XLSX !== 'undefined') ? XLSX : undefined;`);
  globalThis.XLSX = load(undefined, undefined, undefined, undefined);
});

const { parseExcelBuffer } = await import('../extension/shared/excel-parser.js');
const {
  parseSiteRequests,
  reconcile,
  correctionRows,
  correctionsSheetRows,
  reportSheetRows,
  RECON_STATUS,
} = await import('../extension/shared/reconcile.js');

/** A site export row, keyed by the headers the site uses (some padded with a space). */
const siteRow = (id, amount, { name = 'פלוני אלמוני', item = 'מיטה', status = 'ממתינה לאישור', serial = 'Z1' } = {}) => ({
  'סידורי': serial,
  'שם בית אב': name,
  'מ.זהוי': id,
  'פריט': item,
  'סכום ': String(amount),
  'סטאטוס ': status,
  'מזהה רשומה': 'a1a',
});

let excelRow = 7;
const excel = (id, amount, { first = 'פלוני', last = 'אלמוני', item = 'מיטה' } = {}) => {
  const row = {
    budgetType: 'משפחות', city: 'בני ברק', idNumber: id, lastName: last, firstName: first,
    gender: 'זכר', sector: 'יהודי', maritalStatus: 'נשוי/אה', householdSize: '5',
    birthCountry: 'ישראל', birthDate: '01/02/1990', holocaustSurvivor: 'לא', phone: '0521234567',
    street: 'הרצל', building: '3', settlement: '', item, itemCategory: 'ריהוט', amount,
    justification: 'מצוקה כלכלית', cardNumber1: '', excelRow: excelRow++,
  };
  return { idNumber: id, firstName: first, lastName: last, item, amount, excelRow: row.excelRow, row };
};

const run = (expected, siteObjects, opts = {}) => {
  const site = parseSiteRequests(siteObjects);
  return reconcile({ expected, site: site.rows, siteHasItems: site.hasItems, ...opts });
};
const person = (res, id) => res.people.find((p) => p.idNumber === id);

describe('parseSiteRequests', () => {
  test('reads padded headers, keeps the ת.ז. as 9 digits, flags cancelled requests', () => {
    const { rows, hasItems } = parseSiteRequests([
      siteRow('000123456', 500),
      siteRow('123456', '1,500'),
      siteRow('100000009', 700, { status: 'בקשה בוטלה' }),
      { 'מ.זהוי': '', 'סכום ': '' },
    ]);
    assert.equal(hasItems, true);
    assert.deepEqual(rows.map((r) => [r.idNumber, r.amount, r.cancelled]), [
      ['000123456', 500, false],
      ['000123456', 1500, false],
      ['100000009', 700, true],
    ]);
  });

  test('the older export (no item column) still parses', () => {
    const { rows, hasItems } = parseSiteRequests([{ 'שם בית אב': 'א ב', 'מ.זהוי': '123', 'סכום ': '1000' }]);
    assert.equal(hasItems, false);
    assert.equal(rows[0].amount, 1000);
  });

  test('a file that is not the request list is refused', () => {
    assert.throws(() => parseSiteRequests([{ 'שם': 'x', 'טלפון': '1' }]), /מ.זהוי או סכום/);
  });
});

describe('reconcile', () => {
  test('missing, excess, reserve and ok, per ת.ז.', () => {
    const res = run(
      [
        excel('200000007', 2500), // site 1500 -> missing 1000
        excel('100000009', 700), // site 700 twice -> excess, the later one suspect
        excel('000300005', 400, { item: 'מזון' }), // site 399 -> 1 NIS kept in the source
        excel('111111118', 300), // exact
      ],
      [
        siteRow('200000007', 1500),
        siteRow('100000009', 700, { serial: 'Z100' }),
        siteRow('100000009', 700, { serial: 'Z105' }),
        siteRow('300005', 399, { item: 'מזון' }),
        siteRow('111111118', 300),
      ]
    );
    assert.equal(person(res, '200000007').status, RECON_STATUS.MISSING);
    assert.equal(person(res, '200000007').missing, 1000);
    const dup = person(res, '100000009');
    assert.equal(dup.status, RECON_STATUS.EXCESS);
    assert.deepEqual(dup.suspects.map((s) => s.serial), ['Z105']);
    assert.equal(person(res, '000300005').status, RECON_STATUS.RESERVE);
    assert.equal(person(res, '111111118').status, RECON_STATUS.OK);
    assert.deepEqual(
      [res.summary.missingAmount, res.summary.excessAmount, res.summary.reserve, res.summary.ok],
      [1000, 700, 1, 1]
    );
    // problems first
    assert.equal(res.people[0].status, RECON_STATUS.MISSING);
  });

  test('a split request counts as one total; a cancelled one is left out', () => {
    const res = run(
      [excel('400000003', 2000)],
      [siteRow('400000003', 500), siteRow('400000003', 1500), siteRow('400000003', 2000, { status: 'בקשה בוטלה' })]
    );
    assert.equal(person(res, '400000003').status, RECON_STATUS.OK);
    assert.equal(res.summary.cancelled, 1);
  });

  test('two 1 NIS reserves on two requests are still fine, a 3 NIS gap is not', () => {
    const ok = run([excel('500000000', 2000)], [siteRow('500000000', 1499), siteRow('500000000', 499)]);
    assert.equal(person(ok, '500000000').status, RECON_STATUS.RESERVE);
    const short = run([excel('500000000', 2000)], [siteRow('500000000', 1499), siteRow('500000000', 498)]);
    assert.equal(person(short, '500000000').status, RECON_STATUS.MISSING);
    assert.equal(person(short, '500000000').missing, 3);
  });

  test('right total, wrong item -> item mismatch, nothing to correct', () => {
    const res = run([excel('222222226', 500, { item: 'מיטה' })], [siteRow('222222226', 500, { item: 'ארון בגדים' })]);
    const p = person(res, '222222226');
    assert.equal(p.status, RECON_STATUS.ITEM_MISMATCH);
    assert.equal(correctionRows(res).length, 0);
  });

  test('the extension sent one amount, the site holds another', () => {
    const res = run([excel('600000008', 500)], [siteRow('600000008', 500)], {
      submitted: new Map([['600000008', 1000]]),
    });
    assert.equal(person(res, '600000008').status, RECON_STATUS.SUBMITTED_MISMATCH);
  });

  test('people on the site but not in the file are only counted', () => {
    const res = run([excel('111111118', 300)], [siteRow('111111118', 300), siteRow('333333334', 900)]);
    assert.equal(res.summary.notInFile, 1);
    assert.equal(res.summary.notInFileAmount, 900);
    assert.equal(res.people.length, 1);
  });

  test('a different name on the site is flagged; spelling variants are not', () => {
    const res = run(
      [
        excel('700000006', 300, { first: 'דוד', last: 'ישראלי' }),
        excel('710000004', 300, { first: 'מרים', last: 'גולדשטין' }),
        excel('720000002', 400, { first: 'שירה', last: 'גבאי' }),
        excel('730000000', 400, { first: 'נועה', last: 'בן חיים' }),
      ],
      [
        siteRow('700000006', 300, { name: 'משה ישראלי' }),
        siteRow('710000004', 300, { name: 'מרים גולדשטיין' }),
        siteRow('720000002', 400, { name: "שירה ג'באי" }),
        siteRow('730000000', 400, { name: 'נועה בן חיים כהן' }),
      ]
    );
    assert.deepEqual(res.people.filter((p) => p.nameDiffers).map((p) => p.idNumber), ['700000006']);
  });

  test('a missing amount goes on the row of the item that is short', () => {
    const bed = excel('444444442', 1000, { item: 'מיטה' });
    const food = excel('444444442', 500, { item: 'מזון' });
    const res = run([bed, food], [siteRow('444444442', 1000, { item: 'מיטה' }), siteRow('444444442', 200, { item: 'מזון' })]);
    assert.deepEqual(correctionRows(res).map((c) => [c.row.item, c.amount]), [['מזון', 300]]);
  });

  test('without items in the export, the missing amount goes on the first row', () => {
    const res = run([excel('200000007', 2500)], [{ 'שם בית אב': 'x', 'מ.זהוי': '200000007', 'סכום ': '1500' }]);
    assert.deepEqual(correctionRows(res).map((c) => c.amount), [1000]);
  });

  test('the report has a line per person', () => {
    const res = run([excel('200000007', 2500)], [siteRow('200000007', 1500)]);
    const [line] = reportSheetRows(res);
    assert.equal(line['מצב'], 'חסר באתר');
    assert.equal(line['לתיקון'], 1000);
  });
});

describe('correctionsSheetRows', () => {
  test('the corrections file loads back through the Excel parser with the missing amounts', () => {
    const a = excel('200000007', 2500, { first: 'ראובן', last: 'לוי' });
    const b = excel('800000004', 1200, { first: 'שמעון', last: 'מזרחי', item: 'ביגוד' });
    const res = run([a, b], [siteRow('200000007', 1500), siteRow('800000004', 1000, { item: 'ביגוד' })]);
    const aoa = correctionsSheetRows(correctionRows(res), 'תיקונים');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'גיליון1');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const parsed = parseExcelBuffer(buf, 'fix.xlsx');
    assert.deepEqual(
      parsed.rows.map((r) => [r.idNumber, r.lastName, r.item, r.amount, r.birthDate, r.phone]),
      [
        ['200000007', 'לוי', 'מיטה', 1000, '01/02/1990', '0521234567'],
        ['800000004', 'מזרחי', 'ביגוד', 200, '01/02/1990', '0521234567'],
      ]
    );
    assert.equal(parsed.rows[0].excelRow, 7);
  });
});
