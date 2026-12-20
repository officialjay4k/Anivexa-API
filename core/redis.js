/**
 * Upstash Redis over REST, for the two things that must survive a restart: the
 * metadata a title resolves to, and the pages a paid exit fetched.
 *
 * Both are keyed by what they answer and expire on their own, so Redis is a cache
 * and never a source of truth. When the credentials are absent every call is a
 * miss and the caller behaves as if there were no cache.
 */

const endpoint = () => (process.env.UPSTASH_REDIS_REST_URL ?? "").trim().replace(/\/+$/, "");
const token = () => (process.env.UPSTASH_REDIS_REST_TOKEN ?? "").trim();

export const redisReady = () => Boolean(endpoint() && token());

export async function redisGet(key) {
  if (!redisReady()) return null;
  try {
    const response = await fetch(`${endpoint()}/get/${encodeURIComponent(key)}`, {
      headers: { authorization: `Bearer ${token()}` },
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return typeof payload?.result === "string" ? payload.result : null;
  } catch {
    return null;
  }
}

export async function redisSet(key, value, ttl) {
  if (!redisReady()) return false;
  try {
    const response = await fetch(`${endpoint()}/set/${encodeURIComponent(key)}?EX=${ttl}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token()}`, "content-type": "text/plain" },
      body: value,
    });
    return response.ok;
  } catch {
    return false;
  }
}

export const redisJson = async (key) => {
  const raw = await redisGet(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export const setRedisJson = (key, value, ttl) => redisSet(key, JSON.stringify(value), ttl);
