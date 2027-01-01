# YT Jam — YouTube Music을 위한 Spotify Jam 대체 기능

YouTube / YouTube Music 음악을 여러 사람이 **같은 방**에 모여 **완전히 동기화된 상태로** 같이 듣는 웹앱입니다.
한 명이 호스트가 되어 재생/일시정지/탐색/곡 변경을 하면, 나머지 참여자의 재생 위치가 자동으로 맞춰집니다.

브라우저만 있으면 되므로 **iPhone / iPad에서도 동작**합니다.

## 주요 기능

- **완전 동기화 재생** — 호스트 조작이 전원에게 즉시 반영, 오차 0.3초 초과 시 강제 보정
- **홈 화면 추천** (YouTube Music 스타일)
  - 무드 칩 (Relax / Workout / Focus …) → 분위기별 검색
  - **다시 듣기** — 이 앱에서 들은 기록 (브라우저별 보관)
  - **SIMILAR TO 〈아티스트〉** — 마지막으로 들은 곡 기반 YouTube 믹스(라디오) 추천
  - **오늘의 인기곡** — YouTube 음악 차트 (지역별)
- **자동 큐 채우기** — 남은 곡이 3곡 미만이면 YouTube 믹스로 8곡 자동 추가 ("믹스" 배지 표시)
- **검색 → 큐 추가** — 참여자 누구나 곡 추가 가능
- **Google 계정 연동 (선택)** — 내 플레이리스트 불러오기, 좋아요 표시한 음악

## 구성

- **서버**: Node.js + Express + Socket.IO — 방 상태 관리 및 실시간 브로드캐스트
- **클라이언트**: 순수 HTML/JS + YouTube IFrame Player API
- **검색·추천**: YouTube Data API v3 (서버에서 프록시, API 키는 서버에만 보관)

## 동작 원리 (엄격 동기화)

1. 모든 클라이언트가 접속 시 서버와 **시계 동기화**(ping/pong 왕복시간 기반)를 수행해 시간 오프셋을 계산합니다.
2. 호스트가 1초마다 실제 재생 **위치**를 서버로 보냅니다(heartbeat).
3. 각 클라이언트는 `(서버 기준 현재 시각 - 마지막 갱신 시각)`으로 "지금 있어야 할 위치"를 계산합니다.
4. 실제 위치와의 오차가
   - **0.3초 초과** → 즉시 `seekTo`로 강제 보정
   - **0.05~0.3초** → 재생 속도를 ±6% 미세 조정해 끊김 없이 따라잡음
   - **0.05초 이하** → 동기화 완료(`SYNC OK`)

재생/정지 **상태**는 플레이어에서 샘플링하지 않고 호스트의 명시적 명령(play/pause/next/prev/select)으로만 결정됩니다.
곡 로딩 중의 "아직 재생 안 됨"을 정지로 오인해 방 전체가 0:00에 멈추던 문제를 막기 위한 설계입니다.

## 설치 및 실행

### 1. 사전 준비

- [Node.js 18 이상](https://nodejs.org) (전역 `fetch` 사용)
- YouTube Data API v3 키:
  1. [Google Cloud Console](https://console.cloud.google.com/) → 프로젝트 생성
  2. API 및 서비스 → 라이브러리 → **YouTube Data API v3** 사용 설정
  3. 사용자 인증 정보 → API 키 생성

### 2. 설치

```powershell
cd youtube-jam
npm install
Copy-Item .env.example .env
```

`.env`의 `YOUTUBE_API_KEY`에 발급받은 키를 넣으세요.

### 3. 실행

```powershell
npm start
```

브라우저에서 `http://localhost:3000` 접속.

### 4. 여러 명이 같이 듣기

- **같은 와이파이**: 호스트 PC의 로컬 IP로 접속 (`ipconfig`로 확인, 예: `http://192.168.0.5:3000`)
- **다른 네트워크**: 클라우드 배포 필요 (아래 참고)

## 배포 (Railway)

```powershell
npm install -g @railway/cli
railway login
railway init --name yt-jam
railway up --detach
railway variables --set "YOUTUBE_API_KEY=<your_key>"
railway domain
```

`PORT`는 Railway가 자동 주입하며 서버가 `process.env.PORT`를 사용합니다.

## Google 계정 연동 (선택)

내 플레이리스트와 좋아요 표시한 음악을 불러오려면 OAuth 클라이언트가 필요합니다.

1. Google Cloud Console → **OAuth 동의 화면** → 외부(External)
   - **테스트 사용자**에 같이 들을 사람들의 Google 계정을 모두 추가
2. **사용자 인증 정보 → OAuth 클라이언트 ID → 웹 애플리케이션**
   - 승인된 리디렉션 URI: `<배포 주소>/auth/google/callback`
3. 서버 환경변수에 설정:
   ```
   GOOGLE_CLIENT_ID=...
   GOOGLE_CLIENT_SECRET=...
   ```

### 가져올 수 있는 것 / 없는 것

| 항목 | 가능 여부 |
|---|---|
| 내가 만든 플레이리스트 (곡 전체 불러오기) | ✅ |
| 좋아요 표시한 음악 | ✅ |
| 위 데이터를 씨앗으로 한 믹스 추천 | ✅ |
| YouTube Music의 "Listen again" 개인화 피드 | ❌ 공개 API 없음 |
| 시청/청취 기록 | ❌ Google이 API 접근을 중단함 |

## 사용 방법

1. 닉네임 입력 → **"새 방 만들기"** → 5자리 방 코드 생성 (이 사람이 첫 호스트)
2. 다른 참여자는 **🔗 초대 링크**를 열거나 방 코드를 직접 입력해 참여
3. 홈에서 추천 카드를 누르거나, 검색해서 큐에 추가 — 누구나 추가 가능
4. 재생/일시정지/탐색/곡 선택은 **호스트만** 조작 가능
5. 호스트가 나가면 남은 참여자 중 한 명이 자동으로 새 호스트가 됩니다
6. 브라우저 자동재생 정책 때문에 플레이어는 **음소거 상태**로 시작합니다 — 🔇 버튼을 눌러 해제하세요 (음소거는 각자 독립적으로 조절되며 동기화되지 않습니다)

## 알려진 제한사항

- 방 상태와 로그인 세션이 서버 메모리에만 있으므로, 서버를 재시작하면 초기화됩니다.
- YouTube 임베드가 차단된 일부 영상은 재생되지 않을 수 있습니다.
- 단일 프로세스 기준입니다. 수평 확장하려면 Socket.IO Redis 어댑터가 필요합니다.
- OAuth 동의 화면이 "테스트" 상태면 등록한 테스트 사용자만 로그인할 수 있고, 로그인 유효기간이 7일입니다.

## 파일 구조

```
youtube-jam/
├── package.json
├── .env.example
├── server/
│   ├── index.js        # Express + Socket.IO, 방 로직, API 라우트
│   ├── rooms.js        # 방 상태 인메모리 저장소
│   ├── youtube.js      # 검색 / 믹스(관련곡) / 차트 프록시
│   └── googleAuth.js   # Google OAuth + 내 보관함 조회
└── public/
    ├── index.html
    ├── style.css
    └── app.js          # 시계 동기화, 플레이어 제어, 드리프트 보정, 홈 추천 UI
```
