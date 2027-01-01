const crypto = require("crypto");
const { isoDurationToSeconds } = require("./youtube");

const API_BASE = "https://www.googleapis.com/youtube/v3";
const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const MUSIC_CATEGORY_ID = "10";

// Sessions live in memory alongside the rooms: a server restart signs everyone
// out, which is fine for a two-person listening app.
const sessions = new Map(); // sid -> { tokens, profile }
const pendingStates = new Map(); // state -> { sid, createdAt }
const STATE_TTL_MS = 10 * 60 * 1000;

function isConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

function newSessionId() {
  return crypto.randomBytes(24).toString("hex");
}

function getSession(sid) {
  return sid ? sessions.get(sid) : undefined;
}

function redirectUri(req) {
  const base = process.env.OAUTH_REDIRECT_BASE || `${req.protocol}://${req.get("host")}`;
  return `${base.replace(/\/$/, "")}/auth/google/callback`;
}

function buildConsentUrl(req, sid, room) {
  const state = crypto.randomBytes(16).toString("hex");
  pendingStates.set(state, { sid, room, createdAt: Date.now() });
  for (const [key, value] of pendingStates) {
    if (Date.now() - value.createdAt > STATE_TTL_MS) pendingStates.delete(key);
  }

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", process.env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri(req));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  return url.toString();
}

function consumeState(state) {
  const entry = pendingStates.get(state);
  if (!entry) return null;
  pendingStates.delete(state);
  if (Date.now() - entry.createdAt > STATE_TTL_MS) return null;
  return entry;
}

async function exchangeCode(code, req) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(req),
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000 - 60_000,
  };
}

async function refreshTokens(tokens) {
  if (!tokens.refreshToken) throw new Error("No refresh token — please reconnect.");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: tokens.refreshToken,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Token refresh failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return {
    ...tokens,
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000 - 60_000,
  };
}

async function authedFetch(session, path, params) {
  if (Date.now() >= session.tokens.expiresAt) {
    session.tokens = await refreshTokens(session.tokens);
  }
  const url = new URL(`${API_BASE}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${session.tokens.accessToken}` },
  });
  if (!res.ok) throw new Error(`YouTube API ${path} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

function mapVideoItems(items, { musicOnly = false } = {}) {
  return items
    .filter((item) => !musicOnly || item.snippet?.categoryId === MUSIC_CATEGORY_ID)
    .map((item) => ({
      videoId: item.id,
      title: item.snippet.title,
      channelTitle: item.snippet.channelTitle,
      thumbnail: item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
      durationSeconds: isoDurationToSeconds(item.contentDetails?.duration),
    }));
}

async function fetchChannelProfile(session) {
  const data = await authedFetch(session, "channels", { part: "snippet", mine: "true" });
  const channel = (data.items || [])[0];
  return {
    name: channel?.snippet?.title || "내 계정",
    thumbnail: channel?.snippet?.thumbnails?.default?.url || null,
  };
}

async function fetchLikedMusic(session) {
  const data = await authedFetch(session, "videos", {
    part: "snippet,contentDetails",
    myRating: "like",
    maxResults: "30",
  });
  const music = mapVideoItems(data.items || [], { musicOnly: true });
  // Someone may have liked music that YouTube filed under a different category;
  // rather than show an empty shelf, fall back to everything they liked.
  return music.length > 0 ? music : mapVideoItems(data.items || []);
}

async function fetchMyPlaylists(session) {
  const data = await authedFetch(session, "playlists", {
    part: "snippet,contentDetails",
    mine: "true",
    maxResults: "30",
  });
  return (data.items || []).map((item) => ({
    playlistId: item.id,
    title: item.snippet.title,
    itemCount: item.contentDetails?.itemCount || 0,
    thumbnail: item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
  }));
}

async function fetchPlaylistTracks(session, playlistId) {
  const data = await authedFetch(session, "playlistItems", {
    part: "snippet",
    playlistId,
    maxResults: "50",
  });
  const ids = (data.items || [])
    .map((item) => item.snippet?.resourceId?.videoId)
    .filter(Boolean);
  if (ids.length === 0) return [];

  const details = await authedFetch(session, "videos", {
    part: "snippet,contentDetails",
    id: ids.join(","),
  });
  const byId = new Map(mapVideoItems(details.items || []).map((v) => [v.videoId, v]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

module.exports = {
  sessions,
  isConfigured,
  newSessionId,
  getSession,
  buildConsentUrl,
  consumeState,
  exchangeCode,
  fetchChannelProfile,
  fetchLikedMusic,
  fetchMyPlaylists,
  fetchPlaylistTracks,
};
