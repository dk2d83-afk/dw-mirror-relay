# dW_Mirror 무료 중계 서버 (dw-mirror-relay)

폰(host)과 폰·PC(viewer)를 **방 코드 하나로 이어 주는** 초경량 WebSocket 중계 서버입니다.
`dW_Mirror` 앱이 보내는 **화면 JPEG 프레임(바이너리)** 과 **JSON 제어 메시지**(터치·키·클립보드·파일)를
손대지 않고 그대로 전달합니다. PC(`dW_Mirror.exe`)가 꺼져 있어도 폰끼리 24시간 붙을 수 있습니다.

- 의존성: `ws` 하나 (그 외 없음)
- 무료 티어 512MB RAM에서 돌도록 설계 (방 수·연결 수·버퍼 상한, 유휴 정리)
- Koyeb · Render **1클릭 배포** 지원
- 제작자: **신동우(도희아빠)**

---

## 1. 배포 (3줄)

### Koyeb (추천 · 잠들지 않음)

1. https://app.koyeb.com/deploy?type=git&repository=github.com/dk2d83-afk/dw-mirror-relay&branch=main&name=dw-mirror-relay → GitHub 로그인
2. Builder **Dockerfile** · Instance **Free** · Port **8080 (HTTP)** · Region **Singapore** → **Deploy**
3. 나온 주소 `https://____.koyeb.app` 를 복사해 `dW_Mirror`의 **[중계 서버]** 칸에 넣기

### Render (카드 불필요 · 15분 유휴 시 잠듦)

1. https://render.com/deploy?repo=https://github.com/dk2d83-afk/dw-mirror-relay → GitHub 로그인
2. Blueprint `dw-mirror-relay` 확인 → **Apply** (Free · Singapore · Health check `/health`)
3. 나온 주소 `https://____.onrender.com` 를 복사해 `dW_Mirror`의 **[중계 서버]** 칸에 넣기

> Render 무료는 15분 동안 아무도 안 쓰면 잠들어서, 다음 첫 연결만 20~30초 걸립니다.
> 그 뒤로는 정상 속도입니다.

---

## 2. 앱에서 붙는 주소

```
wss://<배포 주소>/ws?code=<방 코드>&role=host&name=<기기이름>&w=1080&h=2400
wss://<배포 주소>/ws?code=<같은 코드>&role=viewer&name=<기기이름>
```

- `role=host` : 화면을 보내는 폰 (피제어)
- `role=viewer` : 보고 조종하는 폰·PC
- 같은 `code` 로 들어온 host 와 viewer 가 자동으로 이어집니다. (viewer 최대 8대)
- `https://` 주소를 넣으면 앱이 `wss://` 로 바꿔 접속하면 됩니다.

자세한 규약(서버가 보내는 `welcome`/`devices` 메시지, `to` 지정 중계, 파일 조각)은
[RELAY_PROTOCOL.md](RELAY_PROTOCOL.md) 에 있습니다.

---

## 3. 상태 확인

| 경로 | 내용 |
|---|---|
| `GET /health` | `{"ok":true,"rooms":2,"clients":3,"version":"1.0.0",...}` — Koyeb/Render 헬스체크용 |
| `GET /` | 사람이 보는 상태 페이지 |
| `GET /version.json` | `{"app":"dW_Mirror","relay":"dw-mirror-relay","version":"1.0.0"}` |
| `WS /ws` | 실제 중계 연결 |

```bash
curl https://<배포 주소>/health
```

---

## 4. 로컬 실행 · 테스트

Node.js 18 이상.

```bash
npm install
npm start                 # http://localhost:8080

npm test                  # 21개 통합 테스트 (health, 페어링, JSON·바이너리 왕복, PIN, 정원…)
node scripts/smoke.js http://127.0.0.1:8080   # 실제 서버에 붙어 확인
```

Docker:

```bash
docker build -t dw-mirror-relay .
docker run -p 8080:8080 dw-mirror-relay
```

---

## 5. 설정 (환경변수)

| 이름 | 기본값 | 설명 |
|---|---|---|
| `PORT` | `8080` | Koyeb/Render 가 자동으로 넣어 줍니다 |
| `MAX_VIEWERS` | `8` | 방 하나의 viewer 정원 |
| `MAX_ROOMS` | `500` | 서버 전체 방 수 상한 |
| `MAX_CLIENTS` | `1200` | 서버 전체 연결 상한 |
| `MAX_PAYLOAD` | `8388608` | 메시지 한 개 최대 크기(8MB) |
| `IDLE_MS` | `300000` | 5분 동안 아무 데이터 없는 연결 정리 |
| `PENDING_ROOM_MS` | `120000` | host 없이 viewer 만 있는 방 정리 시간 |
| `MAX_PER_IP` | `20` | IP 하나의 동시 연결 수 |
| `CONN_PER_MINUTE` | `120` | IP 하나의 분당 연결 시도 수 |
| `RELAY_TOKEN` | (없음) | 넣으면 `?token=...` 이 맞아야 붙는 비밀 통로가 됩니다 |
| `ALLOW_BROWSER_ORIGIN` | `0` | `1` 이면 브라우저 페이지에서도 접속 허용 |
| `LOG` | `1` | `0` 이면 접속 로그를 끕니다 |

---

## 6. 안전 · 개인정보

- 방 코드는 **4~16자 영문 대문자·숫자·하이픈**만 받고, 로그에는 `MO***3K` 처럼 가려서 남깁니다.
- 코드를 아는 기기만 그 방에 붙을 수 있습니다. 서버는 방 목록을 밖에 알려 주지 않습니다.
- 6자리 일회용 코드는 짧으므로, 중계 서버를 계속 쓸 때는 `MOM-7F3K` 같은 **8자 이상 코드**를 권합니다.
- 필요하면 host 가 `&pin=1234` 를 붙여 방 PIN 을 걸 수 있습니다. (viewer 도 같은 pin 필요)
- 기본값은 **브라우저(Origin 헤더) 접속을 거부**해, 웹 페이지가 몰래 붙는 것을 막습니다.
- 화면·파일은 서버에 **저장하지 않습니다.** 연결된 동안만 그대로 흘려보냅니다.
- 서버에는 개인정보·비밀키가 없습니다. 저장소에도 없습니다.

---

## 7. 구조

```
server.js               중계 서버 (HTTP + WebSocket)
test/relay.test.js      21개 통합 테스트 (node:test)
scripts/smoke.js        실제 서버에 붙는 점검 스크립트
Dockerfile              Koyeb/Docker 배포
render.yaml             Render Blueprint
RELAY_PROTOCOL.md       앱 연동 규약
```

라이선스 파일은 두지 않았습니다. `dW_Mirror` 앱과 함께 쓰도록 만든 개인·가족용 공개 저장소입니다.
