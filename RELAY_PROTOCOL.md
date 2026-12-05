# dW_Mirror 중계 서버 규약 (relay protocol v1)

`dW_Mirror` 앱이 `dw-mirror-relay` 에 붙을 때의 규약입니다.
기존 PC 허브(`dW_Mirror.exe`)와 주고받는 메시지는 **그대로** 중계되므로,
앱은 "연결 대상 주소"만 PC 주소에서 중계 서버 주소로 바꾸면 됩니다.

---

## 1. 접속

```
GET /ws?code=<방 코드>&role=<host|viewer>&name=<기기이름>&w=<폭>&h=<높이>&model=<모델>[&pin=<PIN>][&token=<서버토큰>]
```

| 파라미터 | 필수 | 설명 |
|---|---|---|
| `code` | ✔ | 4~16자, 영문 대문자·숫자·하이픈 (`MOM-7F3K`, `123456`). 소문자는 대문자로 바꿔 줍니다. |
| `role` | | `host`(기본) = 화면을 보내는 폰, `viewer` = 보고 조종하는 폰·PC |
| `name` | | 기기 이름 (최대 32자). 대상 지정(`to`)에 쓰입니다. |
| `w`,`h`,`model` | | 화면 크기·모델 (viewer 목록 표시용) |
| `pin` | | 방 PIN. host 가 걸면 viewer 도 같은 값을 보내야 합니다. host 가 PIN 을 바꾸면 맞지 않는 viewer 는 4003 으로 정리됩니다. |
| `token` | | 서버에 `RELAY_TOKEN` 이 설정된 경우에만 |

- 주소는 `https://` → `wss://`, `http://` → `ws://` 로 바꿔 접속합니다.
- 코드가 형식에 맞지 않으면 **HTTP 401**, 방이 꽉 찼으면 **403**, 접속이 너무 잦으면 **429**.
- 같은 코드로 host 가 다시 붙으면 **이전 host 는 close code 4001** 로 정리되고 새 host 가 방을 이어받습니다.

---

## 2. 서버가 보내는 메시지

전부 `t:"relay"` 인 작은 JSON 입니다. 앱은 모르는 `t`/`e` 는 무시하면 됩니다.

```json
{"t":"relay","v":1,"e":"welcome","id":"host:엄마","role":"host","host":true,"viewers":0,"maxViewers":8,"server":"dw-mirror-relay/1.0.0"}
{"t":"relay","v":1,"e":"host","online":true}          // viewer 에게: host 접속/해제
{"t":"relay","v":1,"e":"viewers","n":1}                // host 에게: viewer 수
{"t":"relay","v":1,"e":"no-target","to":"viewer:ghost"} // 지정한 대상이 없을 때 보낸 쪽에게
{"t":"devices","relay":true,"list":[
  {"id":"host:엄마","name":"엄마","model":"SM-A135","role":"host","sharing":true,"w":1080,"h":2400},
  {"id":"viewer:나","name":"나","model":"","role":"viewer","sharing":false,"w":0,"h":0}
]}
```

- `devices` 는 누가 들어오고 나갈 때마다 방 안 전원에게 다시 갑니다. 기존 앱의 `devices` 와 같은 모양에
  `relay:true` 만 더해졌습니다.
- `welcome.id` 가 이 연결의 기기 ID 입니다. `to` 에 이 값을 넣어 대상을 지정합니다.

---

## 3. 중계 규칙

| 보낸 쪽 | 받는 쪽 |
|---|---|
| host → (대상 없음) | 방 안의 **모든 viewer** |
| viewer → (대상 없음) | **host** |
| 누구든 `to:"<기기ID 또는 이름>"` | 그 기기 하나 |
| 누구든 `to:"*"` / `to:"all"` | 자기 빼고 방 안 전원 |

- `to` 는 **텍스트 JSON의 `to` 필드**, 또는 **바이너리 meta 의 `to` 필드** 둘 다 인식합니다.
  (기존 앱이 파일 조각에 붙이는 `to` 그대로)
