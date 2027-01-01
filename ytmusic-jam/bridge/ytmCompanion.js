// Thin client for the YTMDesktop Companion Server API
// (https://github.com/ytmdesktop/ytmdesktop companion server, v1).
//
// Endpoints (confirmed against the XeroxDev/ytmdesktop-ts-companion reference client):
//   GET  /metadata                 -> { apiVersions: [...] }              (no auth)
//   POST /api/v1/auth/requestcode  body {appId, appName, appVersion}      -> { code }
//   POST /api/v1/auth/request      body {appId, code}                    -> { token }
//   GET  /api/v1/state             header Authorization: <token>         -> StateOutput
//   POST /api/v1/command           header Authorization: <token>
//                                  body {command, data?}
//   socket.io namespace /api/v1/realtime, auth: { token } -> 'state-update' events
//
// TrackState enum: UNKNOWN=-1, PAUSED=0, PLAYING=1, BUFFERING=2

const { io } = require("socket.io-client");

const API_BASE = "/api/v1";

const TrackState = { UNKNOWN: -1, PAUSED: 0, PLAYING: 1, BUFFERING: 2 };

class YtmCompanion {
  constructor({ host = "127.0.0.1", port = 9863, appId, appName, appVersion, token = null } = {}) {
    this.host = host;
    this.port = port;
    this.appId = appId;
    this.appName = appName;
    this.appVersion = appVersion;
    this.token = token;
    this.socket = null;
  }

  get baseUrl() {
    return `http://${this.host}:${this.port}`;
  }

  async _request(method, path, body) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(this.token ? { Authorization: this.token } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!res.ok) {
      const message = data?.message || data?.error || `YTMDesktop request failed (${res.status})`;
      throw new Error(message);
    }
    return data;
  }

  getMetadata() {
    return this._request("GET", "/metadata");
  }

  async requestAuthCode() {
    const res = await this._request("POST", `${API_BASE}/auth/requestcode`, {
      appId: this.appId,
      appName: this.appName,
      appVersion: this.appVersion,
    });
    return res.code;
  }

  // Blocks (server-side long-wait) until the user approves the code inside
  // the YTMDesktop app, then resolves with the token.
  async requestAuthToken(code) {
    const res = await this._request("POST", `${API_BASE}/auth/request`, { appId: this.appId, code });
    this.token = res.token;
    return res.token;
  }

  getState() {
    return this._request("GET", `${API_BASE}/state`);
  }

  sendCommand(command, data) {
    return this._request("POST", `${API_BASE}/command`, data === undefined ? { command } : { command, data });
  }

  play() { return this.sendCommand("play"); }
  pause() { return this.sendCommand("pause"); }
  seekTo(seconds) { return this.sendCommand("seekTo", seconds); }
  next() { return this.sendCommand("next"); }
  previous() { return this.sendCommand("previous"); }
  changeVideo(videoId) { return this.sendCommand("changeVideo", { videoId }); }

  connectRealtime(onState) {
    if (this.socket) this.socket.disconnect();
    this.socket = io(`${this.baseUrl}${API_BASE}/realtime`, {
      transports: ["websocket"],
      auth: { token: this.token },
      reconnection: true,
    });
    this.socket.on("state-update", onState);
    return this.socket;
  }

  disconnectRealtime() {
    if (this.socket) this.socket.disconnect();
    this.socket = null;
  }
}

module.exports = { YtmCompanion, TrackState };
