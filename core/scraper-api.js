/**
 * Retries blocked upstream requests through a scraping API.
 *
 * Eight providers answer Render's egress with 403: their edges refuse datacenter
 * IPs, so no amount of retrying from the same address helps. A scraping API gives
 * a residential exit and renders the challenge for us; the response body comes back
 * as if the provider had answered directly, which is all the providers' parsers need.
 *
 * The adapter wraps `fetch` once at boot instead of editing fourteen providers: a
 * response that looks like a block is retried through the API, everything else is
 * handed back untouched. `SCRAPER_HOSTS` routes named hosts through the API on the
 * first attempt, for providers whose block arrives as a 200 challenge page.
 *
 * Configuration:
 *   SCRAPER_PROVIDER  scrapingbee | zenrows | scraperapi | brightdata
 *   SCRAPER_API_KEY   the provider's API key
 *   SCRAPER_HOSTS     optional comma list of hosts to always route through the API
 *   SCRAPER_BASE_URL  optional override, for tests against a local stand-in
 */

const BLOCKED_STATUS = new Set([401, 403, 407, 429, 503, 520, 521, 522, 523, 524, 525, 526, 527]);
const CHALLENGE = /(just a moment|attention required|cf-chl|enable javascript and cookies|checking your browser)/i;

let installed = false;

const provider = () => (process.env.SCRAPER_PROVIDER ?? "").trim().toLowerCase();
const apiKey = () => (process.env.SCRAPER_API_KEY ?? "").trim();

const hosts = () =>
  new Set(
    (process.env.SCRAPER_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean)
  );

export function scraperApiEnabled() {
  return Boolean(provider() && apiKey());
}

/** The API call that fetches `target` on our behalf, per vendor's documented shape. */
function apiRequest(target, vendor, key) {
  const base = (process.env.SCRAPER_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const encoded = encodeURIComponent(target);

  if (vendor === "zenrows") {
    const root = base || "https://api.zenrows.com/v1/";
    return {
      url: `${root}?apikey=${encodeURIComponent(key)}&url=${encoded}&premium_proxy=true`,
      init: { method: "GET" },
    };
  }

  if (vendor === "scraperapi") {
    const root = base || "https://api.scraperapi.com";
    return {
      url: `${root}?api_key=${encodeURIComponent(key)}&url=${encoded}&country_code=us`,
      init: { method: "GET" },
    };
  }

  if (vendor === "brightdata") {
    const root = base || "https://api.brightdata.com/request";
    return {
      url: root,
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

  const root = base || "https://app.scrapingbee.com/api/v1/";
  return {
    url:
      `${root}?api_key=${encodeURIComponent(key)}&url=${encoded}` +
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

/**
 * Wraps `fetch` once. The original is kept so the API call itself, the Upstash
 * mirror and localhost never recurse through the adapter.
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

    const forced = routed.has(host);

    if (forced) {
      const call = apiRequest(target, vendor, key);
      return original(call.url, call.init);
    }

    const response = await original(input, init);
    if (!looksBlocked(response)) return response;

    // A 200 challenge page still parses as HTML, so the body is the only tell.
    let retry = true;
    if (response.status === 200) {
      const text = await response.clone().text();
      retry = CHALLENGE.test(text);
    }
    if (!retry) return response;

    try {
      const call = apiRequest(target, vendor, key);
      const proxied = await original(call.url, call.init);
      return proxied;
    } catch {
      return response;
    }
  };

  installed = true;
  console.log(`Scraping API adapter enabled (${vendor}) — key hidden`);
  return true;
}
