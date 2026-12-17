'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

test('desktop gateway preserves the listener across restart and stop/start, and reports bind failure', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-service-test-'));
  process.env.HOME = process.env.USERPROFILE = home;
  const gateway = require('../local-gateway');
  t.after(() => {
    gateway.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  let fail = false;
  const binds = [];
  t.mock.method(http, 'createServer', () => {
    const server = new EventEmitter();
    server.listen = (port, host, ready) => {
      binds.push([port, host]);
      process.nextTick(() => {
        if (fail) return server.emit('error', new Error('port occupied'));
        server.listening = true;
        server.emit('listening');
        // Skip the real MCP attachment in the HTTP listener callback.
      });
    };
    server.close = done => { server.listening = false; done(); };
    return server;
  });
  gateway.start(12345, () => ({ providers: [] }), () => {}, '0.0.0.0');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gateway.getStatus().running, true);
  await gateway.restart();
  gateway.stop();
  assert.equal(gateway.getStatus().running, false);
  await gateway.restart();
  assert.deepEqual(binds, Array(3).fill([12345, '0.0.0.0']));
  fail = true;
  await assert.rejects(gateway.restart(), /port occupied/);
  assert.equal(gateway.getStatus().running, false);
  fail = false;
  await gateway.restart();
  assert.equal(gateway.getStatus().running, true);
});
