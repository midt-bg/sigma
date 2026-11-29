import { test } from 'node:test';
import assert from 'node:assert/strict';
import { companyNameKey } from '../../packages/shared/src/company-name-key.ts';
import { namesCompany, resolveDeclaredCompany, stemIndex } from './resolve-company.mjs';
const companies = [
  ['111111119', 'АЛФА ЕООД'],
  ['222222229', 'БЕТА ЕООД'],
  ['333333338', 'ГЕНЕРИК ООД'],
  ['444444447', 'ГЕНЕРИК ООД'],
];
const byKey = new Map(),
  bidderByEik = new Map();
for (const [eik, name] of companies) {
  const key = companyNameKey(name),
    rows = byKey.get(key) ?? new Map();
  rows.set(eik, { eik, name, valid: true });
  byKey.set(key, rows);
  bidderByEik.set(eik, { eik, name });
}
const resolve = (text) => resolveDeclaredCompany(text, { byKey, bidderByEik });
test('clean names and one corroborated EIK retain their exact source identity', () => {
  assert.deepEqual(resolve('„Алфа“ ЕООД'), { eik: '111111119', method: 'exact_name_key' });
  assert.deepEqual(resolve('Алфа ЕООД, ЕИК 111111119'), {
    eik: '111111119',
    method: 'declared_eik',
  });
  assert.deepEqual(resolve(',,Алфа" ЕООД'), { eik: '111111119', method: 'extracted_name' });
});
test('a conflicting or unknown stated EIK cannot fall back to the company name', () => {
  for (const text of [
    'Алфа ЕООД, ЕИК 222222229',
    'Алфа ЕООД, ЕИК 999999999',
    'Алфа ЕООД, ЕИК 111111119 или 222222229',
  ])
    assert.deepEqual(resolve(text), { ambiguous: true }, text);
});
test('multiple company candidates cannot select the first, even if only one is a known bidder', () => {
  for (const text of [
    '„Алфа" ЕООД; „Бета" ЕООД',
    '„Алфа" ЕООД; „Неизвестна" ЕООД',
    '„Алфа" ЕООД; „Бета" ЕООД, ЕИК 111111119',
  ])
    assert.deepEqual(resolve(text), { ambiguous: true }, text);
});
test('a name collision needs a single stated EIK with the same full name', () => {
  assert.deepEqual(resolve('Генерик ООД'), { ambiguous: true, eiks: ['333333338', '444444447'] });
  assert.deepEqual(resolve('Генерик ООД, ЕИК 333333338'), {
    eik: '333333338',
    method: 'declared_eik',
  });
  assert.equal(resolve('неразпознаваемо поле'), null);
  assert.equal(resolve(''), null);
});

test('an unknown prefixed company cannot match a known shorter bidder', () => {
  assert.equal(resolve('ГД „Алфа“ ЕООД'), null);
  assert.deepEqual(resolve('ГД „Алфа“ ЕООД, ЕИК 111111119'), { ambiguous: true });
});

test('hyphen spacing is tolerated only behind a single corroborated EIK', () => {
  const company = { eik: '111111119', name: 'ТЕСТ - 42 ООД', valid: true };
  const indexes = {
    byKey: new Map([[companyNameKey(company.name), new Map([[company.eik, company]])]]),
    bidderByEik: new Map([[company.eik, company]]),
  };
  assert.deepEqual(resolveDeclaredCompany('ТЕСТ-42 ООД, ЕИК 111111119', indexes), {
    eik: company.eik,
    method: 'declared_eik',
  });
  assert.equal(resolveDeclaredCompany('ТЕСТ-42 ООД', indexes), null);
  for (const input of [
    'ТЕСТ 42 ООД, ЕИК 111111119',
    'ДРУГ ТЕСТ-42 ООД, ЕИК 111111119',
    'ТЕСТ-42 ЕООД, ЕИК 111111119',
  ])
    assert.deepEqual(resolveDeclaredCompany(input, indexes), { ambiguous: true });
});

