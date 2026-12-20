/**
 * Proves the scraping-API adapter retries a blocked request.
 *
 * A local "provider" answers 403 to anything that is not the API, and a local
 * "API" answers 200 only for the encoded target. If the adapter is working, a
 * single `fetch` of the provider returns the API's body; if it is not, the 403
 * comes straight back.
 *
 *   node test/scraper-api.test.mjs
 */
import http from "node:http";
import { installScraperApi, resetScraperApiForTests } from "../core/scraper-api.js";

const listen = (handler, address = "127.0.0.1") =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, address, () => resolve({ server, port: server.address().port }));
  });

const provider = await listen((req, res) => {
  if (req.headers["x-via-api"]) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, path: req.url }));
  }
  res.writeHead(403, { "content-type": "text/html" });
  res.end("<html><body>Just a moment...</body></html>");
});

const api = await listen((req, res) => {
  const target = new URL(req.url, "http://x").searchParams.get("url");
  if (!target) {
    res.writeHead(400).end("missing url");
    return;
  }
  http
    .get(target, { headers: { "x-via-api": "1" } }, (upstream) => {
      res.writeHead(upstream.statusCode ?? 502, { "content-type": "application/json" });
      upstream.pipe(res);
    })
    .on("error", (error) => res.writeHead(502).end(error.message));
}, "127.0.0.2");

const target = `http://127.0.0.1:${provider.port}/catalog/find`;

const direct = await fetch(target);
const directBody = await direct.text();

process.env.SCRAPER_PROVIDER = "scrapingbee";
process.env.SCRAPER_BYPASS_LOCAL = "0";
process.env.SCRAPER_API_KEY = "test-key";
process.env.SCRAPER_BASE_URL = `http://127.0.0.2:${api.port}/api/v1/`;
const installed = installScraperApi();

const retried = await fetch(target);
const retriedBody = await retried.text();

// Relay mode: no key, the relay URL carries the target. The same local API server
// plays the relay, so a pass proves the adapter builds and follows that call.
resetScraperApiForTests();
process.env.SCRAPER_PROVIDER = "relay";
delete process.env.SCRAPER_API_KEY;
process.env.SCRAPER_BASE_URL = `http://127.0.0.2:${api.port}/api/v1/`;
const relayInstalled = installScraperApi();
const relayed = await fetch(target);
const relayedBody = await relayed.text();

const checks = [
  ["relay mode installs without a key", relayInstalled === true],
  ["relay mode retries the block", relayed.status === 200],
  ["relay body comes from the exit", relayedBody.includes('"ok":true')],
  ["direct request is blocked", direct.status === 403],
  ["adapter installs with a key", installed === true],
  ["blocked request is retried", retried.status === 200],
  ["retried body comes from the API", retriedBody.includes('"ok":true')],
  ["direct body was the challenge", directBody.includes("Just a moment")],
];

let failed = 0;
for (const [name, pass] of checks) {
  if (!pass) failed += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
}

provider.server.close();
api.server.close();
process.exit(failed ? 1 : 0);
