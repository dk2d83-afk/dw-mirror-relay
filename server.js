'use strict';

/**
 * dW_Mirror 무료 중계 서버 (dw-mirror-relay)
 *
 * - 폰(host, 화면을 보내는 쪽)과 폰/PC(viewer, 보고 조종하는 쪽)을
 *   방 코드 하나로 이어 주는 초경량 WebSocket 중계 서버입니다.
 * - 화면 JPEG 프레임(바이너리)과 JSON 제어 메시지를 손대지 않고 그대로 전달합니다.
 * - Koyeb / Render 무료 티어(512MB RAM)에서 24시간 가볍게 돌도록 만들었습니다.
 *
 * 제작자: 신동우(도희아빠)
 * 프로토콜: RELAY_PROTOCOL.md
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const APP = 'dW_Mirror';
const VERSION = '1.0.1';
const MAKER = '신동우(도희아빠)';

const DEFAULTS = {
  // 한 방에 동시에 붙을 수 있는 viewer 수
  maxViewers: 8,
  // 서버 전체 방 수 / 연결 수 상한 (메모리 보호)
  maxRooms: 500,
  maxClients: 1200,
  // 한 메시지 최대 크기 (화면 프레임 + 파일 조각)
  maxPayload: 8 * 1024 * 1024,
  // 한 연결이 아무 데이터도 보내지 않아도 유지하는 시간 (기본 5분)
  idleMs: 5 * 60 * 1000,
  // v1.0.1: 서버가 보내는 ping 주기 / pong 을 이만큼 못 받으면 죽은 연결로 보고 끊습니다.
  // (휴대폰이 와이파이→5G 로 넘어가거나 통신사 NAT 가 끊으면 소켓이 '열린 채로 죽습니다'.
  //  ping 이 없으면 서버도 양쪽 앱도 그 사실을 한참 모릅니다 — 제보 #25349 의 '20장 뒤 멈춤' 모습.)
  pingMs: 25 * 1000,
  pongTimeoutMs: 60 * 1000,
  // host 가 없는 대기 방을 정리하는 시간
  pendingRoomMs: 2 * 60 * 1000,
  // viewer 소켓 하나의 송신 버퍼가 이보다 크면 화면 프레임을 버림
  maxBuffered: 2 * 1024 * 1024,
  // IP 하나가 동시에 붙일 수 있는 연결 수
  maxPerIp: 20,
  // IP 하나가 1분에 시도할 수 있는 WebSocket 연결 수
  connPerMinute: 120,
  // 브라우저(Origin 헤더가 있는) 연결 허용 여부
  allowBrowserOrigin: false,
  // 선택: 배포 시 비밀 통로를 만들고 싶으면 같은 값을 넣습니다.
  token: '',
  // Koyeb/Render 는 리버스 프록시 뒤에 있으므로 X-Forwarded-For 를 씁니다.
  trustProxy: true,
  // 접속/종료 로그
  log: true,
};

const CODE_RE = /^[A-Z0-9][A-Z0-9-]{3,15}$/;
const PIN_RE = /^[A-Za-z0-9]{2,32}$/;

function readInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function configFromEnv(env = process.env) {
  const cfg = { ...DEFAULTS };
  cfg.port = readInt(env.PORT, 8080, 0, 65535);
  cfg.host = env.HOST && String(env.HOST).trim() ? String(env.HOST).trim() : '0.0.0.0';
  cfg.maxViewers = readInt(env.MAX_VIEWERS, cfg.maxViewers, 1, 32);
  cfg.maxRooms = readInt(env.MAX_ROOMS, cfg.maxRooms, 1, 10000);
  cfg.maxClients = readInt(env.MAX_CLIENTS, cfg.maxClients, 2, 100000);
  cfg.maxPayload = readInt(env.MAX_PAYLOAD, cfg.maxPayload, 64 * 1024, 64 * 1024 * 1024);
  cfg.idleMs = readInt(env.IDLE_MS, cfg.idleMs, 30000, 24 * 60 * 60 * 1000);
  cfg.pingMs = readInt(env.PING_MS, cfg.pingMs, 5000, 5 * 60 * 1000);
  cfg.pongTimeoutMs = readInt(env.PONG_TIMEOUT_MS, cfg.pongTimeoutMs, 10000, 30 * 60 * 1000);
  cfg.pendingRoomMs = readInt(env.PENDING_ROOM_MS, cfg.pendingRoomMs, 10000, 60 * 60 * 1000);
  cfg.maxBuffered = readInt(env.MAX_BUFFERED, cfg.maxBuffered, 256 * 1024, 32 * 1024 * 1024);
  cfg.maxPerIp = readInt(env.MAX_PER_IP, cfg.maxPerIp, 1, 1000);
  cfg.connPerMinute = readInt(env.CONN_PER_MINUTE, cfg.connPerMinute, 10, 100000);
  if (env.ALLOW_BROWSER_ORIGIN === '1' || env.ALLOW_BROWSER_ORIGIN === 'true') {
    cfg.allowBrowserOrigin = true;
  }
  if (typeof env.RELAY_TOKEN === 'string') cfg.token = env.RELAY_TOKEN.trim();
  if (env.TRUST_PROXY === '0' || env.TRUST_PROXY === 'false') cfg.trustProxy = false;
  if (env.LOG === '0' || env.LOG === 'false') cfg.log = false;
  return cfg;
}

/** 4~16자 코드를 대문자로 정리합니다. (예: mom-7f3k, 123456) */
function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  if (!CODE_RE.test(code) || code.includes('--')) return null;
  return code;
}

