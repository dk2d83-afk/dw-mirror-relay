'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { WebSocket } = require('ws');
const { createRelay, normalizeCode, peekBinaryTarget } = require('../server');

let relay;
let base;
let wsBase;

before(async () => {
  relay = createRelay({
    log: false,
    // 테스트에서는 같은 IP 에서 많이 붙으므로 제한을 넉넉히
    connPerMinute: 10000,
    maxPerIp: 500,
    maxViewers: 3,
    pendingRoomMs: 60000,
  });
  const addr = await relay.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addr.port}`;
  wsBase = `ws://127.0.0.1:${addr.port}`;
});

after(async () => {
  await relay.close();
});

// ------------------------------------------------------------------ tools ---

function makeInbox(ws) {
  const inbox = { items: [], waiters: [] };
  ws.on('message', (data, isBinary) => {
    const item = { isBinary, data: Buffer.from(data) };
    if (!isBinary) item.text = data.toString('utf8');
    const idx = inbox.waiters.findIndex((w) => {
      try {
        return w.pred(item);
      } catch {
        return false;
      }
    });
    if (idx >= 0) {
      const [w] = inbox.waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(item);
      return;
    }
    inbox.items.push(item);
  });
  return inbox;
}

function nextItem(inbox, pred, ms = 3000) {
  const idx = inbox.items.findIndex((item) => pred(item));
  if (idx >= 0) return Promise.resolve(inbox.items.splice(idx, 1)[0]);
  return new Promise((resolve, reject) => {
    const waiter = { pred, resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const i = inbox.waiters.indexOf(waiter);
      if (i >= 0) inbox.waiters.splice(i, 1);
      reject(new Error('timeout waiting for message'));
    }, ms);
    inbox.waiters.push(waiter);
  });
}

