const API_BASE = "https://www.googleapis.com/youtube/v3";

function isoDurationToSeconds(iso) {
  const match = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "");
  if (!match) return 0;
  const [, h, m, s] = match;
  return (Number(h) || 0) * 3600 + (Number(m) || 0) * 60 + (Number(s) || 0);
}

function requireApiKey() {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new Error("YOUTUBE_API_KEY is not configured on the server.");
  return apiKey;
}

function mapVideoDetails(items) {
  return items.map((item) => ({
    videoId: item.id,
    title: item.snippet.title,
    channelTitle: item.snippet.channelTitle,
    thumbnail:
      item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
    durationSeconds: isoDurationToSeconds(item.contentDetails.duration),
  }));
}

async function fetchVideoDetails(ids, apiKey) {
  if (ids.length === 0) return [];
  const detailsUrl = new URL(`${API_BASE}/videos`);
  detailsUrl.searchParams.set("part", "snippet,contentDetails");
  detailsUrl.searchParams.set("id", ids.join(","));
  detailsUrl.searchParams.set("key", apiKey);

  const detailsRes = await fetch(detailsUrl);
  if (!detailsRes.ok) {
    const body = await detailsRes.text();
    throw new Error(`YouTube video lookup failed (${detailsRes.status}): ${body}`);
  }
  const detailsData = await detailsRes.json();
  // videos.list doesn't preserve the requested id order, so re-sort to match.
  const byId = new Map(mapVideoDetails(detailsData.items || []).map((v) => [v.videoId, v]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

async function searchVideos(query) {
  const apiKey = requireApiKey();

  const searchUrl = new URL(`${API_BASE}/search`);
  searchUrl.searchParams.set("part", "snippet");
  searchUrl.searchParams.set("type", "video");
  searchUrl.searchParams.set("videoCategoryId", "10"); // Music category
  searchUrl.searchParams.set("maxResults", "12");
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("key", apiKey);

  const searchRes = await fetch(searchUrl);
  if (!searchRes.ok) {
    const body = await searchRes.text();
    throw new Error(`YouTube search failed (${searchRes.status}): ${body}`);
  }
  const searchData = await searchRes.json();
  const ids = (searchData.items || [])
    .map((item) => item.id && item.id.videoId)
    .filter(Boolean);

  return fetchVideoDetails(ids, apiKey);
}

// YouTube auto-generates a "Mix" radio playlist for almost every video/song,
// addressable as the literal playlist id "RD" + videoId. It's not formally
// documented for third-party use, but playlistItems.list happily returns it
// for a public API key, and it's exactly the "related songs" a person would
// get from clicking "Start radio" in YouTube Music itself.
async function relatedViaMixPlaylist(videoId, apiKey) {
  const url = new URL(`${API_BASE}/playlistItems`);
  url.searchParams.set("part", "snippet");
  url.searchParams.set("playlistId", `RD${videoId}`);
  url.searchParams.set("maxResults", "15");
  url.searchParams.set("key", apiKey);

  const res = await fetch(url);
  if (!res.ok) return [];
  const data = await res.json();
  const ids = (data.items || [])
    .map((item) => item.snippet?.resourceId?.videoId)
    .filter((id) => id && id !== videoId);
  return fetchVideoDetails([...new Set(ids)], apiKey);
}

// Fallback when the Mix playlist is empty/unavailable: approximate "related"
// by searching for other tracks from the same artist/channel.
async function relatedViaSearch(track, apiKey) {
  const query = track.channelTitle || track.title;
  const results = await searchVideos(query);
  return results.filter((t) => t.videoId !== track.videoId);
}

async function getRelatedVideos(track) {
  const apiKey = requireApiKey();
  try {
    const mix = await relatedViaMixPlaylist(track.videoId, apiKey);
    if (mix.length > 0) return mix;
  } catch (err) {
    console.warn("Mix playlist lookup failed, falling back to search:", err.message);
  }
  return relatedViaSearch(track, apiKey);
}

async function getChartVideos(regionCode = "KR") {
  const apiKey = requireApiKey();
  const url = new URL(`${API_BASE}/videos`);
  url.searchParams.set("part", "snippet,contentDetails");
  url.searchParams.set("chart", "mostPopular");
  url.searchParams.set("videoCategoryId", "10"); // Music
  url.searchParams.set("regionCode", regionCode);
  url.searchParams.set("maxResults", "15");
  url.searchParams.set("key", apiKey);

  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`YouTube chart lookup failed (${res.status}): ${body}`);
  }
  const data = await res.json();
  return mapVideoDetails(data.items || []);
}

module.exports = {
  searchVideos,
  getRelatedVideos,
  getChartVideos,
  isoDurationToSeconds,
};
