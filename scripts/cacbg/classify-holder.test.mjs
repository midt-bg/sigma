// node:test — the libel-critical holder classifier (B4, review #226 / todorkolev 2026-07-30).
// A holder-name cell is classified against the declarant into THREE states, not a byte-equality binary:
//   self    — the cell is the declarant's own name (a complete permutation of it);
//   related — the cell is CONFIDENTLY a different person (≥2 name components the declarant does not have);
//   unknown — anything else: counted NOWHERE (forms no link, so it never reaches the published surface).
// The old `nameKey(holder)===nameKey(declarant) ? 'self' : 'related'` declared a phantom relative for any
// reordering/initial/subset of the declarant's own name; under ADR-0032 that would publish a fabricated
// „свързано лице" card (a libel risk), so the three-state classifier is the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyHolder, holderIsFirstName } from './parse.mjs';

const DECLARANT = 'Иван Петров Георгиев';

test('classifyHolder — self requires a complete name; blanks, initials and subsets stay unknown', () => {
  // A blank required name cell contains no ownership attribution.
  assert.equal(classifyHolder('', DECLARANT), 'unknown');
  assert.equal(classifyHolder('   ', DECLARANT), 'unknown');
  // exact
  assert.equal(classifyHolder('Иван Петров Георгиев', DECLARANT), 'self');
  // Abbreviations must not manufacture a family link or a personal stake:
  assert.equal(classifyHolder('Иван Г. Петров', DECLARANT), 'unknown'); // incomplete name, no attribution
  assert.equal(classifyHolder('Георгиев Иван Петров', DECLARANT), 'self'); // full reorder
  assert.equal(classifyHolder('Иван Георгиев', DECLARANT), 'unknown'); // subset is ambiguous
  // case / spacing / diacritic folding must not change the verdict
  assert.equal(classifyHolder('  иван   петров  ГЕОРГИЕВ ', DECLARANT), 'self');
  assert.equal(classifyHolder('Г. П. Иван', DECLARANT), 'unknown'); // initials are compatible, but do not prove identity
});

test('classifyHolder — related: a confidently different person (≥2 foreign components)', () => {
  // wife: different given + feminine surname form (Георгиева ≠ Георгиев) ⇒ two foreign tokens
  assert.equal(classifyHolder('Мария Георгиева', DECLARANT), 'related');
  assert.equal(classifyHolder('Мария Иванова Георгиева', DECLARANT), 'related');
  // son: different given + patronymic, shares only the family name
  assert.equal(classifyHolder('Стоян Иванов Георгиев', DECLARANT), 'related');
  // wholly unrelated full name
  assert.equal(classifyHolder('Петра Стоянова Димитрова', DECLARANT), 'related');
});

test('classifyHolder — unknown: ambiguous, counted nowhere', () => {
  // exactly one foreign full token — cannot tell self-typo from relative ⇒ unknown
  assert.equal(classifyHolder('Иван Георгиева', DECLARANT), 'unknown'); // fem. surname, else matches
  // a lone token (surname or given only) is insufficient evidence for self
  assert.equal(classifyHolder('Георгиев', DECLARANT), 'unknown');
  assert.equal(classifyHolder('Иван', DECLARANT), 'unknown');
  // a bare initial resolves to nothing decisive
  assert.equal(classifyHolder('Г.', DECLARANT), 'unknown');
  // garbage / non-name
  assert.equal(classifyHolder('—', DECLARANT), 'unknown');
});

test('classifyHolder — an initial never double-consumes one declarant token', () => {
  // holder "И. И." must NOT both match the single declarant "Иван": only one maps, the other is foreign.
  // declarant has one И-token (Иван); "И. И." → one matches Иван, the second И. is unresolved ⇒ not self.
  assert.notEqual(classifyHolder('И. И. И.', DECLARANT), 'self');
});

test('classifyHolder — two and four components', () => {
  const FOUR = 'Анна Мария Петрова Тестова';
  assert.equal(classifyHolder('Анна Мария Петрова Тестова', FOUR), 'self');
  assert.equal(classifyHolder('Тестова Анна Мария Петрова', FOUR), 'self'); // full reorder
  assert.equal(classifyHolder('Анна Петрова Тестова', FOUR), 'unknown'); // three of the four
  assert.equal(classifyHolder('А. М. Петрова Тестова', FOUR), 'unknown'); // initials for two of them
  // Two components are too common to prove identity, even when they are the declarant's whole name.
  assert.equal(classifyHolder('Иван Тестов', 'Иван Тестов'), 'unknown');
  assert.equal(classifyHolder('Тестов Иван', 'Иван Тестов'), 'unknown');
});

test('classifyHolder — one abbreviation of several letters attributes the stake to nobody', () => {
  assert.equal(classifyHolder('Ив. Петров Георгиев', DECLARANT), 'unknown');
  assert.equal(classifyHolder('Иван Петр. Георгиев', DECLARANT), 'unknown');
  assert.equal(classifyHolder('Георгиев Ив. П.', DECLARANT), 'unknown');
});

test('classifyHolder — a missing declarant is unknown, never self/related', () => {
  assert.equal(classifyHolder('Иван Петров Георгиев', ''), 'unknown');
  assert.equal(classifyHolder('Иван Петров Георгиев', '   '), 'unknown');
});

test("holderIsFirstName — only the declarant's own first name, alone, is marked (ADR-0051)", () => {
  assert.equal(holderIsFirstName('ИВАН', DECLARANT), true);
  assert.equal(holderIsFirstName('  иван ', DECLARANT), true);
  // The family name or the patronymic alone is not the first name.
  assert.equal(holderIsFirstName('Георгиев', DECLARANT), false);
  assert.equal(holderIsFirstName('Петров', DECLARANT), false);
  // An initial, another first name, two names or an empty cell are not marked.
  assert.equal(holderIsFirstName('И.', DECLARANT), false);
  assert.equal(holderIsFirstName('Мария', DECLARANT), false);
  assert.equal(holderIsFirstName('Иван Георгиев', DECLARANT), false);
  assert.equal(holderIsFirstName('', DECLARANT), false);
  // A one-word declarant gives nothing to tell a first name from the whole name.
  assert.equal(holderIsFirstName('Иван', 'Иван'), false);
  // The mark never overrides the classifier: the cell itself stays unknown.
  assert.equal(classifyHolder('ИВАН', DECLARANT), 'unknown');
});
