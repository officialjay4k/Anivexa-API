import { redisJson, setRedisJson } from "./redis.js";

const __name = (fn, _) => fn;

const MEDIA_TTL = 86_400;
const mediaKey = (id) => `anilist:v1:${id}`;

var resolved = new Map();
var inflight = new Map();
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
var ARM = "https://arm.haglund.dev/api/v2/ids";
var ANILIST_WEB = "https://anilist.co";

const AL_STATUS_MAP = {
  RELEASING: "RELEASING",
  FINISHED: "FINISHED",
  NOT_YET_RELEASED: "NOT_YET_RELEASED",
  CANCELLED: "FINISHED",
  HIATUS: "HIATUS",
};

function cookiesFromHeaders(headers) {
  const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie")].filter(Boolean);
  return values.map((value) => String(value).split(";")[0]).join("; ");
}

async function mediaFromResponse(res) {
  if (!res?.ok) return null;
  try {
    const json = await res.json();
    return json.data?.Media ?? null;
  } catch {
    return null;
  }
}

async function fetchFromAniListWeb(body) {
  const home = await fetch(`${ANILIST_WEB}/`, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  }).catch(() => null);
  if (!home?.ok) return null;
  const html = await home.text();
  const token = html.match(/window\.al_token\s*=\s*"([^"]+)"/)?.[1];
  const cookie = cookiesFromHeaders(home.headers);
  if (!token || !cookie) return null;
  const res = await fetch(`${ANILIST_WEB}/graphql`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
      Referer: `${ANILIST_WEB}/home`,
      "x-csrf-token": token,
      schema: "default",
      Cookie: cookie,
    },
    body,
  }).catch(() => null);
  return mediaFromResponse(res);
}

async function fetchFromAniList(id) {
  const fullQuery = `query($id:Int){Media(id:$id,type:ANIME){id idMal title{english romaji native} status format episodes seasonYear startDate{year} genres synonyms nextAiringEpisode{episode airingAt timeUntilAiring}}}`;
  const body = JSON.stringify({ query: fullQuery, variables: { id } });
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "User-Agent": UA },
    body,
    signal: AbortSignal.timeout(6_000),
  }).catch(() => null);
  return await mediaFromResponse(res) ?? fetchFromAniListWeb(body);
}

const JIKAN = "https://api.jikan.moe/v4/anime";
const JIKAN_STATUS = {
  "Currently Airing": "RELEASING",
  "Finished Airing": "FINISHED",
  "Not yet aired": "NOT_YET_RELEASED",
};

/**
 * AniList refuses datacenter egress and its own web fallback sits behind the same
 * edge, so every provider's match step failed with "No data found" on Render.
 * Jikan serves the same fields from MAL over a plain GET; titles and episode counts
 * are all the matchers need, so a metadata miss costs a fallback, not the provider.
 */
async function fetchFromJikan(idMal) {
  if (!idMal) return null;
  const res = await fetch(`${JIKAN}/${idMal}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const payload = await res.json().catch(() => null);
  const data = payload?.data;
  if (!data) return null;
  const titles = Array.isArray(data.titles) ? data.titles.map((entry) => entry?.title).filter(Boolean) : [];
  const from = data.aired?.prop?.from ?? {};
  return {
    idMal: data.mal_id ?? idMal,
    title: {
      english: data.title_english ?? null,
      romaji: data.title ?? null,
      native: data.title_japanese ?? null,
    },
    status: JIKAN_STATUS[data.status] ?? "RELEASING",
    format: data.type ?? null,
    episodes: data.episodes ?? null,
    seasonYear: data.year ?? from.year ?? null,
    startDate: { year: from.year ?? null, month: from.month ?? null, day: from.day ?? null },
    genres: (Array.isArray(data.genres) ? data.genres : []).map((entry) => entry?.name).filter(Boolean),
    synonyms: titles.slice(1),
    nextAiringEpisode: null,
  };
}

async function getMedia(anilistId) {
  const id = Number(anilistId);
  if (resolved.has(id)) return resolved.get(id);
  if (inflight.has(id)) return inflight.get(id);
  const promise = (async () => {
    const cached = await redisJson(mediaKey(id));
    if (cached) {
      resolved.set(id, cached);
      return cached;
    }

    const arm = await fetch(`${ARM}?source=anilist&id=${id}`, {
      headers: { "User-Agent": UA, "Accept": "application/json" }
    }).then((r) => {
      if (!r.ok) return null;
      return r.json();
    }).catch(() => null);

    const al = (await fetchFromAniList(id)) ?? (await fetchFromJikan(arm?.myanimelist ?? null));
    if (!al) throw new Error(`No data found for AniList ID ${id}`);
    const media = {
      id,
      idMal: al.idMal ?? arm?.myanimelist ?? null,
      title: {
        english: al.title?.english ?? null,
        romaji: al.title?.romaji ?? null,
        native: al.title?.native ?? null,
      },
      status: AL_STATUS_MAP[al.status] ?? "RELEASING",
      format: al.format ?? null,
      episodes: al.episodes ?? null,
      seasonYear: al.seasonYear ?? null,
      startDate: al.startDate ?? null,
      genres: Array.isArray(al.genres) ? al.genres : [],
      nextAiringEpisode: al.nextAiringEpisode ?? null,
      synonyms: Array.isArray(al.synonyms) ? al.synonyms : [],
    };
    resolved.set(id, media);
    await setRedisJson(mediaKey(id), media, MEDIA_TTL);
    inflight.delete(id);
    return media;
  })().catch((e) => {
    inflight.delete(id);
    throw e;
  });
  inflight.set(id, promise);
  return promise;
}
__name(getMedia, "getMedia");

function forgetMedia(anilistId) {
  resolved.delete(Number(anilistId));
}

export { getMedia, forgetMedia };
