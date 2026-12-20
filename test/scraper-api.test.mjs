/**
 * Checks the three credit rules against real servers, not stubs of our own code.
 *
 *   site   127.0.0.1  answers 200 for /ok and a Cloudflare-style 403 for /blocked
 *   site   127.0.0.4  same, but this host is not on the paid list
 *   exit   127.0.0.2  stands in for the relay, counts how often it is asked
 *   redis  127.0.0.3  answers the two Upstash REST calls the cache makes
 *
 *   node test/scraper-api.test.mjs
 */
import http from "node:http";
import { installScraperApi, resetScraperApiForTests, scraperStats } from "../core/scraper-api.js";

const CHALLENGE = "<html><head><title>Just a moment...</title></head><body>checking your browser</body></html>";

const listen = (handler, address) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, address, () => resolve({ server, port: server.address().port }));
  });

const site = (address) =>
  listen((req, res) => {
    if (req.url.startsWith("/blocked") || req.url.startsWith("/hard")) {
      res.writeHead(403, { "content-type": "text/html" });
      return res.end(CHALLENGE);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  }, address);

const counts = { exit: 0, scraperapi: 0, scrapingbee: 0, redis_get: 0, redis_set: 0 };

// The exit models both engines. ScraperAPI answers the ordinary block; the /hard
// path stands for a site it cannot solve, which is where ScrapingBee is allowed in.
const exit = await listen((req, res) => {
  counts.exit += 1;
  const query = new URL(req.url, "http://x").searchParams;
  const target = new URL(query.get("url"));
  const engine = query.get("engine") ?? "relay";
  if (engine === "scraperapi") counts.scraperapi += 1;
  if (engine === "scrapingbee") counts.scrapingbee += 1;
  if (engine === "scraperapi" && target.pathname.startsWith("/hard")) {
    res.writeHead(403, { "content-type": "application/json", "x-relay-engine": engine });
    return res.end('{"error":"challenge"}');
  }
  res.writeHead(200, { "content-type": "application/json", "x-relay-engine": engine });
  res.end(JSON.stringify({ ok: true, via: engine, path: target.pathname }));
}, "127.0.0.2");

const store = new Map();
const redis = await listen((req, res) => {
  const key = decodeURIComponent(req.url.split("/")[2] ?? "").split("?")[0];
  if (req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      counts.redis_set += 1;
      store.set(key, body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"result":"OK"}');
    });
    return;
  }
  counts.redis_get += 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ result: store.get(key) ?? null }));
}, "127.0.0.3");

const paidSite = await site("127.0.0.1");
const freeSite = await site("127.0.0.4");

process.env.SCRAPER_PROVIDER = "chain";
process.env.SCRAPER_CHAIN = "scraperapi,scrapingbee";
process.env.SCRAPER_BASE_URL = `http://127.0.0.2:${exit.port}`;
process.env.SCRAPER_PAID_HOSTS = "127.0.0.1";
process.env.SCRAPER_BYPASS_LOCAL = "0";
process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.3:${redis.port}`;
process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
delete process.env.SCRAPER_API_KEY;

const installed = installScraperApi();

const okUrl = `http://127.0.0.1:${paidSite.port}/ok`;
const blockedUrl = `http://127.0.0.1:${paidSite.port}/blocked`;
const freeBlockedUrl = `http://127.0.0.4:${freeSite.port}/blocked`;
const hardUrl = `http://127.0.0.1:${paidSite.port}/hard/blocked`;

const ok = await fetch(okUrl);
const okBody = await ok.text();
const exitAfterDirect = counts.exit;

const first = await fetch(blockedUrl);
const firstBody = await first.text();
const exitAfterFirst = counts.exit;
const renderHeader = first.headers.get("x-scraper-render");

const second = await fetch(blockedUrl);
const secondBody = await second.text();
const exitAfterSecond = counts.exit;

// Snapshot before the chain cases, so the single-block assertions stay exact.
const redisSetAfterBlocked = counts.redis_set;
const statsAfterBlocked = scraperStats();

const ineligible = await fetch(freeBlockedUrl);
const exitAfterIneligible = counts.exit;
const beeBeforeHard = counts.scrapingbee;

const hard = await fetch(hardUrl);
const beeAfterHard = counts.scrapingbee;

const hardAgain = await fetch(hardUrl);
const beeAfterRepeat = counts.scrapingbee;

const stats = scraperStats();

const checks = [
  ["adapter installs from relay base", installed === true],
  ["a working title is served directly", ok.status === 200 && okBody.includes('"ok":true')],
  ["direct success spends no credit", exitAfterDirect === 0],
  ["a blocked fetch is retried through the exit", first.status === 200 && firstBody.includes('"ok":true')],
  ["that retry costs exactly one credit", exitAfterFirst === 1],
  ["render is off on the retry", renderHeader === "false"],
  ["the retry is written to the cache", redisSetAfterBlocked === 1],
  ["the repeat read hits the cache", counts.redis_get >= 2],
  ["the repeat costs no credit", exitAfterSecond === 1],
  ["the repeat returns the cached body", secondBody === firstBody],
  ["an unlisted host never reaches the exit", exitAfterIneligible === 1 && ineligible.status === 403],
  ["stats count one exit call", statsAfterBlocked.exit_calls === 1],
  ["stats count one cache hit", statsAfterBlocked.cache_hits === 1],
  ["stats count the ineligible host", stats.not_eligible === 1],
  ["render is off by default in config", stats.config.render_default === false],
  ["ScraperAPI is not bypassed while it works", beeBeforeHard === 0],
  ["ScrapingBee is reached only after ScraperAPI fails", hard.status === 200 && beeAfterHard === 1],
  ["the ScrapingBee answer is cached", beeAfterRepeat === 1 && (await hardAgain.text()).includes("scrapingbee")],
  ["the chain is reported in config", stats.config.chain.join(",") === "scraperapi,scrapingbee"],
  ["ScrapingBee ran once for two requests", stats.scrapingbee_calls === 1],
];

let failed = 0;
for (const [name, pass] of checks) {
  if (!pass) failed += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
}

for (const server of [paidSite.server, freeSite.server, exit.server, redis.server]) server.close();
process.exit(failed ? 1 : 0);
