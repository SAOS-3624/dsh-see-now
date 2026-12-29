import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptWindowProtocol, windowAlive, windowStatus } from '../src/window.js';

test('协议状态区分 ready、closed 和非法报文', () => {
  const record = { state: 'starting', reason: null, exited: false, ready() {} };
  acceptWindowProtocol(record, '{"version":1,"state":"ready"}');
  assert.equal(record.state, 'ready');
  acceptWindowProtocol(record, 'not-json');
  acceptWindowProtocol(record, '{"version":2,"state":"closed"}');
  assert.equal(record.state, 'ready');
  acceptWindowProtocol(record, '{"version":1,"state":"closed","reason":"user"}');
  assert.deepEqual({ state: record.state, reason: record.reason }, { state: 'closed', reason: 'user' });
  assert.equal(windowStatus(), null);
  assert.equal(typeof windowAlive(), 'boolean');
});


test('ready 给等待器 null（活着），closed/failed 给非空死讯', () => {
  const got = [];
  const mk = () => ({ state: 'starting', reason: null, exited: false, ready: (v) => got.push(v) });
  const a = mk();
  acceptWindowProtocol(a, '{"version":1,"state":"ready"}');
  assert.equal(got.at(-1), null, 'ready 必须被 openWindowOnce 当作活着');
  const b = mk();
  acceptWindowProtocol(b, '{"version":1,"state":"closed","reason":"boom"}');
  assert.ok(got.at(-1), 'closed 必须给 truthy 死讯');
  assert.equal(got.at(-1).code, 'protocol-closed');
  const c = mk();
  acceptWindowProtocol(c, '{"version":1,"state":"failed","reason":"x"}');
  assert.equal(got.at(-1)?.code, 'protocol-failed');
});
