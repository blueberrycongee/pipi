// Multi-region cloud endpoint selection, shared by the app and the headless
// tests. This module is deliberately runtime-neutral: the app passes its own
// fetch implementation implicitly through `globalThis.fetch`, and tests pass a
// scripted one. It never learns account tokens; it only probes `/healthz`.
import { classifyEndpoint } from "./remote-protocol.mjs";

/** Comma-separated cloud URLs as one clean list (`ws(s)` mapped to `http(s)`). */
export function splitCloudEndpoints(input) {
  const out = [];
  for (const entry of String(input ?? "").split(",")) {
    const normalized = normalizeCloudEndpoint(entry);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** A relay URL as the HTTP(S) base its API uses; `""` when it is not one. */
export function normalizeCloudEndpoint(input) {
  const typed = String(input ?? "").trim().replace(/\/+$/, "");
  if (!typed) return "";
  const mapped = typed.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(mapped) && !/^https?:\/\//i.test(mapped)) return "";
  const url = /^https?:\/\//i.test(mapped) ? mapped : `https://${mapped}`;
  return URL.canParse(url) ? url : "";
}

/** `primary` first, then configured alternates, de-duplicated by exact normalized URL. */
export function cloudEndpointCandidates(primary, configured = []) {
  const out = [];
  for (const entry of [primary, ...configured]) {
    const normalized = normalizeCloudEndpoint(entry);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

const cache = new Map();

/** Test hook: forgets every cached winner. */
export function resetCloudEndpointCache() {
  cache.clear();
}

function startProbe(url, timeoutMs, fetcher, outerSignal) {
  const started = Date.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const onOuter = () => abort.abort();
  const detachOuter = () => outerSignal?.removeEventListener("abort", onOuter);
  const onInnerAbort = () => {
    clearTimeout(timer);
    detachOuter();
  };
  abort.signal.addEventListener("abort", onInnerAbort, { once: true });
  if (outerSignal?.aborted) abort.abort();
  else outerSignal?.addEventListener("abort", onOuter, { once: true });
  const promise = (async () => {
    try {
      const response = await fetcher(`${url}/healthz`, { signal: abort.signal, cache: "no-store" });
      const latencyMs = Date.now() - started;
      if (!response.ok) return { url, ok: false, latencyMs, error: `status_${response.status}` };
      const info = await response.json().catch(() => ({}));
      return { url, ok: info?.ok !== false, latencyMs, info };
    } catch (error) {
      return {
        url,
        ok: false,
        latencyMs: Date.now() - started,
        error: error instanceof Error ? (error.name === "AbortError" ? (outerSignal?.aborted ? "aborted" : "timeout") : error.message) : "unreachable",
      };
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", onInnerAbort);
      detachOuter();
    }
  })();
  return { promise, abort: () => abort.abort(), signal: abort.signal };
}

/**
 * Races candidate relays by their `/healthz` answers and returns the first
 * healthy one — the same thing as the lowest observed latency without waiting
 * for slow regions. A manually configured single URL is never replaced: when
 * it fails it is still returned, marked `healthy: false`, so the caller can
 * show that server's error rather than silently roaming somewhere else.
 *
 * Winners are cached briefly (`cacheMs`, default five minutes). `exclude`
 * removes URLs for one call after a relay socket proves a cached winner bad.
 */
export async function raceCloudEndpoints(urls, options = {}) {
  const normalized = cloudEndpointCandidates(undefined, Array.isArray(urls) ? urls : [urls]);
  if (!normalized.length) return { url: "", healthy: false, latencyMs: 0, attempts: [], error: "no_endpoints" };
  const excluded = new Set((options.exclude ?? []).map(normalizeCloudEndpoint).filter(Boolean));
  const candidates = normalized.filter((url) => !excluded.has(url));
  const usable = candidates.length ? candidates : normalized;
  const cacheMs = options.cacheMs ?? 5 * 60_000;
  const key = usable.join("|");
  const now = Date.now();
  const cached = cache.get(key);
  if (!options.refresh && cached && now - cached.at < cacheMs && !excluded.has(cached.result.url)) return { ...cached.result, cached: true };

  const timeoutMs = options.timeoutMs ?? 2_500;
  const fetcher = options.fetcher ?? globalThis.fetch?.bind(globalThis);
  if (!fetcher) return { url: usable[0], healthy: false, latencyMs: 0, attempts: [], error: "fetch_unavailable" };

  const result = await new Promise((resolve) => {
    const probes = [];
    const attempts = [];
    let pending = usable.length;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve({ ...value, attempts: [...attempts] });
    };
    for (const url of usable) {
      const run = startProbe(url, timeoutMs, fetcher, options.signal);
      probes.push(run);
      run.promise.then((attempt) => {
        attempts.push(attempt);
        if (attempt.ok && !settled) {
          for (const other of probes) if (other !== run) other.abort();
          finish({ url: attempt.url, healthy: true, latencyMs: attempt.latencyMs, info: attempt.info });
          return;
        }
        if (--pending === 0) finish({ url: usable[0], healthy: false, latencyMs: 0, error: "unreachable" });
      });
    }
  });

  if (result.healthy) cache.set(key, { at: now, result });
  return result;
}

/**
 * Orders direct endpoint candidates by pipi's route preference: LAN first,
 * then Tailscale, then a custom direct TLS endpoint. The last endpoint that
 * connected wins inside its own tier, without letting a custom endpoint jump
 * ahead of LAN merely because it worked yesterday.
 */
export function prioritizeDirectEndpoints(addresses, lastGoodEndpoint) {
  const rank = { lan: 0, tailscale: 1, direct: 2 };
  const seen = new Set();
  const out = [];
  for (const raw of [lastGoodEndpoint, ...(Array.isArray(addresses) ? addresses : [])]) {
    const endpoint = String(raw ?? "").trim();
    if (!endpoint || seen.has(endpoint)) continue;
    seen.add(endpoint);
    out.push({ endpoint, kind: classifyEndpoint(endpoint), lastGood: endpoint === lastGoodEndpoint });
  }
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || Number(b.lastGood) - Number(a.lastGood));
}
