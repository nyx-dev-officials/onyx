'use strict';

/**
 * Integration test over a REAL Windows named pipe.
 *
 * Nothing here is mocked except the Luau VM. Every frame crosses an actual
 * pipe, the ACL is applied by the OS, and the handshake is a real HMAC.
 *
 * Run: node onyx/core/__tests__/pipe.integration.js
 * Exit code 0 = all passed. Any failure exits non-zero with a diff.
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert');

const { Store } = require('../store');
const { Engine } = require('../engine');
const { HarnessClient } = require('../harness');
const { Session } = require('../session');
const { MSG } = require('../protocol');

const results = [];
function test(name, fn) {
  results.push({ name, fn });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, timeout = 3000, step = 25) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await sleep(step);
  }
  return false;
};

function tmpStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onyx-test-'));
  return new Store({ root });
}

// ---------------------------------------------------------------- unit: wire

test('frame round-trips through the decoder', () => {
  const { encodeFrame, FrameDecoder, MSG: M } = require('../protocol');
  const d = new FrameDecoder();
  const buf = encodeFrame(M.STATE, 7, { status: 'attached' });
  const frames = d.push(buf);
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].type, M.STATE);
  assert.strictEqual(frames[0].seq, 7);
  assert.strictEqual(frames[0].body.status, 'attached');
});

test('decoder handles a frame split across chunks', () => {
  const { encodeFrame, FrameDecoder, MSG: M } = require('../protocol');
  const buf = encodeFrame(M.LOG, 1, { text: 'hello world' });
  const d = new FrameDecoder();
  assert.strictEqual(d.push(buf.subarray(0, 5)).length, 0);
  assert.strictEqual(d.push(buf.subarray(5, 15)).length, 0);
  const frames = d.push(buf.subarray(15));
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].body.text, 'hello world');
});

test('decoder decodes two frames in one chunk', () => {
  const { encodeFrame, FrameDecoder, MSG: M } = require('../protocol');
  const both = Buffer.concat([encodeFrame(M.LOG, 1, { a: 1 }), encodeFrame(M.LOG, 2, { a: 2 })]);
  const frames = new FrameDecoder().push(both);
  assert.strictEqual(frames.length, 2);
});

test('decoder rejects an oversized declared body', () => {
  const { FrameDecoder, ProtocolError } = require('../protocol');
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0xffffffff, 0);
  head.writeUInt32LE(1, 4);
  assert.throws(() => new FrameDecoder().push(head), ProtocolError);
});

test('decoder rejects non-JSON body', () => {
  const { FrameDecoder, ProtocolError } = require('../protocol');
  const body = Buffer.from('not json');
  const head = Buffer.alloc(12);
  head.writeUInt32LE(body.length, 0);
  head.writeUInt32LE(1, 4);
  assert.throws(() => new FrameDecoder().push(Buffer.concat([head, body])), ProtocolError);
});

// -------------------------------------------------------------- unit: session

test('session rejects a wrong proof and a reused challenge', () => {
  const s = new Session();
  const ch = s.challenge(4242);
  const good = s.expectedProof(ch.challenge, 4242);
  assert.strictEqual(s.verify({ challenge: ch.challenge, pid: 4242, proof: good }), true);
  s.consume(ch.challenge);
  // Replay of the same challenge after consumption fails.
  assert.strictEqual(s.verify({ challenge: ch.challenge, pid: 4242, proof: good }), false);

  const ch2 = s.challenge(1);
  assert.strictEqual(s.verify({ challenge: ch2.challenge, pid: 1, proof: 'f'.repeat(64) }), false);
});

test('session rejects a proof made for a different pid', () => {
  const s = new Session();
  const ch = s.challenge(100);
  const stolen = s.expectedProof(ch.challenge, 100);
  assert.strictEqual(s.verify({ challenge: ch.challenge, pid: 101, proof: stolen }), false);
});

// ------------------------------------------------------------- unit: store

test('store reads back a corrupt file from the backup', () => {
  const store = tmpStore().init();
  store.write('workspace', { sheets: [{ id: 'a', name: 'one', data: 'x' }], active: 'a' });
  store.write('workspace', { sheets: [{ id: 'b', name: 'two', data: 'y' }], active: 'b' });
  fs.writeFileSync(path.join(store.root, 'workspace.json'), '{ broken');
  const got = store.read('workspace', null);
  assert.ok(got, 'expected a recovered value');
  assert.strictEqual(got.active, 'a');
});

test('store returns the fallback when nothing exists', () => {
  const store = tmpStore().init();
  assert.deepStrictEqual(store.read('nope', { ok: true }), { ok: true });
});

// ------------------------------------------------------- integration: engine

test('engine starts a real pipe listener', async () => {
  const engine = new Engine({ store: tmpStore() });
  const started = await engine.start();
  if (process.platform !== 'win32') {
    assert.strictEqual(started.ok, false);
    await engine.stop();
    return;
  }
  assert.strictEqual(started.ok, true, JSON.stringify(started));
  assert.ok(started.pipe.startsWith('\\\\.\\pipe\\onyx-'));
  await engine.stop();
});

test('a real client authenticates over the pipe and appears in the hub', async () => {
  if (process.platform !== 'win32') return;
  const engine = new Engine({ store: tmpStore() });
  const started = await engine.start();
  assert.strictEqual(started.ok, true);

  const pid = 987654;
  const ch = engine.session.challenge(pid);
  const bootstrap = JSON.parse(engine.session.bootstrap(pid, ch.challenge).toString('utf8'));

  const client = new HarnessClient({
    pipe: started.pipe,
    bootstrap,
    pid,
    name: 'pipe-verify',
  });

  const seen = [];
  const unsub = engine.subscribeClients((list) => seen.push(list));

  const conn = await client.connect();
  assert.strictEqual(conn.ok, true, JSON.stringify(conn));
  client.hello();

  const attached = await waitFor(() => engine.hub.clients.length === 1);
  assert.ok(attached, 'client never appeared in the hub');
  assert.strictEqual(engine.hub.clients[0].clientId, `onyx-${pid}`);
  assert.strictEqual(engine.hub.clients[0].playerName, 'pipe-verify');
  assert.ok(seen.length >= 1, 'clients subscriber was not notified');

  unsub();
  client.close();
  await engine.stop();
});

test('execution round-trips LOAD and EXEC with a result', async () => {
  if (process.platform !== 'win32') return;
  const engine = new Engine({ store: tmpStore() });
  const started = await engine.start();
  const pid = 555001;
  const ch = engine.session.challenge(pid);
  const bootstrap = JSON.parse(engine.session.bootstrap(pid, ch.challenge).toString('utf8'));
  const client = new HarnessClient({ pipe: started.pipe, bootstrap, pid, name: 'runner' });

  await client.connect();
  client.hello();
  await waitFor(() => engine.hub.clients.length === 1);

  const settled = engine.execute([`onyx-${pid}`], 'print("hi")\nprint("there")');
  const res = await settled;
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].ok, true, JSON.stringify(res));
  assert.ok(client.scripts.size >= 1, 'client never received LOAD');

  client.close();
  await engine.stop();
});

test('execution against a disconnected client fails cleanly', async () => {
  if (process.platform !== 'win32') return;
  const engine = new Engine({ store: tmpStore() });
  await engine.start();
  const res = await engine.execute(['onyx-1'], 'print(1)');
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].ok, false);
  assert.match(res[0].error, /not connected/);
  await engine.stop();
});

test('a bad handshake is rejected and never reaches the hub', async () => {
  if (process.platform !== 'win32') return;
  const engine = new Engine({ store: tmpStore() });
  const started = await engine.start();
  const pid = 777001;
  const ch = engine.session.challenge(pid);

  const forged = JSON.parse(
    engine.session.bootstrap(pid, ch.challenge).toString('utf8')
  );
  const client = new HarnessClient({ pipe: started.pipe, bootstrap: forged, pid, name: 'forger' });
  await client.connect();

  // Send a HELLO with a proof that cannot be right.
  client.send(MSG.HELLO, {
    pid,
    challenge: forged.challenge,
    proof: '0'.repeat(64),
    version: 'forged',
  });

  await sleep(300);
  assert.strictEqual(engine.hub.clients.length, 0, 'forged client was accepted');
  assert.strictEqual(client.authenticated, false);
  client.close();
  await engine.stop();
});

test('a non-HELLO first frame closes the connection', async () => {
  if (process.platform !== 'win32') return;
  const engine = new Engine({ store: tmpStore() });
  const started = await engine.start();
  const pid = 777002;
  const ch = engine.session.challenge(pid);
  const bootstrap = JSON.parse(engine.session.bootstrap(pid, ch.challenge).toString('utf8'));
  const client = new HarnessClient({ pipe: started.pipe, bootstrap, pid });

  await client.connect();
  client.send(MSG.STATE, { status: 'attached' });
  await sleep(300);
  assert.strictEqual(engine.hub.clients.length, 0);
  client.close();
  await engine.stop();
});

test('hub coalesces rapid updates into one notification', async () => {
  const engine = new Engine({ store: tmpStore() });
  let notifications = 0;
  engine.subscribeClients(() => {
    notifications += 1;
  });
  for (let i = 0; i < 50; i += 1) {
    engine.hub.upsert({
      clientId: `onyx-${i}`,
      pid: i,
      status: 'attached',
      placeName: `p${i}`,
      universeId: i,
      playerName: 'x',
      version: null,
      attachedAt: Date.now(),
    });
  }
  await sleep(80);
  assert.ok(notifications <= 5, `expected coalescing, got ${notifications} notifications`);
  assert.strictEqual(engine.hub.clients.length, 50);
});

test('workspace persists across engine restarts', async () => {
  const store = tmpStore();
  const a = new Engine({ store });
  await a.saveWorkspace({ active: 't1', sheets: [{ id: 't1', name: 'Main', data: 'print(1)' }] });
  const b = new Engine({ store });
  const ws = await b.getWorkspace();
  assert.strictEqual(ws.active, 't1');
  assert.strictEqual(ws.sheets[0].name, 'Main');
});

// ------------------------------------------------------------------- runner

(async () => {
  let failed = 0;
  for (const t of results) {
    try {
      await t.fn();
      console.log(`  PASS  ${t.name}`);
    } catch (err) {
      failed += 1;
      console.log(`  FAIL  ${t.name}`);
      console.log(`        ${err && err.message ? err.message : err}`);
    }
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
})();