function open(query, url = wsBase) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}/ws?${query}`);
    const inbox = makeInbox(ws);
    ws.once('open', () => resolve({ ws, inbox }));
    ws.once('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => {
        reject(Object.assign(new Error(`http ${res.statusCode}`), { status: res.statusCode, body }));
      });
    });
    ws.once('error', (err) => {
      if (ws.readyState !== WebSocket.OPEN) reject(err);
    });
  });
}

async function join(query, url = wsBase) {
  const conn = await open(query, url);
  conn.next = (pred, ms) => nextItem(conn.inbox, pred, ms);
  conn.json = async (pred, ms) => {
    const item = await conn.next((i) => !i.isBinary && pred(parse(i)), ms);
    return parse(item);
  };
  return conn;
}

function parse(item) {
  if (!item || item.isBinary) return null;
  try {
    return JSON.parse(item.text);
  } catch {
    return null;
  }
}

function closeCode(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve(ws._closeCode ?? null);
      return;
    }
    ws.once('close', (code) => resolve(code));
  });
}

function frame(op, meta, payload) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const head = Buffer.alloc(5);
  head[0] = op;
  head.writeUInt32BE(metaBuf.length, 1);
  return Buffer.concat([head, metaBuf, payload]);
}

async function wait(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

// ------------------------------------------------------------------ tests ---

test('health check returns 200 JSON with ok and rooms', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.app, 'dW_Mirror');
  assert.equal(typeof body.rooms, 'number');
  assert.equal(typeof body.clients, 'number');
});

test('root page and version.json respond', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /dW_Mirror/);

  const ver = await (await fetch(`${base}/version.json`)).json();
  assert.equal(ver.relay, 'dw-mirror-relay');
  assert.equal(ver.maker, '신동우(도희아빠)');
});

test('unknown path returns 404 JSON', async () => {
  const res = await fetch(`${base}/nope`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).ok, false);
});

test('invalid room code is rejected with 401', async () => {
  await assert.rejects(
    open('code=%20%20&role=host'),
    (err) => err.status === 401
  );
  await assert.rejects(
    open('code=AB&role=host'),
    (err) => err.status === 401
  );
});

test('normalizeCode accepts app codes and rejects junk', () => {
  assert.equal(normalizeCode(' mom-7f3k '), 'MOM-7F3K');
  assert.equal(normalizeCode('123456'), '123456');
  assert.equal(normalizeCode('ab'), null);
  assert.equal(normalizeCode('bad code'), null);
  assert.equal(normalizeCode('a--b'), null);
});

test('host and viewer pair, relay JSON both ways', async () => {
  const host = await join('code=PAIR-0001&role=host&name=Mom&w=1080&h=2400&model=Pixel');
  const welcome = await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  assert.equal(welcome.role, 'host');
  assert.equal(welcome.id, 'host:Mom');

  const viewer = await join('code=PAIR-0001&role=viewer&name=Me');
  const vWelcome = await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  assert.equal(vWelcome.role, 'viewer');

  const devices = await viewer.json((j) => j && j.t === 'devices');
  assert.equal(devices.relay, true);
  assert.deepEqual(
    devices.list.map((d) => d.id),
    ['host:Mom', 'viewer:Me']
  );

  // host -> viewer
  host.ws.send(JSON.stringify({ t: 'touch', a: 'tap', x: 12, y: 34 }));
  const down = await viewer.json((j) => j && j.t === 'touch');
  assert.deepEqual(down, { t: 'touch', a: 'tap', x: 12, y: 34 });

  // viewer -> host
  viewer.ws.send(JSON.stringify({ t: 'watch', target: 'host:Mom' }));
  const up = await host.json((j) => j && j.t === 'watch');
  assert.deepEqual(up, { t: 'watch', target: 'host:Mom' });

  // host -> viewer : clip / filehit / state 등도 그대로
  host.ws.send(JSON.stringify({ t: 'clip', text: '안녕하세요 📋' }));
  const clip = await viewer.json((j) => j && j.t === 'clip');
  assert.equal(clip.text, '안녕하세요 📋');

  host.ws.close();
  viewer.ws.close();
});

test('raw non-JSON text is relayed unchanged', async () => {
  const host = await join('code=RAW-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewer = await join('code=RAW-0001&role=viewer');
  await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  host.ws.send('hello-raw-text');
  const got = await viewer.next((i) => !i.isBinary && i.text === 'hello-raw-text');
  assert.equal(got.text, 'hello-raw-text');

  host.ws.close();
  viewer.ws.close();
});

test('binary screen frame goes host -> viewer byte for byte', async () => {
  const host = await join('code=BIN-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewer = await join('code=BIN-0001&role=viewer');
  await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  const payload = crypto.randomBytes(300 * 1024);
  const msg = frame(1, { w: 720, h: 1600, fmt: 'jpeg', seq: 7 }, payload);

  host.ws.send(msg);
  const got = await viewer.next((i) => i.isBinary && i.data.length === msg.length);
  assert.deepEqual(got.data, msg);
  assert.equal(got.data.subarray(0, 1)[0], 1);
  assert.equal(peekBinaryTarget(got.data), null);

  host.ws.close();
  viewer.ws.close();
});

test('binary file chunk goes viewer -> host and keeps meta intact', async () => {
  const host = await join('code=BIN-0002&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewer = await join('code=BIN-0002&role=viewer');
  await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  const payload = crypto.randomBytes(64 * 1024);
  const msg = frame(2, { id: 'f1', name: 'photo.jpg', size: 65536, off: 0, len: 65536, last: true }, payload);
  viewer.ws.send(msg);

  const got = await host.next((i) => i.isBinary && i.data.length === msg.length);
  assert.deepEqual(got.data, msg);
  const metaLen = got.data.readUInt32BE(1);
  const meta = JSON.parse(got.data.subarray(5, 5 + metaLen).toString('utf8'));
  assert.equal(meta.name, 'photo.jpg');
  assert.equal(meta.last, true);

  host.ws.close();
  viewer.ws.close();
});

test('one viewer can target another viewer with to in binary meta', async () => {
  const host = await join('code=TO-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewerA = await join('code=TO-0001&role=viewer&name=A');
  await viewerA.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewerB = await join('code=TO-0001&role=viewer&name=B');
  await viewerB.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  const devices = await viewerA.json((j) => j && j.t === 'devices' && j.list.some((d) => d.id === 'viewer:B'));
  assert.equal(devices.list.length, 3);

  const payload = crypto.randomBytes(1024);
  const msg = frame(2, { id: 'x', name: 'to-b.bin', to: 'viewer:B', last: true }, payload);
  viewerA.ws.send(msg);

  const got = await viewerB.next((i) => i.isBinary && i.data.length === msg.length);
  assert.deepEqual(got.data, msg);

  await wait(300);
  const hostGotFrame = host.inbox.items.some((i) => i.isBinary && i.data.length === msg.length);
  assert.equal(hostGotFrame, false, 'host must not receive a targeted chunk');

  host.ws.close();
  viewerA.ws.close();
  viewerB.ws.close();
});

test('to "*" broadcasts to every other device in the room', async () => {
  const host = await join('code=STAR-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const a = await join('code=STAR-0001&role=viewer&name=A');
  await a.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const b = await join('code=STAR-0001&role=viewer&name=B');
  await b.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  a.ws.send(JSON.stringify({ t: 'clip', text: 'all!', to: '*' }));
  const toHost = await host.json((j) => j && j.t === 'clip');
  const toB = await b.json((j) => j && j.t === 'clip');
  assert.equal(toHost.text, 'all!');
  assert.equal(toB.text, 'all!');
  const fromSelf = a.inbox.items.some((i) => parse(i)?.t === 'clip');
  assert.equal(fromSelf, false);

  host.ws.close();
  a.ws.close();
  b.ws.close();
});

test('unknown target is reported to the sender', async () => {
  const viewer = await join('code=NONE-0001&role=viewer');
  await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  viewer.ws.send(JSON.stringify({ t: 'clip', text: 'x', to: 'viewer:ghost' }));
  const err = await viewer.json((j) => j && j.t === 'relay' && j.e === 'no-target');
  assert.equal(err.to, 'viewer:ghost');
  viewer.ws.close();
});

test('second host replaces the first with close code 4001', async () => {
  const host1 = await join('code=REPL-0001&role=host&name=old');
  await host1.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const closed = closeCode(host1.ws);
  const host2 = await join('code=REPL-0001&role=host&name=new');
  await host2.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  assert.equal(await closed, 4001);

  const devices = await host2.json((j) => j && j.t === 'devices');
  assert.deepEqual(devices.list.map((d) => d.id), ['host:new']);
  host2.ws.close();
});

test('room viewer limit is enforced (403 room full)', async () => {
  const host = await join('code=FULL-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const v1 = await join('code=FULL-0001&role=viewer&name=1');
  const v2 = await join('code=FULL-0001&role=viewer&name=2');
  const v3 = await join('code=FULL-0001&role=viewer&name=3');
  await v3.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  await assert.rejects(
    join('code=FULL-0001&role=viewer&name=4'),
    (err) => err.status === 403
  );

  host.ws.close();
  v1.ws.close();
  v2.ws.close();
  v3.ws.close();
});

test('room pin: viewer without the pin is rejected, with the pin joins', async () => {
  const host = await join('code=PIN-0001&role=host&pin=1234');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  await assert.rejects(
    join('code=PIN-0001&role=viewer&name=noPin'),
    (err) => err.status === 401
  );

  const viewer = await join('code=PIN-0001&role=viewer&name=withPin&pin=1234');
  const welcome = await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  assert.equal(welcome.role, 'viewer');

  host.ws.close();
  viewer.ws.close();
});

test('a 1MB frame keeps every byte (sha256 match)', async () => {
  const host = await join('code=BIG-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewer = await join('code=BIG-0001&role=viewer');
  await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  const payload = crypto.randomBytes(1024 * 1024);
  const msg = frame(1, { w: 1080, h: 2400, fmt: 'jpeg', seq: 99 }, payload);
  const hash = crypto.createHash('sha256').update(msg).digest('hex');

  host.ws.send(msg);
  const got = await viewer.next((i) => i.isBinary && i.data.length === msg.length, 5000);
  assert.equal(crypto.createHash('sha256').update(got.data).digest('hex'), hash);

  host.ws.close();
  viewer.ws.close();
});

test('health counts rooms and clears them when everyone leaves', async () => {
  await wait(300); // 앞 테스트의 close handshake 가 끝나기를 기다림
  const before = (await (await fetch(`${base}/health`)).json()).rooms;
  const host = await join('code=COUNT-0001&role=host');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const mid = await (await fetch(`${base}/health`)).json();
  assert.equal(mid.rooms, before + 1);
  assert.ok(mid.clients >= 1);

  host.ws.close();
  await closeCode(host.ws);
  await wait(300);
  const end = await (await fetch(`${base}/health`)).json();
  assert.equal(end.rooms, before);
});

test('viewers are told when the host leaves and can wait for a new host', async () => {
  const host = await join('code=WAIT-0001&role=host&name=Mom');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const viewer = await join('code=WAIT-0001&role=viewer&name=Me');
  await viewer.json((j) => j && j.t === 'relay' && j.e === 'welcome');

  host.ws.close();
  const off = await viewer.json((j) => j && j.t === 'relay' && j.e === 'host' && j.online === false);
  assert.equal(off.online, false);

  const host2 = await join('code=WAIT-0001&role=host&name=Mom2');
  await host2.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  const on = await viewer.json((j) => j && j.t === 'relay' && j.e === 'host' && j.online === true);
  assert.equal(on.online, true);

  viewer.ws.send(JSON.stringify({ t: 'touch', a: 'back' }));
  const got = await host2.json((j) => j && j.t === 'touch');
  assert.equal(got.a, 'back');

  host2.ws.close();
  viewer.ws.close();
});

test('browser Origin is refused by default', async () => {
  await assert.rejects(
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws?code=ORIG-0001&role=host`, {
        headers: { Origin: 'https://evil.example' },
      });
      ws.once('open', () => resolve(ws));
      ws.once('unexpected-response', (req, res) => reject(Object.assign(new Error('http'), { status: res.statusCode })));
      ws.once('error', reject);
    }),
    (err) => err.status === 403
  );
});

