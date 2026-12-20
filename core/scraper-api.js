/**
 * Retries blocked upstream requests through an exit, without wasting paid credits.
 *
 * Three rules hold here, in this order:
 *
 *   1. Direct first. The wrapped fetch is attempted as-is; an exit is only consulted
 *      after that response came back blocked, and only for hosts on the paid list.
 *      A provider that already works therefore costs nothing.
 *   2. Cache first. Every exit response is stored in Redis under the request it
 *      answers, for a day, and the cache is read before the exit is called. Sixty
 *      people opening the same episode is one credit.
 *   3. No rendering. ScraperAPI and ScrapingBee are called with rendering off;
 *      rendering costs five times as much and the provider pages are already
 *      server-rendered. SCRAPER_RENDER_HOSTS names the rare host that needs it.
 *
 * The exits are tried in order, cheapest first: ScraperAPI (credits renew monthly)
 * and only then ScrapingBee, whose tokens are a one-time allowance that never
 * resets. ScrapingBee is therefore reached only when ScraperAPI itself failed.
 *
 * Configuration:
 *   SCRAPER_PROVIDER     chain | relay | scraperapi | scrapingbee | zenrows | brightdata
 *   SCRAPER_CHAIN        engines in order, default scraperapi,scrapingbee
 *   SCRAPER_API_KEY      vendor key; not needed when a relay base is set
 *   SCRAPER_BASE_URL     relay URL, or a vendor override
 *   SCRAPER_PAID_HOSTS   hosts allowed to reach the paid exit (suffix match)
 *   SCRAPER_FREE_HOSTS   hosts retried through the free relay only (suffix match)
 *   SCRAPER_RENDER_HOSTS hosts that need render=true (suffix match)
 *   SCRAPER_CACHE_TTL    seconds, default 86400
 */

import { redisGet, redisReady, redisSet } from "./redis.js";

const BLOCKED_STATUS = new Set([401, 403, 407, 429, 503, 520, 521, 522, 523, 524, 525, 526, 527]);
const CHALLENGE = /(just a moment|attention required|cf-chl|enable javascript and cookies|checking your browser)/i;

const DEFAULT_PAID_HOSTS = [
  "animenosub.to",
  "anizone.to",
  "pahenime.com",
  "animesalt.cx",
  "kaa.al",
  "anime-dunya.com",
  "animeonsen.xyz",
  "flixcloud.cc",
  "anipm.pk",
  "animeheaven.me",
];

let installed = false;
// The exit hop is plain HTTP to our own relay, so it uses the runtime's fetch even
// when the caller is a TLS-impersonating client: impersonation belongs to the site,
// and a client that mangles the relay URL only costs a wasted call.
let plainFetch = null;

const stats = {
  started_at: new Date().toISOString(),
  direct: 0,
  blocked: 0,
  not_eligible: 0,
  cache_hits: 0,
  exit_calls: 0,
  exit_failures: 0,
  cache_writes: 0,
  scraperapi_calls: 0,
  scrapingbee_calls: 0,
  last_exit: null,
  last_cache_hit: null,
  last_failure: null,
  failures: {},
};

const provider = () => (process.env.SCRAPER_PROVIDER ?? "").trim().toLowerCase();
const apiKey = () => (process.env.SCRAPER_API_KEY ?? "").trim();
const baseUrl = () => (process.env.SCRAPER_BASE_URL ?? "").trim().replace(/\/+$/, "");
const cacheTtl = () => Number(process.env.SCRAPER_CACHE_TTL ?? 86_400);

const list = (value, fallback) => {
  const raw = (value ?? "").trim();
  const items = (raw ? raw.split(",") : fallback).map((item) => item.trim().toLowerCase()).filter(Boolean);
  return items;
};

const paidHosts = () => list(process.env.SCRAPER_PAID_HOSTS, DEFAULT_PAID_HOSTS);

/** Cheapest first. ScrapingBee's tokens never renew, so it is always last. */
const chain = () => {
  const name = provider();
  if (name === "chain") return list(process.env.SCRAPER_CHAIN, ["scraperapi", "scrapingbee"]);
  return name ? [name] : [];
};
const renderHosts = () => list(process.env.SCRAPER_RENDER_HOSTS, []);
// Metadata sources are rate limited, not blocked. A different address is enough,
// and it must never reach a paid engine.
const freeHosts = () => list(process.env.SCRAPER_FREE_HOSTS, ["anilist.co", "api.jikan.moe", "arm.haglund.dev"]);

