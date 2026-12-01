import {
  getS3UrlSigner,
  registerS3UrlSigner,
  type S3PresignRequest,
  type S3SignedUrl,
  type S3UrlSigner,
} from "@geolibre/core";

export const HITACHI_BUCKET = "he-dev-emi-shlmp-01-gis";

const SIGNED_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * True only when the browser is running on localhost / loopback (local dev).
 * Prevents HTTPS Cloud Run deployments from ever probing `http://127.0.0.1:8000`
 * (which browsers block via Mixed Content / CSP).
 */
export function isLocalLoopbackHost(): boolean {
  if (typeof window === "undefined" || !window.location) return false;
  const host = window.location.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/**
 * Returns candidate base URLs for the Hitachi sidecar service (`/api/*`).
 * - On Cloud Run / HTTPS hosts: strictly same-origin `""` (`/api/...`).
 * - On localhost dev (e.g. Vite on `:5173`): tries `http://127.0.0.1:8000` then same-origin `""`.
 */
export function getHitachiSidecarBases(): string[] {
  if (!isLocalLoopbackHost()) {
    return [""];
  }
  const port = typeof window !== "undefined" ? window.location.port : "";
  return port === "8000" || port === "8080"
    ? ["", "http://127.0.0.1:8000"]
    : ["http://127.0.0.1:8000", ""];
}

/**
 * Fetch helper against the Hitachi sidecar (`/api/sign`, `/api/maps`, etc.) that
 * automatically routes same-origin in Cloud Run and falls back cleanly on localhost.
 */
export async function fetchHitachiSidecar(
  pathAndQuery: string,
  init?: RequestInit,
): Promise<Response> {
  const normalizedPath = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  let lastError: unknown;
  for (const base of getHitachiSidecarBases()) {
    try {
      const res = await fetch(`${base}${normalizedPath}`, {
        credentials: base === "" ? "same-origin" : "include",
        ...init,
      });
      // In Vite dev (`:5173`), an unproxied `/api/...` may return Vite's HTML SPA fallback; skip it.
      const ct = res.headers.get("content-type") || "";
      if (base === "" && isLocalLoopbackHost() && ct.includes("text/html") && normalizedPath.startsWith("/api/")) {
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to reach ${normalizedPath}`);
}

/**
 * Normalizes a catalog URI (`gcs://...` or `gs://...`) into a standard
 * `s3://he-dev-emi-shlmp-01-gis/<key>` URI so GeoLibre's built-in
 * `resolveReadableUrl`, `unsignedSourceUrl`, and `resolveCloudUrls` pipeline
 * signs it on demand and strips expiring signatures when saving `.geolibre` projects.
 */
export function toHitachiCloudUri(url: string): string {
  const blobPath = extractHitachiBlobPath(url);
  if (!blobPath) return url;
  return `s3://${HITACHI_BUCKET}/${blobPath}`;
}

function extractHitachiBlobPath(url: string): string | null {
  let blobPath = url.trim();
  if (blobPath.startsWith("gcs://")) {
    blobPath = blobPath.replace(/^gcs:\/\//, "").replace(/^\/+/, "");
  } else if (blobPath.startsWith("gs://")) {
    blobPath = blobPath.replace(/^gs:\/\//, "").replace(/^\/+/, "");
    if (blobPath.startsWith(`${HITACHI_BUCKET}/`)) {
      blobPath = blobPath.slice(`${HITACHI_BUCKET}/`.length);
    }
  } else if (blobPath.startsWith(`s3://${HITACHI_BUCKET}/`)) {
    blobPath = blobPath.slice(`s3://${HITACHI_BUCKET}/`.length);
  } else if (/^https?:\/\/(?:127\.0\.0\.1|localhost):8000\/(?:catalog|routing|parquet)\//i.test(blobPath)) {
    blobPath = blobPath.replace(/^https?:\/\/(?:127\.0\.0\.1|localhost):8000\//i, "");
  } else if (blobPath.includes("storage.googleapis.com")) {
    try {
      const parsed = new URL(blobPath);
      const segments = parsed.pathname.split("/").filter(Boolean);
      blobPath = segments.length > 1 ? segments.slice(1).join("/") : segments.join("/");
    } catch {
      return null;
    }
  } else if (blobPath.includes("://")) {
    return null;
  }

  if (!blobPath.startsWith("parquet/") && !blobPath.includes("/")) {
    blobPath = `parquet/${blobPath}.parquet`;
  }
  return blobPath;
}

/**
 * Resolves a GCS path or URL to a fresh signed URL from the backend signing service (`/api/sign`).
 */
export async function resolveGcsSignedUrl(url: string, signal?: AbortSignal): Promise<string> {
  const blobPath = extractHitachiBlobPath(url) ?? url.replace(/^\/+/, "");
  const cacheKey = `gcs_signed_url_${blobPath}`;

  try {
    const cachedStr = localStorage.getItem(cacheKey);
    if (cachedStr) {
      const cached = JSON.parse(cachedStr);
      if (cached && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
        return cached.url;
      }
    }
  } catch {
    // Ignore storage access errors
  }

  try {
    const res = await fetchHitachiSidecar(`/api/sign?path=${encodeURIComponent(blobPath)}`, {
      signal,
    });
    const contentType = res.headers.get("content-type") || "";
    if (res.ok && contentType.includes("application/json")) {
      const data = await res.json();
      const targetUrl = data?.signedUrl || data?.cdnUrl;
      if (targetUrl) {
        try {
          localStorage.setItem(
            cacheKey,
            JSON.stringify({
              url: targetUrl,
              expiresAt: Date.now() + SIGNED_TTL_MS,
            }),
          );
        } catch {
          // Ignore storage quota errors
        }
        return targetUrl;
      }
    }
  } catch {
    // Fall back to direct storage URL below if sidecar is unreachable
  }

  return `https://storage.googleapis.com/${HITACHI_BUCKET}/${blobPath}`;
}

let activeHitachiSigner: S3UrlSigner | null = null;

/**
 * Hooks the Hitachi `/api/sign` backend into GeoLibre's native `S3UrlSigner`
 * (`resolveReadableUrl` / `unsignedSourceUrl` / `resolveCloudUrls`) without
 * replacing user-configured S3 connections for other buckets.
 *
 * Re-checks `getS3UrlSigner()` so if React's app-level `s3-signer.ts` mounts
 * after module import and replaces the signer, we wrap it cleanly.
 */
export function installHitachiCloudSigner(): void {
  const baseSigner = getS3UrlSigner();
  if (activeHitachiSigner && baseSigner === activeHitachiSigner) return;

  const wrappedBase = baseSigner === activeHitachiSigner ? null : baseSigner;
  const hitachiSigner: S3UrlSigner = {
    covers(bucket: string): boolean {
      return bucket === HITACHI_BUCKET || Boolean(wrappedBase?.covers(bucket));
    },
    async presign(request: S3PresignRequest, signal?: AbortSignal): Promise<S3SignedUrl | null> {
      if (request.bucket === HITACHI_BUCKET && request.key && !request.query) {
        const href = await resolveGcsSignedUrl(request.key, signal);
        return { href, expiresAt: Date.now() + SIGNED_TTL_MS };
      }
      return wrappedBase ? wrappedBase.presign(request, signal) : null;
    },
    connections() {
      return wrappedBase ? wrappedBase.connections() : [];
    },
    fetchText: wrappedBase?.fetchText?.bind(wrappedBase),
    invalidateCredentials(target) {
      wrappedBase?.invalidateCredentials?.(target);
    },
    defaultLocation: wrappedBase?.defaultLocation?.bind(wrappedBase),
    setDefaultLocation: wrappedBase?.setDefaultLocation?.bind(wrappedBase),
  };

  activeHitachiSigner = hitachiSigner;
  registerS3UrlSigner(hitachiSigner);
}

export interface RemoteSqlCatalogColumn {
  name: string;
  type: string;
  description?: string;
}

export interface RemoteSqlCatalogEntry {
  id: string;
  title: string;
  tableName: string;
  aliasTableName?: string;
  url: string;
  category?: string;
  description?: string;
  geometryType?: string;
  featureCount?: number;
  columns?: RemoteSqlCatalogColumn[];
}

/**
 * Registers a remote Parquet URI in the shared SQL catalog so the SQL Workspace
 * and AI Assistant (`run_sql`, `describe_catalog_layer`, system prompt) can query Portolan
 * STAC / Hitachi Energy layers lazily on demand even before any layer is added to the map.
 */
export function registerHitachiSqlTable(
  name: string,
  url: string,
  meta?: Omit<RemoteSqlCatalogEntry, "url">,
): void {
  const resolvedUri = toHitachiCloudUri(url);
  const g = globalThis as unknown as {
    __geolibreRemoteSqlCatalog?: Map<string, string>;
    __geolibreRemoteSqlCatalogMeta?: Map<string, RemoteSqlCatalogEntry>;
  };
  g.__geolibreRemoteSqlCatalog ??= new Map<string, string>();
  g.__geolibreRemoteSqlCatalog.set(name, resolvedUri);

  if (meta) {
    g.__geolibreRemoteSqlCatalogMeta ??= new Map<string, RemoteSqlCatalogEntry>();
    g.__geolibreRemoteSqlCatalogMeta.set(meta.id, {
      ...meta,
      url: resolvedUri,
    });
    // Also register under the short collection id (e.g. `e_transln`) so both
    // `SELECT * FROM e_transln` and `SELECT * FROM electric_transmission_lines` work in DuckDB.
    if (meta.tableName && meta.tableName !== name) {
      g.__geolibreRemoteSqlCatalog.set(meta.tableName, resolvedUri);
    }
  }
}
