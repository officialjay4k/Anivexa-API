/**
 * Retries blocked upstream requests through a relay or a scraping API.
 *
 * Several provider sites answer Render's datacenter IP with a Cloudflare challenge,
 * so no amount of retrying from the same address helps. Two exits are supported:
 *
 *   relay        our own Worker, whose outbound requests leave from Cloudflare's
 *                edge and are served by those sites. Free, no key.
 *   scrapingbee | zenrows | scraperapi | brightdata — residential exit and challenge
 *                solving for sites that also refuse Cloudflare.
 *
 * The adapter wraps `fetch` once at boot instead of editing fourteen providers: a
 * response that looks like a block is retried through the exit, everything else is
 * handed back untouched. `SCRAPER_HOSTS` routes named hosts through the exit on the
 * first attempt, for providers whose block arrives as a 200 challenge page.
 *
 * Configuration:
 *   SCRAPER_PROVIDER  relay | scrapingbee | zenrows | scraperapi | brightdata
 *   SCRAPER_API_KEY   the vendor's key (not used by relay)
 *   SCRAPER_BASE_URL  relay URL, or a vendor override for tests
 *   SCRAPER_HOSTS     optional comma list of hosts to always route through the exit
 */

const BLOCKED_STATUS = new Set([401, 403, 407, 429, 503, 520, 521, 522, 523, 524, 525, 526, 527]);
const CHALLENGE = /(just a moment|attention required|cf-chl|enable javascript and cookies|checking your browser)/i;

let installed = false;

const provider = () => (process.env.SCRAPER_PROVIDER ?? "").trim().toLowerCase();
const apiKey = () => (process.env.SCRAPER_API_KEY ?? "").trim();
const baseUrl = () => (process.env.SCRAPER_BASE_URL ?? "").trim().replace(/\/+$/, "");

const hosts = () =>
  new Set(
    (process.env.SCRAPER_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean)
  );

export function scraperApiEnabled() {
  if (provider() === "relay") return Boolean(baseUrl());
  return Boolean(provider() && apiKey());
}

/** The call that fetches `target` on our behalf, per each exit's documented shape. */
function exitRequest(target, vendor, key, init) {
  const root = baseUrl();
  const encoded = encodeURIComponent(target);
  const method = (init?.method ?? "GET").toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : init?.body;

  if (vendor === "relay") {
    const incoming = new Headers(init?.headers ?? {});
    const headers = new Headers({ accept: incoming.get("accept") ?? "*/*" });
    for (const name of ["content-type", "referer", "user-agent", "x-requested-with"]) {
      const value = incoming.get(name);
      if (value) headers.set(name, value);
    }
    return { url: `${root}?url=${encoded}`, init: { method, headers, body } };
  }

  if (vendor === "zenrows") {
    return {
      url: `${root || "https://api.zenrows.com/v1/"}?apikey=${encodeURIComponent(key)}&url=${encoded}&premium_proxy=true`,
      init: { method: "GET" },
    };
  }

  if (vendor === "scraperapi") {
    return {
      url: `${root || "https://api.scraperapi.com"}?api_key=${encodeURIComponent(key)}&url=${encoded}&country_code=us`,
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

  return {
    url:
      `${root || "https://app.scrapingbee.com/api/v1/"}?api_key=${encodeURIComponent(key)}&url=${encoded}` +
      `&render_js=${process.env.SCRAPER_RENDER_JS === "false" ? "false" : "true"}` +
      `&premium_proxy=${process.env.SCRAPER_PREMIUM_PROXY === "false" ? "false" : "true"}`,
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
  body instanceof URLSearchParams ||
  (typeof FormData !== "undefined" && body instanceof FormData) ||
  (typeof Blob !== "undefined" && body instanceof Blob);

/**
 * Wraps `fetch` once. The original is kept so the exit call, the Upstash mirror and
 * localhost never recurse through the adapter.
 */
export function installScraperApi() {
  if (installed) return false;
  if (!scraperApiEnabled()) return false;

  const vendor = provider();
  const key = apiKey();
  const routed = hosts();
  const original = globalThis.fetch.bind(globalThis);

  globalThis.fetch = async (input, init) => {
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
    const root = baseUrl();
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

    if (routed.has(host)) {
      const call = exitRequest(target, vendor, key, init);
      return original(call.url, call.init);
    }

    const response = await original(input, init);
    if (!looksBlocked(response)) return response;

    // A 200 challenge page still parses as HTML, so the body is the only tell.
    if (response.status === 200) {
      const text = await response.clone().text();
      if (!CHALLENGE.test(text)) return response;
    }

    try {
      const call = exitRequest(target, vendor, key, init);
      return await original(call.url, call.init);
    } catch {
      return response;
    }
  };

  installed = true;
  console.log(`Egress exit enabled (${vendor}) — credentials hidden`);
  return true;
}

/** Test seam: lets a second configuration be installed in the same process. */
export function resetScraperApiForTests() {
  installed = false;
}