const matches = (host, entries) => entries.some((entry) => host === entry || host.endsWith(`.${entry}`));


export function scraperApiEnabled() {
  const engines = chain();
  if (!engines.length) return false;
  if (engines.includes("relay")) return Boolean(baseUrl());
  // With a relay base the vendor keys live in the Worker and are not needed here.
  if (baseUrl()) return true;
  return Boolean(apiKey());
}

/**
 * Only these headers travel to the exit. A copied content-length or
 * transfer-encoding describes the caller's own request and makes the exit's edge
 * answer 400 before it ever sees the site.
 */
const FORWARDED_HEADERS = ["accept", "content-type", "referer", "user-agent", "x-requested-with"];

function exitHeaders(init) {
  const incoming = new Headers(init?.headers ?? {});
  const headers = new Headers({ accept: incoming.get("accept") ?? "*/*" });
  for (const name of FORWARDED_HEADERS.slice(1)) {
    const value = incoming.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

/** The call that fetches `target` on our behalf, per each exit's documented shape. */
function exitRequest(target, vendor, key, init, render) {
  const root = baseUrl();
  const encoded = encodeURIComponent(target);
  const method = (init?.method ?? "GET").toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : init?.body;

  if (vendor === "relay") {
    return { url: `${root}?url=${encoded}`, init: { method, headers: exitHeaders(init), body } };
  }

  // A relay base means the keys stay Worker secrets and never reach this process.
  if ((vendor === "scraperapi" || vendor === "scrapingbee") && root) {
    return {
      url: `${root}?url=${encoded}&engine=${vendor}${render ? "&render=1" : ""}`,
      init: { method, headers: exitHeaders(init), body },
    };
  }

  if (vendor === "scraperapi") {
    return {
      url: `${root || "https://api.scraperapi.com"}?api_key=${encodeURIComponent(key)}&url=${encoded}&render=${render ? "true" : "false"}`,
      init: { method: "GET" },
    };
  }

  if (vendor === "zenrows") {
    return {
      url: `${root || "https://api.zenrows.com/v1/"}?apikey=${encodeURIComponent(key)}&url=${encoded}&premium_proxy=true`,
      init: { method: "GET" },
    };
  }

  if (vendor === "brightdata") {
    return {
      url: root || "https://api.brightdata.com/request",
      init: {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          zone: process.env.SCRAPER_ZONE ?? "web_unlocker1",
          url: target,
          format: "raw",
        }),
      },
    };
  }

  // ScrapingBee: rendering off, and the datacenter proxy unless a host needs the
  // residential one, because its tokens are a one-time allowance.
  return {
    url:
      `${root || "https://app.scrapingbee.com/api/v1/"}?api_key=${encodeURIComponent(key)}&url=${encoded}` +
      `&render_js=${process.env.SCRAPER_RENDER_JS === "true" ? "true" : "false"}` +
      `&premium_proxy=${process.env.SCRAPER_BEE_PREMIUM === "true" ? "true" : "false"}`,
    init: { method: "GET" },
  };
}

const absolute = (input) => {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input?.url ?? "";
};

const looksBlocked = (response) => BLOCKED_STATUS.has(response.status);

const isReplayable = (body) =>
  typeof body === "string" ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body) ||
  (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) ||
  (typeof FormData !== "undefined" && body instanceof FormData) ||
  (typeof Blob !== "undefined" && body instanceof Blob);

const fingerprint = (text) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
};

