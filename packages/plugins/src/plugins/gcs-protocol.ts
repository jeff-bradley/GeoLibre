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

  const candidateEndpoints = [
    `http://127.0.0.1:8000/api/sign?path=${encodeURIComponent(blobPath)}`,
    `/api/sign?path=${encodeURIComponent(blobPath)}`,
  ];

  for (const endpoint of candidateEndpoints) {
    try {
      const res = await fetch(endpoint, { credentials: "include", signal });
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
      // Try next candidate endpoint
    }
  }

  return `https://storage.googleapis.com/${HITACHI_BUCKET}/${blobPath}`;
}

let signerInstalled = false;

/**
 * Hooks the Hitachi `/api/sign` backend into GeoLibre's native `S3UrlSigner`
 * (`resolveReadableUrl` / `unsignedSourceUrl` / `resolveCloudUrls`) without
 * replacing user-configured S3 connections for other buckets.
 */
export function installHitachiCloudSigner(): void {
  if (signerInstalled) return;
  signerInstalled = true;

  const baseSigner = getS3UrlSigner();
  const hitachiSigner: S3UrlSigner = {
    covers(bucket: string): boolean {
      return bucket === HITACHI_BUCKET || Boolean(baseSigner?.covers(bucket));
    },
    async presign(request: S3PresignRequest, signal?: AbortSignal): Promise<S3SignedUrl | null> {
      if (request.bucket === HITACHI_BUCKET && request.key && !request.query) {
        const href = await resolveGcsSignedUrl(request.key, signal);
        return { href, expiresAt: Date.now() + SIGNED_TTL_MS };
      }
      return baseSigner ? baseSigner.presign(request, signal) : null;
    },
    connections() {
      return baseSigner ? baseSigner.connections() : [];
    },
    fetchText: baseSigner?.fetchText?.bind(baseSigner),
    invalidateCredentials(target) {
      baseSigner?.invalidateCredentials?.(target);
    },
    defaultLocation: baseSigner?.defaultLocation?.bind(baseSigner),
    setDefaultLocation: baseSigner?.setDefaultLocation?.bind(baseSigner),
  };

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
 * and AI Assistant (`run_sql`, `list_layers`, system prompt) can query Portolan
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
