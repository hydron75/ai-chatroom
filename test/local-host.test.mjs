// [fork] DNS rebinding guard (lib/local-host.mjs). Pure function, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalHost } from '../lib/local-host.mjs';

test('allows localhost names and IP literals', () => {
  for (const h of ['localhost:8321', 'LOCALHOST:8321', 'localhost', '127.0.0.1:8321', '127.0.0.1',
    '[::1]:8321', '[::1]', '192.168.50.4:8321', 'app.localhost:8321']) assert.equal(isLocalHost(h), true, h);
});

test('refuses domain names, empty and malformed hosts', () => {
  for (const h of [undefined, '', 'evil.example:8321', 'evil.example', 'localhost.evil.example:8321',
    '127.0.0.1.nip.io:8321', '[::1', '[::1]x', 'localhost:abc', 'localhost:8321:1']) assert.equal(isLocalHost(h), false, String(h));
});
