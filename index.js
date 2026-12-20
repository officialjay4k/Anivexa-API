import { getMedia }                from "./core/anilist.js";
import { mapAnimeIds }             from "./core/mapper.js";
import anihqHandler                from "./providers/anihq.js";
import reanimeHandler              from "./providers/reanime.js";
import anikotoHandler              from "./providers/anikoto.js";
import animeggHandler              from "./providers/animegg.js";
import animenosubHandler           from "./providers/animenosub.js";
import anizoneHandler              from "./providers/anizone.js";
import pahenimeHandler             from "./providers/pahenime.js";
import kaaHandler                  from "./providers/kickassanime.js";
import animedunyaHandler           from "./providers/animedunya.js";
import animeonsenHandler           from "./providers/animeonsen.js";
import anipmHandler                from "./providers/anipm.js";
import animeheavenHandler          from "./providers/animeheaven.js";
import mmaniHandler                from "./providers/mmani.js";
import animesaltHandler            from "./providers/animesalt.js";
import { getEpisodesResponse, getFilteredEpisodesResponse } from "./core/episode-cache.js";
import { resolveProviders }         from "./core/episode-strategy.js";
import { getAsync, setAsync, isFresh, mapTTL, WATCH_TTL, _CACHE_ENABLED } from "./core/smartcache.js";
import { getProxyUrl } from "./core/proxy.js";
import { scraperApiEnabled, scraperStats } from "./core/scraper-api.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
    },
  });
}

function rewriteRequest(request, newPath) {
  const u = new URL(request.url);
  u.pathname = newPath;
  return new Request(u.toString(), { method: request.method, headers: request.headers });
}

const watchInflight = new Map();
const SIGNED_STREAM_WATCH_TTL = 60_000;

async function cachedWatch(cacheKey, handlerFn, ttl = WATCH_TTL) {
  const entry = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(entry.data);

  if (watchInflight.has(cacheKey)) {
    await watchInflight.get(cacheKey).catch(() => {});
    const warm = await getAsync(cacheKey);
    if (warm && isFresh(warm)) return json(warm.data);
    return handlerFn();
  }

  const promise = (async () => {
    const response = await handlerFn();
    if (response.status === 200) {
      try {
        const data = await response.clone().json();
        await setAsync(cacheKey, data, ttl);
      } catch {}
    }
    return response;
  })();

  watchInflight.set(cacheKey, promise);
  try   { return await promise; }
  finally { watchInflight.delete(cacheKey); }
}

const EGRESS_TARGETS = {
  anihq: "https://anihq.cc",
  reanime: "https://reanime.to",
  anikoto: "https://anikototv.to",
  animegg: "https://www.animegg.org",
  animenosub: "https://animenosub.to",
  anizone: "https://anizone.to",
  pahenime: "https://pahenime.com",
  kaa: "https://kaa.al",
  animedunya: "https://anime-dunya.com",
  animeonsen: "https://www.animeonsen.xyz",
  anipm: "https://anipm.pk",
  animeheaven: "https://animeheaven.me",
  mmani: "https://mmani.bluesagenaturals.com",
  animesalt: "https://animesalt.cx",
};

const CHALLENGE = /(just a moment|attention required|cf-chl|enable javascript and cookies|checking your browser)/i;

/**
 * One status per provider host, fetched through whatever egress is configured.
 * Without this, "is the proxy working?" is answered by guessing from stream
 * failures; here the same request that a provider makes is made and reported.
 */
async function egressReport() {
  const targets = Object.entries(EGRESS_TARGETS);
  const started = Date.now();
  const results = await Promise.all(
    targets.map(async ([name, target]) => {
      const at = Date.now();
      try {
        const response = await fetch(target, {
          redirect: "follow",
          signal: AbortSignal.timeout(12_000),
          headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36" },
        });
        const text = await response.text().catch(() => "");
        return {
          provider: name,
          status: response.status,
          ok: response.status < 400,
          challenge: CHALLENGE.test(text.slice(0, 4_000)),
          bytes: text.length,
          ms: Date.now() - at,
        };
      } catch (error) {
        return { provider: name, status: 0, ok: false, challenge: false, bytes: 0, ms: Date.now() - at, error: error.message };
      }
    })
  );
  const ok = results.filter((row) => row.ok && !row.challenge).length;

  // The matchers read AniList first; when that is refused, every provider fails with
  // "No data found" and the per-provider rows below say nothing about the cause.
  const metadata = await Promise.all([
    (async () => {
      const at = Date.now();
      try {
        const response = await fetch("https://graphql.anilist.co", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ query: "query($id:Int){Media(id:$id,type:ANIME){id title{romaji}}}", variables: { id: 16498 } }),
          signal: AbortSignal.timeout(12_000),
        });
        const text = await response.text().catch(() => "");
        return { source: "anilist", status: response.status, ok: response.ok, bytes: text.length, ms: Date.now() - at };
      } catch (error) {
        return { source: "anilist", status: 0, ok: false, bytes: 0, ms: Date.now() - at, error: error.message };
      }
    })(),
    (async () => {
      const at = Date.now();
      try {
        const response = await fetch("https://api.jikan.moe/v4/anime/16498", { signal: AbortSignal.timeout(12_000) });
        const text = await response.text().catch(() => "");
        return { source: "jikan", status: response.status, ok: response.ok, bytes: text.length, ms: Date.now() - at };
      } catch (error) {
        return { source: "jikan", status: 0, ok: false, bytes: 0, ms: Date.now() - at, error: error.message };
      }
    })(),
  ]);

  return json({
    egress: {
      proxy: Boolean(getProxyUrl()),
      scraper_api: scraperApiEnabled() ? (process.env.SCRAPER_PROVIDER ?? "").trim() : false,
    },
    reachable: `${ok}/${results.length}`,
    total_ms: Date.now() - started,
    metadata,
    providers: results,
  });
}

