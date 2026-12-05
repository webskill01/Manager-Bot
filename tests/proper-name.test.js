import { test } from 'node:test';
import assert from 'node:assert/strict';
import { properName } from '../core/globalConfig.js';
import { contactLabel } from '../core/contacts.js';

test('names are stored First-letter-capital, never all caps or all small', () => {
  assert.equal(properName('GURPREET SINGH'), 'Gurpreet Singh');
  assert.equal(properName('  harjit   kaur '), 'Harjit Kaur');
  assert.equal(properName('r.k. sharma'), 'R.K. Sharma');
  assert.equal(properName('ram-lal'), 'Ram-Lal');
  assert.equal(properName(''), '');
  assert.equal(contactLabel('SONU', '02-12-2026', false, '', 'D'), 'Sonu - 2 D');
  assert.equal(contactLabel('sonu bains', '02-12-2026', true), 'Sonu Bains - 02 EC');
});