test('RELAY_TOKEN option gates connections', async () => {
  const secure = createRelay({ log: false, token: 'test-relay-token', maxPerIp: 50, connPerMinute: 500 });
  const addr = await secure.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${addr.port}`;
  try {
    await assert.rejects(open('code=TOKEN-0001&role=host', url), (err) => err.status === 401);
    const ok = await open('code=TOKEN-0001&role=host&token=test-relay-token', url);
    ok.ws.close();
  } finally {
    await secure.close();
  }
});

test('disconnect frees the room for a new host immediately', async () => {
  const host = await join('code=FREE-0001&role=host&name=a');
  await host.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  host.ws.close();
  await closeCode(host.ws);

  const host2 = await join('code=FREE-0001&role=host&name=b');
  const welcome = await host2.json((j) => j && j.t === 'relay' && j.e === 'welcome');
  assert.equal(welcome.id, 'host:b');
  host2.ws.close();
});

// ---------------------------------------------------------------- v1.0.1 ---
// 회선이 조용히 죽은 상대(핑에 응답하지 않는 소켓)를 60초 idle 이 아니라
// ping/pong 타임아웃으로 빨리 정리하는지 — 제보 #25349 '20장 뒤 멈춤' 대비.
test('v1.0.1 — pong 이 없는 연결은 ping 타임아웃으로 끊는다', async () => {
  const quick = createRelay({
    log: false,
    connPerMinute: 10000,
    maxPerIp: 500,
    pingMs: 500,
    pongTimeoutMs: 900,
  });
  const addr = await quick.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${addr.port}`;
  try {
    const { ws } = await open('code=DEAD-0001&role=host', url);
    // ws 는 ping 을 자동으로 pong 합니다 — 그 자동 응답을 없애 '죽은 휴대폰'을 흉내 냅니다.
    ws.pong = () => {};
    const started = Date.now();
    const code = await closeCode(ws);
    const took = Date.now() - started;
    assert.ok(took < 8000, `너무 오래 걸림: ${took}ms`);
    assert.ok(code === 1006 || code === 1005, `close code=${code}`);
  } finally {
    await quick.close();
  }
});

test('v1.0.1 — /health 에 버린 프레임 수(droppedFrames)가 보인다', async () => {
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(typeof health.droppedFrames, 'number');
  assert.ok(health.version === '1.0.1', health.version);
});