test('the stem step names a company only when every exact step found nothing', () => {
  const byStem = stemIndex([
    ...companies.map(([eik, name]) => ({ eik, name })),
    { eik: '555555556', name: 'ТЕСТИЛОН - ПЪРВИ И СИЕ ЕТ' },
    { eik: '666666665', name: 'ИВА' },
  ]);
  const stem = (text) => resolveDeclaredCompany(text, { byKey, bidderByEik, byStem });
  assert.deepEqual(stem('„Алфа“ ЕООД'), { eik: '111111119', method: 'exact_name_key' });
  assert.deepEqual(stem('Алфа ООД'), { eik: '111111119', method: 'name_stem' });
  assert.deepEqual(stem('„Тестилон – Първи и сие“ ЕТ'), {
    eik: '555555556',
    method: 'name_stem',
  });
  assert.deepEqual(stem('Генерик ЕООД'), { ambiguous: true });
  assert.equal(stem('ГД „Алфа“ ЕООД'), null);
  // Stems under four letters are not indexed.
  assert.equal(stem('Ива ЕТ'), null);
});

test('namesCompany re-proves a link by the method that made it', () => {
  const names = ['ТЕСТИЛОН - ПЪРВИ И СИЕ ЕТ', 'ТЕСТИЛОН ЕООД'];
  assert.ok(namesCompany('„Тестилон – Първи и сие“ ЕТ', 'name_stem', names));
  assert.ok(namesCompany('„Тестилон“ ЕООД, ЕИК 555555556', 'declared_eik', names));
  assert.ok(namesCompany('„Тестилон“ ЕООД', 'extracted_name', names));
  assert.ok(!namesCompany('съдружник в Тестилон ЕООД', 'extracted_name', names));
  assert.ok(!namesCompany('„Тестилон – Първи и сие“ ЕТ', 'extracted_name', names));
  assert.ok(!namesCompany('„Бета“ ООД', 'name_stem', names));
  assert.ok(!namesCompany('Ива ЕТ', 'name_stem', ['ИВА ООД']));
  assert.ok(!namesCompany('Тестилон ЕООД', 'exact_name_key', names));
});

test('namesake companies resolve to the one partida that names the declarant', () => {
  const asked = [];
  const namesake = (eiks) => {
    asked.push(eiks);
    return eiks.includes('444444447') ? '444444447' : null;
  };
  const viaRegister = (text) => resolveDeclaredCompany(text, { byKey, bidderByEik, namesake });
  assert.deepEqual(viaRegister('„Генерик“ ООД'), { eik: '444444447', method: 'registry_namesake' });
  assert.deepEqual(asked, [['333333338', '444444447']]);
  // A stated ЕИК still decides before the register is asked.
  assert.deepEqual(viaRegister('Генерик ООД, ЕИК 333333338'), {
    eik: '333333338',
    method: 'declared_eik',
  });
  // A register that names the declarant in neither (or both) partidas leaves the name ambiguous.
  const silent = resolveDeclaredCompany('Генерик ООД', {
    byKey,
    bidderByEik,
    namesake: () => null,
  });
  assert.deepEqual(silent, { ambiguous: true, eiks: ['333333338', '444444447'] });
  assert.ok(namesCompany('„Генерик“ ООД', 'registry_namesake', ['ГЕНЕРИК ООД']));
  assert.ok(!namesCompany('„Генерик“ ООД', 'registry_namesake', ['АЛФА ЕООД']));
});

test('multi-EIK name_stem collisions disambiguate through namesake and otherwise expose candidate EIKs', () => {
  const byStem = stemIndex([
    ...companies.map(([eik, name]) => ({ eik, name })),
    { eik: '777777774', name: 'СТЕМИКС ЕООД' },
    { eik: '888888883', name: 'СТЕМИКС ООД' },
  ]);
  const asked = [];
  const resolved = resolveDeclaredCompany('СТЕМИКС', {
    byKey,
    bidderByEik,
    byStem,
    namesake: (eiks) => {
      asked.push(eiks);
      return eiks.includes('777777774') ? '777777774' : null;
    },
  });
  assert.deepEqual(resolved, { eik: '777777774', method: 'name_stem' });
  assert.deepEqual(asked, [['777777774', '888888883']]);

  const unresolved = resolveDeclaredCompany('СТЕМИКС', {
    byKey,
    bidderByEik,
    byStem,
    namesake: () => null,
  });
  assert.deepEqual(unresolved, { ambiguous: true, eiks: ['777777774', '888888883'] });
});
