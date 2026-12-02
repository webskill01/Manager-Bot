import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeContact } from '../core/contacts.js';

test('contact is saved on the number and its LID', async () => {
  const calls = [];
  const sock = {
    signalRepository: { lidMapping: { getLIDForPN: async () => '250165436895366:3@lid' } },
    addOrEditContact: async (jid, c) => calls.push([jid, c]),
  };
  await writeContact(sock, '7973451696', 'Anush - 01 EC');
  assert.equal(calls[0][0], '917973451696@s.whatsapp.net');
  assert.equal(calls[0][1].lidJid, '250165436895366@lid');
  assert.equal(calls[0][1].pnJid, '917973451696@s.whatsapp.net');
});

test('no LID known → saved on the number only', async () => {
  const calls = [];
  await writeContact({ addOrEditContact: async (jid, c) => calls.push(c) }, '7973451696', 'X');
  assert.equal(calls[0].lidJid, undefined);
});
