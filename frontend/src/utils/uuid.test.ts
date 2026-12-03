import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUuid } from './uuid.ts';

test('creates distinct version 4 UUIDs when randomUUID is unavailable over HTTP', (t) => {
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis.crypto, 'randomUUID'));
  const first = createUuid();
  const second = createUuid();
  assert.match(first, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(first, second);
});
