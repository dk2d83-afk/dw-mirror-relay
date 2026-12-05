'use strict';

/**
 * 실제로 띄운 서버에 붙어서 확인하는 간단한 점검 스크립트.
 *
 *   node server.js &
 *   node scripts/smoke.js http://127.0.0.1:8080
 *
 * 확인 항목: /health, host↔viewer 접속, JSON 양방향, 바이너리 프레임 왕복.
 */

const crypto = require('node:crypto');
const { WebSocket } = require('ws');

const base = (process.argv[2] || process.env.RELAY_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const wsBase = base.replace(/^http/, 'ws');
const code = `SMOKE${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

function frame(op, meta, payload) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const head = Buffer.alloc(5);
  head[0] = op;
  head.writeUInt32BE(metaBuf.length, 1);
  return Buffer.concat([head, metaBuf, payload]);
}

function connect(query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    const inbox = [];
    const waiters = [];
    ws.on('message', (data, isBinary) => {
      const item = { isBinary, data: Buffer.from(data), text: isBinary ? null : data.toString('utf8') };
      const i = waiters.findIndex((w) => w.pred(item));
      if (i >= 0) {
        const [w] = waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(item);
      } else inbox.push(item);
    });
    ws.once('open', () =>
      resolve({
        ws,
        next(pred, ms = 4000) {
          const i = inbox.findIndex(pred);
          if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const w = { pred, resolve: res, timer: null };
            w.timer = setTimeout(() => rej(new Error('timeout')), ms);
            waiters.push(w);
          });
        },
      })
    );
    ws.once('error', reject);
    ws.once('unexpected-response', (req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

(async () => {
  const health = await (await fetch(`${base}/health`)).json();
  if (!health.ok) throw new Error('health not ok');
  console.log(`health        : ok (rooms=${health.rooms}, version=${health.version})`);

  const host = await connect(`code=${code}&role=host&name=smoke-host&w=1080&h=2400`);
  const viewer = await connect(`code=${code}&role=viewer&name=smoke-viewer`);
  const hostWelcome = await host.next((i) => !i.isBinary && i.text.includes('"welcome"'));
  if (!hostWelcome) throw new Error('no welcome');
  console.log('pair          : ok (host + viewer joined)');

  const touch = { t: 'touch', a: 'tap', x: 100, y: 200 };
  host.ws.send(JSON.stringify(touch));
  const gotTouch = await viewer.next((i) => !i.isBinary && i.text === JSON.stringify(touch));
  console.log('json host→view: ok');

  viewer.ws.send(JSON.stringify({ t: 'watch', target: 'host:smoke-host' }));
  await host.next((i) => !i.isBinary && i.text.includes('"watch"'));
  console.log('json view→host: ok');

  const payload = crypto.randomBytes(256 * 1024);
  const jpeg = frame(1, { w: 720, h: 1600, fmt: 'jpeg', seq: 1 }, payload);
  host.ws.send(jpeg);
  const gotFrame = await viewer.next((i) => i.isBinary && i.data.length === jpeg.length, 8000);
  const same = crypto.createHash('sha256').update(gotFrame.data).digest('hex') ===
    crypto.createHash('sha256').update(jpeg).digest('hex');
  if (!same) throw new Error('frame bytes differ');
  console.log('binary frame  : ok (256KB, sha256 match)');

  const chunk = frame(2, { id: 'f', name: 'a.bin', size: 1024, off: 0, len: 1024, last: true }, crypto.randomBytes(1024));
  viewer.ws.send(chunk);
  const gotChunk = await host.next((i) => i.isBinary && i.data.length === chunk.length);
  if (!gotChunk.data.equals(chunk)) throw new Error('chunk bytes differ');
  console.log('binary chunk  : ok (viewer→host)');

  host.ws.close();
  viewer.ws.close();
  console.log('ALL SMOKE CHECKS PASSED');
  process.exit(0);
})().catch((err) => {
  console.error('SMOKE FAILED:', err.message);
  process.exit(1);
});
