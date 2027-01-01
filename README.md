# YT Jam — YouTube Music용 Spotify Jam 대체

YouTube Music에는 Spotify의 Jam(함께 듣기) 같은 공식 기능이 없습니다.
이 저장소는 그걸 직접 구현한 두 가지 접근을 담고 있습니다.

## 1. [`youtube-jam/`](./youtube-jam) — 웹 기반 (권장)

YouTube IFrame Player를 웹페이지에 임베드해서, 방에 모인 사람들의 재생 위치를 동기화합니다.

- ✅ **모든 기기에서 동작** — PC, Mac, **iPhone / iPad**, Android (브라우저만 있으면 됨)
- ✅ YouTube Music 스타일 UI (하단 플레이어 바, 홈 추천, 무드 칩)
- ✅ 자동 믹스 큐 채우기, 검색, 초대 링크
- ✅ Google 계정 연동으로 내 플레이리스트 불러오기 (선택)
- ⚠️ 네이티브 YouTube Music 앱이 아니라 브라우저에서 재생됩니다

**이쪽이 실제로 쓰는 버전입니다.** 설치·배포·사용법은 [youtube-jam/README.md](./youtube-jam/README.md) 참고.

## 2. [`ytmusic-jam/`](./ytmusic-jam) — 데스크톱 앱 제어 (실험)

[YTMDesktop](https://ytmdesktop.app)의 Companion Server API를 이용해, 각자 PC에서 **실제로 돌아가는 YouTube Music 데스크톱 앱**을 원격 제어해 동기화합니다.

- ✅ 진짜 YouTube Music 앱에서 소리가 남 (Spotify Jam에 가장 가까운 경험)
- ❌ **Windows / Mac / Linux 데스크톱 전용** — iOS / Android에는 제어 API 자체가 없어 불가능
- 구조: `relay/` (공용 방 서버) + `bridge/` (각자 PC에서 실행, 본인 YTMDesktop과 페어링)

데스크톱끼리만 들을 게 아니라면 1번을 쓰세요.

---

## 어느 쪽을 골라야 하나

| 같이 들을 사람의 기기 | 선택 |
|---|---|
| 아이폰 / 아이패드가 한 명이라도 있음 | `youtube-jam` |
| 전원 PC/Mac이고 네이티브 앱 음질·기능을 원함 | `ytmusic-jam` |

## 공통 준비물

- [Node.js 18 이상](https://nodejs.org)
- [YouTube Data API v3 키](https://console.cloud.google.com/) (검색·추천용)

각 폴더의 `.env.example`을 `.env`로 복사한 뒤 키를 넣으세요. `.env`는 `.gitignore`에 포함되어 커밋되지 않습니다.