/** 로그에 코드가 그대로 남지 않도록 가립니다. */
function maskCode(code) {
  if (!code) return '';
  if (code.length <= 4) return `${code[0]}***`;
  return `${code.slice(0, 2)}***${code.slice(-2)}`;
}

/** 로그에 IP 전체가 남지 않도록 마지막 자리를 가립니다. */
function maskIp(ip) {
  const text = String(ip || '');
  if (!text) return '';
  if (text.includes(':')) {
    const parts = text.split(':');
    return `${parts.slice(0, 4).join(':')}:***`;
  }
  const parts = text.split('.');
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.***`;
  return '***';
}

function cleanLabel(value, max = 40) {
  if (typeof value !== 'string') return '';
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function sameSecret(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 바이너리 메시지 헤더 `[op 1byte][metaLen 4byte BE][meta JSON][payload]` 에서
 * `to`(대상 기기) 만 읽습니다. op=1 화면 프레임, op=2 파일 조각.
 */
function peekBinaryTarget(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return null;
  const op = buf[0];
  if (op !== 1 && op !== 2) return null;
  const metaLen = buf.readUInt32BE(1);
  if (metaLen <= 0 || metaLen > 65536 || buf.length < 5 + metaLen) return null;
  const meta = safeJsonParse(buf.subarray(5, 5 + metaLen).toString('utf8'));
  if (!meta || typeof meta.to !== 'string') return null;
  return meta.to;
}

/** 텍스트 JSON 안의 `to` 필드만 빠르게 찾습니다. */
function peekTextTarget(text) {
  if (typeof text !== 'string' || !text.includes('"to"')) return null;
  const json = safeJsonParse(text);
  if (!json || typeof json.to !== 'string') return null;
  return json.to;
}

function createRelay(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const log = cfg.log
    ? (...args) => console.log(new Date().toISOString(), ...args)
    : () => {};

  /** code -> room */
  const rooms = new Map();
  /** 모든 살아 있는 WebSocket */
  const clients = new Set();
  /** ip -> { count, reset } */
  const ipWindows = new Map();
  /** ip -> 연결 수 */
  const ipCounts = new Map();

  let startedAt = Date.now();
  let droppedFrames = 0;
  let replacedHosts = 0;
  let closed = false;

  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: cfg.maxPayload,
  });

  // ---------------------------------------------------------------- HTTP ---

  function health() {
    return {
      ok: true,
      app: APP,
      relay: 'dw-mirror-relay',
      version: VERSION,
      rooms: rooms.size,
      clients: clients.size,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      droppedFrames,
      now: new Date().toISOString(),
    };
  }

  const rootPage = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dW_Mirror 중계 서버</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, 'Malgun Gothic', sans-serif; max-width: 640px; margin: 0 auto; padding: 40px 20px; line-height: 1.65; }
  .card { border: 1px solid #8884; border-radius: 16px; padding: 20px 22px; margin: 18px 0; }
  .ok { color: #0a8f6c; font-weight: 700; }
  code { background: #8881; padding: 2px 6px; border-radius: 6px; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  .muted { opacity: .65; font-size: 14px; }
</style>
</head>
<body>
  <h1>dW_Mirror 중계 서버</h1>
  <p class="muted">dw-mirror-relay v${VERSION} · 제작자 ${MAKER}</p>
  <div class="card">
    <p class="ok">● 서버 정상 동작 중</p>
    <p>열린 방 <b id="rooms">-</b>개 · 연결 <b id="clients">-</b>개</p>
  </div>
  <div class="card">
    <p><b>사용 방법</b></p>
    <p>dW_Mirror 앱의 <b>[중계 서버]</b> 칸에 이 주소를 넣으면 끝입니다.</p>
    <p class="muted">연결 주소: <code id="ws">/ws?code=코드&amp;role=host</code></p>
  </div>
  <p class="muted">GET <code>/health</code> 로 상태를 확인할 수 있습니다.</p>
  <script>
    fetch('/health').then(r => r.json()).then(j => {
      document.getElementById('rooms').textContent = j.rooms;
      document.getElementById('clients').textContent = j.clients;
      document.getElementById('ws').textContent = location.origin.replace(/^http/, 'ws') + '/ws?code=코드&role=host';
    }).catch(() => {});
  </script>
</body>
</html>`;

  function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
      'access-control-allow-origin': '*',
    });
    res.end(text);
  }

  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let path;
    try {
      path = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      path = '/';
    }

    if (path === '/health' || path === '/healthz') {
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      sendJson(res, 200, health());
      return;
    }

    if (path === '/version.json') {
      sendJson(res, 200, { app: APP, relay: 'dw-mirror-relay', version: VERSION, maker: MAKER });
      return;
    }

    if (path === '/') {
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(rootPage),
      });
      res.end(rootPage);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;
  server.requestTimeout = 30000;

  // -------------------------------------------------------------- helpers ---

  function clientIp(req) {
    if (cfg.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      const value = Array.isArray(xff) ? xff.join(',') : xff;
      if (typeof value === 'string' && value.trim()) {
        // 프록시가 덧붙인 마지막 값이 실제 접속 IP 입니다. (앞 값은 위조될 수 있음)
        const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length) return parts[parts.length - 1];
      }
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function allowConnection(ip) {
    const now = Date.now();
    let w = ipWindows.get(ip);
    if (!w || w.reset <= now) {
      w = { count: 0, reset: now + 60000 };
      ipWindows.set(ip, w);
    }
    if (w.count >= cfg.connPerMinute) return false;
    w.count += 1;
    return true;
  }

  function ipAdd(ip) {
    const n = (ipCounts.get(ip) || 0) + 1;
    ipCounts.set(ip, n);
    return n <= cfg.maxPerIp;
  }

  function ipRemove(ip) {
    const n = (ipCounts.get(ip) || 1) - 1;
    if (n <= 0) ipCounts.delete(ip);
    else ipCounts.set(ip, n);
  }

  function rejectUpgrade(socket, status, message) {
    const body = JSON.stringify({ ok: false, error: message });
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\n` +
        'content-type: application/json; charset=utf-8\r\n' +
        `content-length: ${Buffer.byteLength(body)}\r\n` +
        'connection: close\r\n\r\n' +
        body
    );
    socket.destroy();
  }

  function deviceInfo(ws) {
    const d = ws._dw;
    return {
      id: d.deviceId,
      name: d.name,
      model: d.model,
      role: d.role,
      sharing: d.role === 'host',
      w: d.width,
      h: d.height,
    };
  }

  function soundState(ws) {
    return Boolean(ws) && ws.readyState === WebSocket.OPEN;
  }

  function sendTo(ws, payload, binary) {
    if (!soundState(ws)) return false;

    if (ws.bufferedAmount > cfg.maxBuffered) {
      // 화면 프레임(op=1)은 밀리면 그 프레임만 버립니다. (파일 조각을 버리면 깨짐)
      if (binary && payload.length && payload[0] === 1) {
        droppedFrames += 1;
        return false;
      }
      if (ws.bufferedAmount > cfg.maxBuffered * 4) {
        log('close slow client', ws._dw && ws._dw.deviceId);
        ws.close(1013, 'slow consumer');
        return false;
      }
    }

    try {
      ws.send(payload, { binary });
      return true;
    } catch {
      return false;
    }
  }

  function sendJsonTo(ws, obj) {
    return sendTo(ws, JSON.stringify(obj), false);
  }

  function roomSockets(room) {
    const list = [];
    if (room.host) list.push(room.host);
    for (const v of room.viewers) list.push(v);
    return list;
  }

  function broadcastDevices(room) {
    const list = roomSockets(room).map(deviceInfo);
    const payload = JSON.stringify({ t: 'devices', relay: true, list });
    for (const ws of roomSockets(room)) sendTo(ws, payload, false);
  }

  function createRoom(code) {
    const room = {
      code,
      host: null,
      viewers: new Set(),
      pinHash: '',
      createdAt: Date.now(),
      waitingSince: Date.now(),
    };
    rooms.set(code, room);
    return room;
  }

  function dropRoom(room, why) {
    if (rooms.get(room.code) !== room) return;
    for (const ws of roomSockets(room)) {
      try {
        ws.close(4004, why || 'room closed');
      } catch {
        /* ignore */
      }
    }
    rooms.delete(room.code);
    log('room closed', maskCode(room.code), why || '');
  }

  function uniqueDeviceId(room, role, name) {
    const safe = (name || crypto.randomBytes(3).toString('hex')).replace(/[\s]+/g, '_').slice(0, 24);
    const base = `${role}:${safe}`;
    const used = new Set(roomSockets(room).map((s) => s._dw.deviceId).filter(Boolean));
    if (!used.has(base)) return base;
    for (let i = 2; i <= 50; i += 1) {
      const candidate = `${base}-${i}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${base}-${crypto.randomBytes(2).toString('hex')}`;
  }

  function resolveTarget(room, to) {
    if (!to) return null;
    const key = String(to).trim();
    if (!key) return null;
    if (key === '*' || key === 'all') return '*';
    const lower = key.toLowerCase();
    const matches = (ws) =>
      ws._dw.deviceId === key || (ws._dw.name && ws._dw.name.toLowerCase() === lower);
    if (room.host && matches(room.host)) return room.host;
    for (const v of room.viewers) {
      if (matches(v)) return v;
    }
    return null;
  }

  function relayMessage(sender, payload, binary) {
    const room = sender._dw.room;
    if (!room) return;

    let targetRef = null;
    if (binary) targetRef = peekBinaryTarget(payload);
    else targetRef = peekTextTarget(payload);

    if (targetRef) {
      const target = resolveTarget(room, targetRef);
      if (target === '*') {
        for (const ws of roomSockets(room)) {
          if (ws !== sender) sendTo(ws, payload, binary);
        }
        return;
      }
      if (target && target !== sender) {
        sendTo(target, payload, binary);
        return;
      }
      if (!target) {
        // 지정한 대상이 없음 — 파일 조각이 조용히 사라지지 않도록 알려 줍니다.
        sendJsonTo(sender, { t: 'relay', v: 1, e: 'no-target', to: String(targetRef).slice(0, 40) });
        return;
      }
      return;
    }

    if (sender._dw.role === 'host') {
      for (const v of room.viewers) sendTo(v, payload, binary);
    } else if (room.host) {
      sendTo(room.host, payload, binary);
    }
  }

  // ------------------------------------------------------------- upgrade ---

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'bad request');
      return;
    }

    if (url.pathname !== '/ws' && url.pathname !== '/') {
      rejectUpgrade(socket, 404, 'not found');
      return;
    }

    if (!cfg.allowBrowserOrigin && req.headers.origin) {
      // 브라우저 페이지가 마음대로 붙는 것을 막습니다. (앱은 Origin 을 보내지 않음)
      rejectUpgrade(socket, 403, 'browser origin not allowed');
      return;
    }

    if (cfg.token && !sameSecret(url.searchParams.get('token'), cfg.token)) {
      rejectUpgrade(socket, 401, 'unauthorized');
      return;
    }

    if (closed) {
      rejectUpgrade(socket, 503, 'server closing');
      return;
    }

    const code = normalizeCode(url.searchParams.get('code') || url.searchParams.get('room') || '');
    if (!code) {
      rejectUpgrade(socket, 401, 'invalid code');
      return;
    }

    const rawRole = (url.searchParams.get('role') || 'host').toLowerCase();
    const role = rawRole === 'host' ? 'host' : 'viewer';
    const pin = url.searchParams.get('pin') || '';
    if (pin && !PIN_RE.test(pin)) {
      rejectUpgrade(socket, 401, 'invalid pin');
      return;
    }

    const ip = clientIp(req);
    if (!allowConnection(ip)) {
      rejectUpgrade(socket, 429, 'too many connections');
      return;
    }

    if (clients.size >= cfg.maxClients) {
      rejectUpgrade(socket, 503, 'server busy');
      return;
    }

    let room = rooms.get(code) || null;
    if (!room) {
      if (rooms.size >= cfg.maxRooms) {
        rejectUpgrade(socket, 503, 'server busy');
        return;
      }
      room = createRoom(code);
    }

    if (role === 'viewer') {
      if (room.pinHash && sha256(pin) !== room.pinHash) {
        rejectUpgrade(socket, 401, 'pin required');
        return;
      }
      if (room.viewers.size >= cfg.maxViewers) {
        rejectUpgrade(socket, 403, 'room full');
        return;
      }
      if (!room.host) room.waitingSince = Date.now();
    }

    if (!ipAdd(ip)) {
      rejectUpgrade(socket, 429, 'too many connections');
      return;
    }

    const join = {
      code,
      role,
      pin,
      ip,
      room,
      name: cleanLabel(url.searchParams.get('name') || '', 32),
      model: cleanLabel(url.searchParams.get('model') || '', 32),
      width: readInt(url.searchParams.get('w'), 0, 0, 10000),
      height: readInt(url.searchParams.get('h'), 0, 0, 10000),
    };

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, join);
    });
  });

  // ------------------------------------------------------------ connection ---

  wss.on('connection', (ws, req, join) => {
    const { code, role, pin, ip, room } = join;

    ws._dw = {
      room,
      role,
      ip,
      name: join.name,
      model: join.model,
      width: join.width,
      height: join.height,
      deviceId: '',
      pinHash: pin ? sha256(pin) : '',
      lastSeen: Date.now(),
    };
    clients.add(ws);

    if (role === 'host') {
      if (room.host && room.host !== ws) {
        replacedHosts += 1;
        try {
          room.host.close(4001, 'host replaced');
        } catch {
          /* ignore */
        }
      }
      room.host = ws;
      room.pinHash = ws._dw.pinHash; // host 가 방의 PIN 기준
      room.waitingSince = 0;
      ws._dw.deviceId = uniqueDeviceId(room, 'host', ws._dw.name);

      // PIN 이 바뀌었으면 이전 PIN 으로 붙은 viewer 는 내보냅니다.
      for (const v of [...room.viewers]) {
        if (room.pinHash && v._dw.pinHash !== room.pinHash) {
          try {
            v.close(4003, 'pin changed');
          } catch {
            /* ignore */
          }
        }
      }
    } else {
      ws._dw.deviceId = uniqueDeviceId(room, 'viewer', ws._dw.name);
      room.viewers.add(ws);
    }

    ws.on('pong', () => {
      ws._dw.lastSeen = Date.now();
    });

    ws.on('message', (data, isBinary) => {
      if (closed) return;
      ws._dw.lastSeen = Date.now();
      if (isBinary) {
        if (Buffer.isBuffer(data)) relayMessage(ws, data, true);
        return;
      }
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      relayMessage(ws, text, false);
    });

    sendJsonTo(ws, {
      t: 'relay',
      v: 1,
      e: 'welcome',
      id: ws._dw.deviceId,
      role,
      host: Boolean(room.host),
      viewers: room.viewers.size,
      maxViewers: cfg.maxViewers,
      server: `dw-mirror-relay/${VERSION}`,
    });
    broadcastDevices(room);
    if (role === 'host') {
      for (const v of room.viewers) {
        sendJsonTo(v, { t: 'relay', v: 1, e: 'host', online: true });
      }
    } else {
      sendJsonTo(room.host, { t: 'relay', v: 1, e: 'viewers', n: room.viewers.size });
    }

    log('join', role, maskCode(code), ws._dw.deviceId, maskIp(ip));

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clients.delete(ws);
      ipRemove(ip);

      const r = ws._dw.room;
      if (r) {
        if (r.host === ws) {
          r.host = null;
          r.waitingSince = Date.now();
        }
        r.viewers.delete(ws);

        if (r.host || r.viewers.size) {
          broadcastDevices(r);
          if (r.host) sendJsonTo(r.host, { t: 'relay', v: 1, e: 'viewers', n: r.viewers.size });
          else {
            for (const v of r.viewers) sendJsonTo(v, { t: 'relay', v: 1, e: 'host', online: false });
          }
        } else {
          rooms.delete(r.code);
          log('room closed', maskCode(r.code), 'empty');
        }
      }
      log('leave', role, maskCode(code), ws._dw.deviceId);
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      log('socket error', maskCode(code), err && err.message ? err.message : '');
    });
  });

  // ----------------------------------------------------------- housekeeping ---

  const sweeper = setInterval(() => {
    const now = Date.now();

    for (const ws of clients) {
      // v1.0.1 — 먼저 ping 을 보내고, pong 이 오래 없으면 죽은 연결로 보고 끊습니다.
      if (now - ws._dw.lastSeen > cfg.pongTimeoutMs) {
        log('dead peer', ws._dw.deviceId);
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          /* ignore */
        }
      }
      if (now - ws._dw.lastSeen > cfg.idleMs) {
        log('idle close', ws._dw.deviceId);
        try {
          ws.close(4008, 'idle');
        } catch {
          /* ignore */
        }
      }
    }

    for (const room of rooms.values()) {
      if (!room.host && room.waitingSince && now - room.waitingSince > cfg.pendingRoomMs) {
        dropRoom(room, 'no host');
      }
    }

    if (ipWindows.size > 20000) {
      for (const [ip, w] of ipWindows) {
        if (w.reset <= now) ipWindows.delete(ip);
      }
      // 그래도 너무 많으면 위조된 헤더로 메모리를 채우지 못하게 비웁니다.
      if (ipWindows.size > 50000) ipWindows.clear();
    }
  }, Math.min(30000, Math.max(5000, Math.round(cfg.pingMs / 2))));
  sweeper.unref();

  // ---------------------------------------------------------------- public ---

  function listen(port = cfg.port, host = cfg.host) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        startedAt = Date.now();
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(sweeper);

    for (const ws of clients) {
      try {
        ws.close(1001, 'server shutdown');
      } catch {
        /* ignore */
      }
    }
    // 닫힘을 기다리지 않는 소켓은 잠시 뒤 정리합니다.
    const force = setTimeout(() => {
      for (const ws of clients) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    }, 300);
    force.unref();

    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    server,
    wss,
    listen,
    close,
    health,
    stats: () => ({ ...health(), droppedFrames, replacedHosts }),
  };
}

if (require.main === module) {
  const relay = createRelay(configFromEnv());
  relay
    .listen()
    .then((addr) => {
      const where = addr && typeof addr === 'object' ? `${addr.address}:${addr.port}` : String(addr);
      console.log(`dW_Mirror relay v${VERSION} listening on ${where} · maker ${MAKER}`);
    })
    .catch((err) => {
      console.error('failed to start:', err);
      process.exit(1);
    });

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`received ${signal}, shutting down`);
    const hardStop = setTimeout(() => process.exit(0), 5000);
    hardStop.unref();
    relay.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  createRelay,
  configFromEnv,
  normalizeCode,
  maskCode,
  maskIp,
  peekBinaryTarget,
  peekTextTarget,
  VERSION,
  MAKER,
  DEFAULTS,
};
