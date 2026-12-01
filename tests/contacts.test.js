import test from 'node:test';
import assert from 'node:assert/strict';
import { contactLabel } from '../core/contacts.js';

test('contact names: group "Name - DD", app payers "Name - DD EC"', () => {
  assert.equal(contactLabel('Ravi Kumar', '05-01-2027'), 'Ravi Kumar - 05');
  assert.equal(contactLabel('Ravi', '05-01-2027', true), 'Ravi - 05 EC');
  assert.equal(contactLabel('Ravi', '05-01-2027', true, 'MT'), 'Ravi - 05 EC MT');
});