/**
 * Compares one target fetched directly and through the configured exit, so a relay
 * that is unreachable from the host (rather than blocked by the site) is visible.
 */
async function exitProbe(target) {
  let host = "";
  try {
    host = new URL(target).hostname.toLowerCase();
  } catch {
    return json({ error: "invalid url" }, 400);
  }
  const known = Object.values(EGRESS_TARGETS).some((entry) => new URL(entry).hostname === host) ||
    host === "cdn.anime-dunya.com";
  if (!known) return json({ error: `host not in provider list: ${host}` }, 403);

  const read = async (label, run) => {
    const at = Date.now();
    try {
      const response = await run();
      const text = await response.text().catch(() => "");
      return {
        via: label,
        status: response.status,
        bytes: text.length,
        challenge: CHALLENGE.test(text.slice(0, 4_000)),
        relay_status: response.headers.get("x-relay-status"),
        relay_host: response.headers.get("x-relay-host"),
        ms: Date.now() - at,
      };
    } catch (error) {
      return { via: label, status: 0, error: error.message, ms: Date.now() - at };
    }
  };

  const direct = await read("direct", () => fetch(target, { redirect: "follow", signal: AbortSignal.timeout(15_000) }));
  const root = (process.env.SCRAPER_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const debug = new URL(target).searchParams.has("__debug");
  const exited = root
    ? await read("exit", () =>
        fetch(`${root}?url=${encodeURIComponent(target)}${debug ? "&debug=1" : ""}`, { signal: AbortSignal.timeout(25_000) })
      )
    : { via: "exit", status: 0, error: "SCRAPER_BASE_URL not set" };

  return json({ target, direct, exit: exited });
}

const diagnoseModules = new Map();

/**
 * Runs one provider's episode lookup and reports what it saw, so a "match not
 * confident" answer can be traced to the upstream response instead of the stream.
 */
async function diagnose(name, anilistId) {
  if (!EGRESS_TARGETS[name]) return json({ error: `unknown provider ${name}` }, 404);
  const at = Date.now();
  try {
    if (!diagnoseModules.has(name)) {
      diagnoseModules.set(name, await import(`./providers/${name === "kaa" ? "kickassanime" : name}.js`));
    }
    const module = await diagnoseModules.get(name);
    const result = await module.getEpisodes(anilistId, {});
    const lists = result?.episodes ?? result?.data?.episodes ?? [];
    const episodes = Array.isArray(lists)
      ? lists
      : [...(Array.isArray(lists?.sub) ? lists.sub : []), ...(Array.isArray(lists?.dub) ? lists.dub : [])];
    return json({
      ok: episodes.length > 0,
      provider: name,
      anilist: anilistId,
      episodes: episodes.length,
      sub: Array.isArray(lists?.sub) ? lists.sub.length : null,
      dub: Array.isArray(lists?.dub) ? lists.dub.length : null,
      first: episodes[0]?.number ?? episodes[0]?.episode ?? null,
      keys: Object.keys(result ?? {}),
      ms: Date.now() - at,
    });
  } catch (error) {
    return json({ ok: false, provider: name, anilist: anilistId, error: error.message, ms: Date.now() - at }, 200);
  }
}

export default {
  async fetch(request, env) {
    const url  = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin":  "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "*",
        },
      });
    }

    if (path === "/egress" || path === "/proxy/check") return egressReport();

    if (path === "/scraper-stats") return json(scraperStats());

    if (path === "/exit-probe") {
      const target = url.searchParams.get("url");
      if (!target) return json({ error: "missing url" }, 400);
      return exitProbe(target);
    }

    let m = path.match(/^\/diagnose\/([a-z0-9]+)\/(\d+)\/?$/i);
    if (m) return diagnose(m[1].toLowerCase(), m[2]);

    m = path.match(/^\/map\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      const cacheKey  = `map:${anilistId}`;
      const entry     = await getAsync(cacheKey);
      if (entry && isFresh(entry)) return json(entry.data);

      try {
        const [data, media] = await Promise.all([
          mapAnimeIds(anilistId),
          getMedia(anilistId).catch(() => null),
        ]);
        await setAsync(cacheKey, data, mapTTL(media?.status ?? "RELEASING"));
        return json(data);
      } catch (e) {
        if (entry) return json(entry.data);
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/((?:[\w-]+\/)+)(\d+)\/?$/i);
    if (m) {
      const rawNames  = m[1].replace(/\/$/, "").split("/");
      const anilistId = m[2];
      const includeMap = url.searchParams.get("map") !== "false";
      const { resolved, unknown } = resolveProviders(rawNames);

      if (resolved.size === 0) {
        return json({ error: "No valid providers specified", unknown }, 400);
      }

      try {
        const data = await getFilteredEpisodesResponse(anilistId, resolved, includeMap);
        if (unknown.length) data._unknownProviders = unknown;
        return json(data);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      try {
        return json(await getEpisodesResponse(anilistId, env));
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/watch\/anihq\/(\d+)\/(sub|dub)\/anihq-(\d+(?:\.\d+)?)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anihq:${id}:${audio}:${ep}`,
        () => anihqHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/reanime\/(\d+)\/(sub|dub)\/reanime-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:reanime:${id}:${audio}:${ep}`,
        () => reanimeHandler.fetch(rewriteRequest(request, `/watch/${id}/${audio}/${ep}`))
      );
    }

    m = path.match(/^\/stream\/reanime\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return reanimeHandler.fetch(rewriteRequest(request, `/stream/${id}/${audio}/${ep}`));
    }

    m = path.match(/^\/watch\/anikoto\/(\d+)\/(sub|dub)\/anikoto-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anikoto:${id}:${audio}:${ep}`,
        () => anikotoHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/animegg\/(\d+)\/(sub|dub)\/animegg-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animegg:${id}:${audio}:${ep}`,
        () => animeggHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/animenosub\/(\d+)\/(sub|dub)\/animenosub-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animenosub:${id}:${audio}:${ep}`,
        () => animenosubHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/anizone\/(\d+)\/(sub|dub)\/anizone-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anizone:${id}:${audio}:${ep}`,
        () => anizoneHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/pahenime\/(\d+)\/(sub|dub)\/pahenime-(\d+(?:\.\d+)?)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:pahenime:${id}:${audio}:${ep}`,
        () => pahenimeHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (path === "/stream/pahenime") return pahenimeHandler.fetch(request);

    m = path.match(/^\/watch\/animesalt\/(\d+)\/(sub|dub)\/animesalt-([a-z0-9-]+)\/?$/i);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animesalt:${id}:${audio}:${ep}`,
        () => animesaltHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (/^\/stream\/animesalt\//i.test(path)) return animesaltHandler.fetch(request);

    m = path.match(/^\/watch\/kaa\/(\d+)\/(sub|dub)\/kaa-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:kaa:${id}:${audio}:${ep}`,
        () => kaaHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/animedunya\/(\d+)\/(sub|dub)\/animedunya-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animedunya:${id}:${audio}:${ep}`,
        () => animedunyaHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/animeonsen\/(\d+)\/(sub|dub)\/animeonsen-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animeonsen:${id}:${audio}:${ep}`,
        () => animeonsenHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/anipm\/(\d+)\/(sub|dub)\/anipm-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anipm:${id}:${audio}:${ep}`,
        () => anipmHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/animeheaven\/(\d+)\/(sub|dub)\/animeheaven-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animeheaven:${id}:${audio}:${ep}`,
        () => animeheavenHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/mmani\/(\d+)\/(sub|dub)\/mmani-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:mmani:${id}:${audio}:${ep}`,
        () => mmaniHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (path.startsWith("/watch/")) return json({ error: "Not found" }, 404);

    return json({
      name: `Anivexa API ${env?.API_VERSION ?? "unknown"}`,
      cache: _CACHE_ENABLED,
      providers: [
        "anihq",
        "reanime",
        "anikoto",
        "animegg",
        "animenosub",
        "anizone",
        "pahenime",
        "animesalt",
        "kaa",
        "animedunya",
        "animeonsen",
        "anipm",
        "animeheaven",
        "mmani",
      ],
      routes: [
        "/map/:anilistId",
        "/episodes/:anilistId",
        "/episodes/:provider[/:provider...]/:anilistId?map=true|false",
        "/watch/anihq/:id/sub|dub/anihq-:ep",
        "/watch/reanime/:id/sub|dub/reanime-:ep",
        "/stream/reanime/:id/sub|dub/:ep",
        "/watch/anikoto/:id/sub|dub/anikoto-:ep",
        "/watch/animegg/:id/sub|dub/animegg-:ep",
        "/watch/animenosub/:id/sub|dub/animenosub-:ep",
        "/watch/anizone/:id/sub|dub/anizone-:ep",
        "/watch/pahenime/:id/sub|dub/pahenime-:ep",
        "/watch/animesalt/:id/sub|dub/animesalt-:ep",
        "/stream/animesalt/:episodeSlug/sub|dub",
        "/watch/kaa/:id/sub|dub/kaa-:ep",
        "/watch/animedunya/:id/sub|dub/animedunya-:ep",
        "/watch/animeonsen/:id/sub|dub/animeonsen-:ep",
        "/watch/anipm/:id/sub|dub/anipm-:ep",
        "/watch/animeheaven/:id/sub|dub/animeheaven-:ep",
        "/watch/mmani/:id/sub|dub/mmani-:ep",
      ],
    });
  },
};