- `to` 가 있는데 그런 기기가 없으면 보낸 쪽에 `{"t":"relay","e":"no-target"}` 을 보냅니다.
- **JSON 은 손대지 않고** 그대로 전달합니다. `touch`, `text`, `clip`, `clipget`, `watch`, `ping`, `pong`,
  `cfg`, `state`, `log`, `filehit` … 전부 마찬가지입니다.
- 화면 프레임은 `watch` 없이도 host → viewer 로 계속 흐릅니다. (방 하나에 host 가 한 대이므로)

### 바이너리 형식 (기존과 동일)

```
[op 1byte][metaLen 4byte big-endian][meta JSON][payload]
op=1 : 화면 JPEG 프레임, meta {"w":720,"h":1600,"fmt":"jpeg","seq":12}
op=2 : 파일 조각,       meta {"id","name","size","off","len","last","sha256","to"}
```

중계 서버는 앞 1+4+meta 바이트만 읽어 `to` 를 확인하고, 나머지는 **바이트 그대로** 전달합니다.

---

## 4. 앱에 넣는 방법 (다음 버전)

1. 설정에 **[중계 서버 주소]** 칸을 하나 더합니다. (예: `https://xxx.koyeb.app`)
2. host(화면 보내는 폰)는 그 주소로 `role=host`, viewer(보는 폰/PC)는 `role=viewer` 로 접속합니다.
   - 지금의 PC 허브 접속 코드에서 **호스트 이름/포트만** 중계 주소로 바꾸는 형태입니다.
3. `welcome` 의 `t:"relay"` 를 보면 중계 모드임을 알 수 있습니다.
4. 기존 `watch`/`to` 로직은 그대로 두면 됩니다.
   - PC 허브에서는 viewer 가 `watch` 로 대상 폰을 골랐지만, 중계 방에는 host 가 하나뿐이라
     `watch` 없이도 프레임이 옵니다.
5. 끊기면 2초 → 4초 → 8초(최대 30초) 간격으로 다시 붙습니다.
   host 가 다시 붙으면 이전 연결은 서버가 4001 로 정리합니다.

### 접속 예 (Android/Java, OkHttp)

```java
String url = relayBase.replace("https://", "wss://").replace("http://", "ws://")
    + "/ws?code=" + URLEncoder.encode(code, "UTF-8")
    + "&role=" + (sharing ? "host" : "viewer")
    + "&name=" + URLEncoder.encode(name, "UTF-8")
    + "&w=" + width + "&h=" + height;
Request req = new Request.Builder().url(url).build();
webSocket = client.newWebSocket(req, listener);
```

---

## 5. 종료 코드

| 코드 | 뜻 |
|---|---|
| `4001` | 같은 방에 새 host 가 들어와 이전 host 연결을 정리함 |
| `4003` | 방 PIN 이 바뀌어 맞지 않음 |
| `4004` | host 없이 너무 오래 기다린 방이 정리됨 |
| `4008` | 5분 동안 아무 데이터가 없어 정리됨 |
| `1013` | 송신이 너무 밀려 서버가 연결을 끊음 (viewer 속도 문제) |
| `1001` | 서버가 재배포·종료 중 |

`4001`/`4008`/`1001` 은 정상적인 재접속 사유입니다. 앱은 자동으로 다시 붙으면 됩니다.

---

## 6. 제한

- viewer 최대 8대 (환경변수 `MAX_VIEWERS`)
- 메시지 한 개 최대 8MB
- 화면 프레임은 viewer 송신 버퍼가 2MB를 넘으면 그 프레임만 버려서 느린 viewer 때문에 방 전체가 밀리지 않게 합니다.
- 서버는 화면·파일을 저장하지 않습니다. (연결 동안만 전달)
- 방 하나에 host 는 한 대입니다. host 가 없으면 viewer 는 최대 2분 기다립니다.
