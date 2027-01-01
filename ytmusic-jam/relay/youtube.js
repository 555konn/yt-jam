const API_BASE = "https://www.googleapis.com/youtube/v3";

function isoDurationToSeconds(iso) {
  const match = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "");
  if (!match) return 0;
  const [, h, m, s] = match;
  return (Number(h) || 0) * 3600 + (Number(m) || 0) * 60 + (Number(s) || 0);
}

async function searchVideos(query) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new Error("YOUTUBE_API_KEY is not configured on the server.");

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

  return (detailsData.items || []).map((item) => ({
    videoId: item.id,
    title: item.snippet.title,
    channelTitle: item.snippet.channelTitle,
    thumbnail:
      item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
    durationSeconds: isoDurationToSeconds(item.contentDetails.duration),
  }));
}

module.exports = { searchVideos, isoDurationToSeconds };