/** One cache entry per distinct request: URL, method and body decide the answer. */
const cacheKey = (target, method, body) => {
  const shape = body ? fingerprint(typeof body === "string" ? body : encodeBody(body)) : "";
  return `scraper:v1:${method}:${target}${shape ? `:${shape}` : ""}`;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const noteFailure = (engine, detail) => {
  const key = `${engine}:${detail}`;
  stats.failures[key] = (stats.failures[key] ?? 0) + 1;
};

/**
 * Paid engines are rate limited by concurrency on every plan, and a burst of
 * provider fan-out is exactly what trips that limit: the refusal then arrives
 * faster than a real answer, which is how a retry ends up spending twice.
 */
const limit = () => Number(process.env.SCRAPER_CONCURRENCY ?? 2);
let active = 0;
const waiting = [];
async function acquire() {
  if (active < limit()) {
    active += 1;
    return;
  }
  await new Promise((resolve) => waiting.push(resolve));
  active += 1;
}
function release() {
  active -= 1;
  const next = waiting.shift();
  if (next) next();
}

/** Two callers asking for the same page share one paid call. */
const inflight = new Map();
const singleFlight = (key, work) => {
  if (inflight.has(key)) return inflight.get(key);
  const promise = work().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
};

const toBytes = (input) => {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input);
};

const encodeBody = (input) => {
  const bytes = toBytes(input);
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
};

