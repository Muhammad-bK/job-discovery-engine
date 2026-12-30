const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry ? String(entry[1]) : "";
}

/**
 * Small GET helper with explicit timeouts, retry/backoff, and a hard response-size
 * bound. External content is returned as data only; callers never execute it.
 */
export async function get(url, options = {}) {
  const {
    accept = "application/json,text/html;q=0.9,*/*;q=0.8",
    timeoutMs = 25_000,
    retries = 2,
    redirect = "follow",
    headers = {},
    userAgent = "job-radar/1.0",
    fetchImpl = globalThis.fetch,
    maxBytes = 12 * 1024 * 1024,
  } = options;

  if (typeof fetchImpl !== "function") throw new Error("No fetch implementation available");

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        redirect,
        signal: controller.signal,
        headers: {
          "User-Agent": userAgent,
          Accept: accept,
          ...headers,
        },
      });

      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`Response exceeded ${maxBytes} bytes: ${url}`);
      }

      const retryable = RETRYABLE_STATUS.has(response.status);
      if (retryable && attempt < retries) {
        const retryAfter = Number(headerValue(response.headers, "retry-after"));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 10_000)
          : 600 * 2 ** attempt;
        await sleep(delay);
        continue;
      }

      const result = {
        status: response.status,
        ok: response.ok,
        url: response.url || url,
        headers: response.headers,
        text,
      };
      // Non-enumerable so redirect/result spreading does not accidentally parse
      // HTML as JSON. Callers that know the body is JSON can use `result.json`.
      Object.defineProperty(result, "json", {
        enumerable: false,
        get() {
          return JSON.parse(text);
        },
      });
      return result;
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await sleep(600 * 2 ** attempt);
        continue;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error(`GET failed: ${url}`);
}

export async function getJson(url, options = {}) {
  const response = await get(url, {
    accept: "application/json",
    ...options,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return response.json;
}

/** Follow redirects manually so a platform apply URL can reveal the employer URL. */
export async function followRedirects(url, options = {}) {
  const { maxHops = 5, beforeRequest, ...getOptions } = options;
  let current = url;
  const hops = [];
  for (let hop = 0; hop <= maxHops; hop += 1) {
    if (beforeRequest) await beforeRequest(current);
    const response = await get(current, { ...getOptions, redirect: "manual" });
    hops.push({ url: current, status: response.status, location: headerValue(response.headers, "location") });
    const location = headerValue(response.headers, "location");
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).href;
      continue;
    }
    return { ...response, url: response.url || current, hops };
  }
  return { ...(await get(current, getOptions)), url: current, hops, tooManyRedirects: true };
}

export function mapLimit(items, limit, worker) {
  const list = [...items];
  const results = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), list.length || 1) }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(list[index], index);
    }
  });
  return Promise.all(workers).then(() => results);
}