const decodeBody = (text) => {
  if (typeof Buffer !== "undefined") return Buffer.from(text, "base64");
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

/**
 * Wraps `fetch` once. The original is kept so the exit call, the Upstash mirror and
 * localhost never recurse through the adapter.
 */
/**
 * Wraps any fetch-shaped function. Providers that impersonate a browser's TLS use
 * their own client instead of global fetch, so they get the same retry by passing
 * that client's fetch through here.
 */
export function wrapFetch(original) {
  const send = plainFetch ?? original;
  const eligible = paidHosts();
  const rendered = renderHosts();
  const root = baseUrl();

  return async (input, init) => {
    const target = absolute(input);
    let host = "";
    try {
      host = new URL(target).hostname.toLowerCase();
    } catch {
      return original(input, init);
    }

    if (!/^https?:/.test(target)) return original(input, init);
    const bypassLocal = process.env.SCRAPER_BYPASS_LOCAL !== "0";
    if (bypassLocal && (host === "localhost" || host === "127.0.0.1")) return original(input, init);
    if (host.endsWith(".upstash.io")) return original(input, init);

    // The exit's own host must never be relayed, or the retry asks the exit to fetch
    // itself and the site's challenge is replaced by the exit's own refusal.
    if (root) {
      try {
        if (new URL(root).hostname.toLowerCase() === host) return original(input, init);
      } catch {
        /* a malformed override is ignored here and surfaced by the exit call */
      }
    }

    // A stream body cannot be sent twice, so it is buffered before the first attempt.
    if (init?.body && !isReplayable(init.body)) {
      init = { ...init, body: await new Response(init.body).arrayBuffer() };
    }

    const response = await original(input, init);
    stats.direct += 1;
    // Rule 1 decides before anything else runs: a host that is not on the paid list
    // (or the small free list) gets the response untouched, with no body read and no
    // second await. Everything below this line costs the direct path time.
    const free = matches(host, freeHosts());
    if (!matches(host, eligible) && !free) {
      stats.not_eligible += 1;
      return response;
    }
    if (!looksBlocked(response)) return response;

    // A 200 challenge page still parses as HTML, so the body is the only tell.
    // Only an HTML body is a candidate, and only when it is small and arrives fast:
    // reading a streamed or long body here would hold the caller until its own
    // timeout, which is exactly how a direct fetch gets slower than no wrapper.
    if (response.status === 200 && /text\/html/i.test(response.headers.get("content-type") ?? "")) {
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > 400_000) return response;
      const text = await Promise.race([
        response.clone().text(),
        new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]);
      if (text === null || !CHALLENGE.test(text)) return response;
    }

    stats.blocked += 1;

    const method = (init?.method ?? "GET").toUpperCase();
    const render = matches(host, rendered);
    const cacheEntryKey = cacheKey(target, method, init?.body);

    // Rule 2: the cache is read before the exit is called.
    const cached = await redisGet(cacheEntryKey);
    if (cached) {
      try {
        const entry = JSON.parse(cached);
        stats.cache_hits += 1;
        stats.last_cache_hit = { host, at: new Date().toISOString() };
        return new Response(decodeBody(entry.body), {
          status: entry.status ?? 200,
          headers: { "content-type": entry.content_type ?? "application/octet-stream", "x-scraper-cache": "hit" },
        });
      } catch {
        /* an unreadable entry is treated as a miss */
      }
    }

    // A rate-limited metadata host gets the free relay and nothing else.
    const engines = free && !matches(host, eligible) ? ["relay"] : chain();

    const attempt = async () => {
      await acquire();
      try {
        for (const engine of engines) {
          if (engine === "relay" && !baseUrl()) continue;
          if (engine === "scraperapi" && !(baseUrl() || apiKey())) continue;
          if (engine === "scrapingbee" && !(baseUrl() || process.env.SCRAPINGBEE_KEY || apiKey())) continue;

          // One refusal from a busy engine is retried once, after the queue drains a
          // little, so a rate limit is not mistaken for a site that cannot be read.
          for (let tryIndex = 0; tryIndex < 3; tryIndex += 1) {
            let proxied;
            try {
              const call = exitRequest(target, engine, apiKey(), init, render);
              proxied = await send(call.url, call.init);
            } catch (error) {
              stats.exit_failures += 1;
              stats.last_failure = { host, engine, error: String(error).slice(0, 160), at: new Date().toISOString() };
              noteFailure(engine, "exception");
              await sleep(600);
              continue;
            }

            stats.exit_calls += 1;
            if (engine === "scraperapi") stats.scraperapi_calls += 1;
            if (engine === "scrapingbee") stats.scrapingbee_calls += 1;

            // 499 is the engine saying "too many of your requests at once".
            if (proxied.status === 429 || proxied.status === 499 || proxied.status >= 500) {
              stats.exit_failures += 1;
              stats.last_failure = { host, engine, status: proxied.status, at: new Date().toISOString() };
              noteFailure(engine, proxied.status);
              if (tryIndex < 2) {
                await sleep(2_500 * (tryIndex + 1));
                continue;
              }
              break;
            }

            if (!proxied.ok) {
              // A refusal from the site itself is not cached and not retried here.
              stats.exit_failures += 1;
              const preview = await proxied
                .clone()
                .text()
                .then((text) => text.slice(0, 200))
                .catch(() => "");
              stats.last_failure = {
                host,
                engine,
                status: proxied.status,
                preview,
                url: proxied.url,
                at: new Date().toISOString(),
              };
              noteFailure(engine, proxied.status);
              break;
            }

            const buffer = await proxied.arrayBuffer();
            const contentType = proxied.headers.get("content-type") ?? "application/octet-stream";
            return {
              engine,
              render,
              status: proxied.status,
              contentType,
              buffer,
              relayEngine: proxied.headers.get("x-relay-engine"),
            };
          }
        }
        return null;
      } finally {
        release();
      }
    };

    const result = await singleFlight(cacheEntryKey, attempt);
    if (!result) return response;

    stats.last_exit = { host, engine: result.engine, render: result.render, status: result.status, at: new Date().toISOString() };

    if (
      await redisSet(
        cacheEntryKey,
        JSON.stringify({ status: result.status, content_type: result.contentType, body: encodeBody(result.buffer) }),
        cacheTtl()
      )
    ) {
      stats.cache_writes += 1;
    }

    const headers = {
      "content-type": result.contentType,
      "x-scraper-exit": result.engine,
      "x-scraper-render": result.render ? "true" : "false",
    };
    if (result.relayEngine) headers["x-scraper-engine"] = result.relayEngine;

    return new Response(result.buffer, { status: result.status, headers });
    return response;
  };
}

export function installScraperApi() {
  if (installed) return false;
  if (!scraperApiEnabled()) return false;

  plainFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = wrapFetch(plainFetch);

  installed = true;
  console.log(
    `Egress exit enabled (${chain().join(" -> ") || "none"}) — paid hosts ${paidHosts().length}, render hosts ${renderHosts().length}, ttl ${cacheTtl()}s`
  );
  return true;
}

/** Counters that make the credit rules checkable from outside. */
export function scraperStats() {
  return {
    ...stats,
    config: {
      provider: provider() || null,
      chain: chain(),
      exit_via: baseUrl() ? "relay" : "direct",
      paid_hosts: paidHosts(),
      render_hosts: renderHosts(),
      cache_ttl: cacheTtl(),
      redis: redisReady(),
      render_default: false,
    },
  };
}

/** Test seam: lets a second configuration be installed in the same process. */
export function resetScraperApiForTests() {
  installed = false;
}
