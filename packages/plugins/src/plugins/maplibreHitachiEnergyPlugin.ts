/**
 * MapLibre Hitachi Energy Plugin for GeoLibre
 * 
 * Provides an integrated data catalog and layer management panel for Hitachi Energy
 * geospatial assets (Electric Transmission Lines, Substations, Census Demographics,
 * Meteorological and Environmental datasets) hosted on Google Cloud Storage (GCS).
 * 
 * Key Features:
 * - Direct GeoParquet and PMTiles vector tile ingestion via GCS signed URLs.
 * - Categorized accordion folder browsing with interactive expand/collapse.
 * - Live search filtering by dataset title, description, category, and format.
 * - Automatic style synchronization (voltage class color matching, stroke widths, opacities).
 * - Interactive hover tooltips and identify click popups with pre-mapped attribute fields.
 * - Seamless integration with the DuckDB WASM SQL workspace for spatial queries.
 */

import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import {
  parseS3Url,
  projectFromStore,
  resolveReadableUrl,
  s3ObjectHttpsUrl,
  serializeProject,
  useAppStore,
} from "@geolibre/core";
import {
  registerAssistantGuidance,
  registerAssistantToolSpec,
} from "../assistant-tool-registry";
import {
  fetchHitachiSidecar,
  installHitachiCloudSigner,
  isLocalLoopbackHost,
  registerHitachiSqlTable,
  toHitachiCloudUri,
  type RemoteSqlCatalogColumn,
} from "./gcs-protocol";
import { addVectorLayerFromUrl } from "./maplibre-vector";
import { addPMTilesAsset } from "./stac-layers";

// Common UI Button styles for primary and secondary format actions in cards
const PRIMARY_BUTTON_STYLE =
  "padding:4px 10px;font-size:11px;border:1px solid hsl(var(--primary));border-radius:4px;" +
  "cursor:pointer;background:hsl(var(--primary));color:hsl(var(--primary-foreground));font-weight:500;";

const SECONDARY_BUTTON_STYLE =
  "padding:4px 10px;font-size:11px;border:1px solid hsl(var(--border));border-radius:4px;" +
  "cursor:pointer;background:hsl(var(--secondary));color:hsl(var(--secondary-foreground));font-weight:500;";

/**
 * Extracts a property name from a MapLibre `["get", prop]` or `["to-string", ["get", prop]]` expression.
 */
function extractMatchProperty(expr: unknown): string | undefined {
  if (!Array.isArray(expr)) return undefined;
  if (expr[0] === "get" && typeof expr[1] === "string") return expr[1];
  for (let i = 1; i < expr.length; i++) {
    const nested = extractMatchProperty(expr[i]);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * Converts a Portolan MapLibre Style JSON document (`styles/default.json`)
 * into GeoLibre's normalized `LayerStyle` object (including `vectorStyleMode`,
 * `vectorStyleProperty`, `vectorStyleStops`, and MapLibre expressions).
 */
export function parseMaplibreStyleJsonToGeoLibreStyle(styleDoc: any): {
  style: Record<string, any>;
  customLayerType?: "point" | "line" | "polygon";
} {
  const mlLayer = Array.isArray(styleDoc?.layers) ? styleDoc.layers[0] : undefined;
  // IMPORTANT: `sources.data.maxzoom` (e.g. 12) is the PMTiles tile pyramid ceiling where
  // overzooming begins. The style layer's visibility `maxZoom` must default to 24 (or
  // `mlLayer.maxzoom`) so MapLibre overzooms the z12 tiles up to zoom 24 instead of hiding the layer!
  const style: Record<string, any> = {
    minZoom: mlLayer?.minzoom ?? styleDoc?.sources?.data?.minzoom ?? 0,
    maxZoom: mlLayer?.maxzoom ?? 24,
  };
  if (!mlLayer) return { style };

  const paint = mlLayer.paint || {};
  let customLayerType: "point" | "line" | "polygon" | undefined;

  const parseColorValue = (
    rawColor: unknown,
    exprKey: "lineColorExpression" | "fillColorExpression" | "circleColorExpression",
  ): string | undefined => {
    if (typeof rawColor === "string") {
      style.vectorStyleMode = "single";
      style.vectorStyleProperty = "";
      style.vectorStyleStops = [];
      return rawColor;
    }
    if (Array.isArray(rawColor) && rawColor.length >= 4) {
      if (rawColor[0] === "match") {
        style[exprKey] = rawColor;
        const prop = extractMatchProperty(rawColor[1]);
        if (prop) {
          style.vectorStyleMode = "categorized";
          style.vectorStyleProperty = prop;
          const stops: Array<{ value: string; color: string }> = [];
          for (let i = 2; i < rawColor.length - 1; i += 2) {
            stops.push({
              value: String(rawColor[i]),
              color: String(rawColor[i + 1]),
            });
          }
          style.vectorStyleStops = stops;
        }
        const fallback = rawColor[rawColor.length - 1];
        return typeof fallback === "string" ? fallback : "#3b82f6";
      }
      if (rawColor[0] === "step") {
        style[exprKey] = rawColor;
        const prop = extractMatchProperty(rawColor[1]);
        const baseColor = typeof rawColor[2] === "string" ? rawColor[2] : "#7c3aed";
        if (prop) {
          style.vectorStyleMode = "graduated";
          style.vectorStyleProperty = prop;
          const stops: Array<{ value: number; color: string }> = [{ value: 0, color: baseColor }];
          for (let i = 3; i < rawColor.length - 1; i += 2) {
            const numVal = Number(rawColor[i]);
            if (Number.isFinite(numVal)) {
              stops.push({ value: numVal, color: String(rawColor[i + 1]) });
            }
          }
          style.vectorStyleStops = stops;
        }
        return baseColor;
      }
    }
    return undefined;
  };

  if (mlLayer.type === "line") {
    customLayerType = "line";
    const baseColor = parseColorValue(paint["line-color"], "lineColorExpression") ?? "#3b82f6";
    const rawWidth = paint["line-width"];
    const width = typeof rawWidth === "number" ? rawWidth : 2;
    if (Array.isArray(rawWidth)) {
      style.lineWidthExpression = rawWidth;
      style.__hitachiBaseLineWidth = width;
    }
    style.strokeColor = baseColor;
    style.lineColor = baseColor;
    style.strokeWidth = width;
    style.lineWidth = width;
    if (typeof paint["line-opacity"] === "number") {
      style.strokeOpacity = paint["line-opacity"];
      style.lineOpacity = paint["line-opacity"];
    }
  } else if (mlLayer.type === "circle") {
    customLayerType = "point";
    const baseColor = parseColorValue(paint["circle-color"], "circleColorExpression") ?? "#7c3aed";
    const strokeColor = typeof paint["circle-stroke-color"] === "string" ? paint["circle-stroke-color"] : "#ffffff";
    const rawStrokeWidth = paint["circle-stroke-width"];
    const strokeWidth = typeof rawStrokeWidth === "number" ? rawStrokeWidth : 1;
    if (Array.isArray(rawStrokeWidth)) {
      style.circleStrokeWidthExpression = rawStrokeWidth;
      style.__hitachiBaseStrokeWidth = strokeWidth;
    }
    const rawRadius = paint["circle-radius"];
    const radius = typeof rawRadius === "number" ? rawRadius : 3.5;
    if (Array.isArray(rawRadius)) {
      style.circleRadiusExpression = rawRadius;
      style.__hitachiBaseRadius = radius;
    }
    style.fillColor = baseColor;
    style.circleColor = baseColor;
    style.fillOpacity = typeof paint["circle-opacity"] === "number" ? paint["circle-opacity"] : 1;
    style.circleOpacity = style.fillOpacity;
    style.circleRadius = radius;
    style.strokeColor = strokeColor;
    style.lineColor = strokeColor;
    style.circleStrokeColor = strokeColor;
    style.strokeWidth = strokeWidth;
    style.lineWidth = strokeWidth;
    style.circleStrokeWidth = strokeWidth;
  } else if (mlLayer.type === "fill") {
    customLayerType = "polygon";
    const baseColor = parseColorValue(paint["fill-color"], "fillColorExpression") ?? "#3b82f6";
    const outlineColor = typeof paint["fill-outline-color"] === "string" ? paint["fill-outline-color"] : "#73757d";
    style.fillColor = baseColor;
    style.fillOpacity = typeof paint["fill-opacity"] === "number" ? paint["fill-opacity"] : 0.5;
    style.strokeColor = outlineColor;
    style.lineColor = outlineColor;
    style.strokeWidth = 0.8;
    style.lineWidth = 0.8;
  }

  return { style, customLayerType };
}

/**
 * Resolves and fetches a JSON document from either a local HTTP URL (`http://127.0.0.1:8000/catalog/...`)
 * or a GCS URI (`gcs://catalog/...`).
 */
async function fetchStacJson(uri: string): Promise<any | null> {
  try {
    const fetchUrl = uri.startsWith("gcs://") || uri.startsWith("gs://") || uri.startsWith("s3://")
      ? await resolveReadableUrl(toHitachiCloudUri(uri))
      : uri;
    const res = await fetch(fetchUrl);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Resolves a relative STAC `href` (such as `./infrastructure/catalog.json` or `./styles/default.json`)
 * against a base STAC document URI (supports both `http://...` and `gcs://...`).
 */
function resolveStacHref(baseUri: string, relHref: string): string {
  if (relHref.startsWith("http://") || relHref.startsWith("https://") || relHref.startsWith("gcs://")) {
    return relHref;
  }
  if (baseUri.startsWith("gcs://")) {
    const fakeBase = "https://gcs.internal/" + baseUri.slice("gcs://".length);
    const resolved = new URL(relHref, fakeBase);
    return "gcs://" + resolved.pathname.replace(/^\/+/, "");
  }
  return new URL(relHref, baseUri).href;
}

/**
 * Converts a fast `catalog-index.json` entry into a GeoLibre dataset record in O(1) with zero extra fetches.
 */
async function convertIndexEntryToDataset(entry: any, baseCatalogUri: string): Promise<any | null> {
  const collectionId = String(entry.id || "").trim() || "layer";
  const title = entry.title || collectionId;
  const description = entry.description || "";
  const columns: RemoteSqlCatalogColumn[] = Array.isArray(entry.columns) ? entry.columns : [];
  const fields = columns.map((c) => c.name).filter((n) => n !== "geom");
  const sourceLayers: string[] = Array.isArray(entry.sourceLayers) ? entry.sourceLayers : [collectionId];

  const rawStyleVariants: Array<{ id: string; title: string; style: any }> = Array.isArray(entry.styles) && entry.styles.length > 0
    ? entry.styles
    : entry.style
      ? [{ id: "default", title: entry.style?.name || "Default", style: entry.style }]
      : [];

  const parsedVariants = rawStyleVariants.map((v) => {
    const p = v.style ? parseMaplibreStyleJsonToGeoLibreStyle(v.style) : { style: { minZoom: 0, maxZoom: 24 }, customLayerType: undefined };
    return {
      id: String(v.id || "default"),
      title: String(v.title || v.style?.name || "Default"),
      style: p.style,
      customLayerType: p.customLayerType,
    };
  });

  const parsed = parsedVariants[0]
    ? { style: parsedVariants[0].style, customLayerType: parsedVariants[0].customLayerType }
    : entry.style
      ? parseMaplibreStyleJsonToGeoLibreStyle(entry.style)
      : { style: { minZoom: 0, maxZoom: 24 }, customLayerType: undefined };
  const parsedStyle = parsed.style;
  const customLayerType = parsed.customLayerType;

  const assets = entry.assets || {};
  const parquetUri = assets.parquet ? resolveStacHref(baseCatalogUri, `./${assets.parquet}`) : undefined;
  const pmtilesUri = assets.pmtiles ? resolveStacHref(baseCatalogUri, `./${assets.pmtiles}`) : undefined;
  const thumbRaw = assets.thumbnail ? resolveStacHref(baseCatalogUri, `./${assets.thumbnail}`) : undefined;

  let thumbnailUrl: string | undefined;
  if (thumbRaw) {
    try {
      thumbnailUrl = thumbRaw.startsWith("gcs://")
        ? await resolveReadableUrl(toHitachiCloudUri(thumbRaw))
        : thumbRaw;
    } catch {
      thumbnailUrl = thumbRaw;
    }
  }

  const formats: any[] = [];
  if (pmtilesUri) {
    formats.push({
      label: "Vector Tiles",
      layer: {
        id: `stac_${collectionId}_pmtiles`,
        name: title,
        type: "pmtiles",
        source: { type: "vector", url: pmtilesUri },
        style: { ...parsedStyle },
        opacity: 1,
        metadata: {
          ...(parquetUri ? { parquetUrl: toHitachiCloudUri(parquetUri) } : {}),
          sourceLayers,
          fields,
        },
      },
    });
  }
  if (parquetUri) {
    formats.push({
      label: "GeoParquet",
      layer: {
        id: `stac_${collectionId}_parquet`,
        name: title,
        type: "geoparquet",
        source: { type: "geojson", url: parquetUri },
        style: { ...parsedStyle },
        opacity: 1,
        metadata: {
          ...(customLayerType ? { customLayerType } : {}),
          parquetUrl: toHitachiCloudUri(parquetUri),
          externalNativeLayer: true,
          controlOwnsPaint: true,
          sourceKind: "maplibre-gl-vector",
          vectorSource: "url",
          fields,
          vectorState: {
            format: "geoparquet",
            renderMode: "geojson",
            ingestMode: "table",
            picker: true,
            style: { ...parsedStyle },
          },
        },
      },
    });
  }

  if (formats.length === 0) return null;

  const zoomRange =
    entry.minZoom != null && entry.maxZoom != null ? `z${entry.minZoom}–${entry.maxZoom}` : undefined;

  return {
    id: collectionId,
    title,
    description,
    category: entry.category || "General",
    thumbnailUrl,
    parquetUrl: parquetUri,
    featureCount: typeof entry.featureCount === "number" ? entry.featureCount : undefined,
    geometryType: entry.geometryType || customLayerType,
    zoomRange,
    fieldCount: fields.length,
    columns,
    keywords: Array.isArray(entry.keywords) ? entry.keywords : [],
    license: entry.license || "proprietary",
    attribution: entry.attribution || "Hitachi Energy",
    contact: entry.contact,
    processingNotes: entry.processingNotes,
    activeStyleId: parsedVariants[0]?.id || "default",
    styles: parsedVariants,
    formats,
  };
}

/**
 * Loads the Portolan STAC catalog via the 1-request `catalog-index.json` rollup (if present),
 * falling back to crawling `catalog.json` -> category subcatalogs -> `collection.json`.
 * Only probes `127.0.0.1:8000` when running on localhost.
 */
export async function loadPortolanStacDatasets(): Promise<{
  sourceLabel: string;
  datasets: any[];
} | null> {
  const localDev = isLocalLoopbackHost();

  // 1. Fast single-request rollup index (`catalog-index.json` scales effortlessly to 100+ layers)
  const indexCandidates = [
    ...(localDev
      ? [
          {
            label: "Local Portolan Index (127.0.0.1:8000/catalog)",
            indexUri: "http://127.0.0.1:8000/catalog/catalog-index.json",
            baseUri: "http://127.0.0.1:8000/catalog/catalog.json",
          },
        ]
      : []),
    {
      label: "GCS Portolan Index (gcs://catalog)",
      indexUri: "gcs://catalog/catalog-index.json",
      baseUri: "gcs://catalog/catalog.json",
    },
  ];

  for (const cand of indexCandidates) {
    const indexDoc = await fetchStacJson(cand.indexUri);
    if (indexDoc?.type === "portolan-catalog-index" && Array.isArray(indexDoc.collections)) {
      const built = (
        await Promise.all(
          indexDoc.collections.map((entry: any) => convertIndexEntryToDataset(entry, cand.baseUri)),
        )
      ).filter(Boolean);
      if (built.length > 0) {
        return { sourceLabel: cand.label, datasets: built };
      }
    }
  }

  // 2. Standard Portolan STAC tree crawl fallback
  const candidates = [
    ...(localDev
      ? [{ label: "Local Portolan STAC (127.0.0.1:8000/catalog)", uri: "http://127.0.0.1:8000/catalog/catalog.json" }]
      : []),
    { label: "GCS Portolan STAC (gcs://catalog)", uri: "gcs://catalog/catalog.json" },
  ];

  for (const candidate of candidates) {
    const rootCatalog = await fetchStacJson(candidate.uri);
    if (!rootCatalog || rootCatalog.type !== "Catalog") continue;

    const datasets: any[] = [];
    const childLinks = (rootCatalog.links || []).filter((l: any) => l.rel === "child" && l.href);

    const processCollection = async (collectionDoc: any, collectionUri: string, categoryTitle: string) => {
      const collectionId = String(collectionDoc.id || "").split("/").pop() || "layer";
      const title = collectionDoc.title || collectionId;
      const description = collectionDoc.description || "";
      const columns: RemoteSqlCatalogColumn[] = Array.isArray(collectionDoc["table:columns"])
        ? collectionDoc["table:columns"]
            .filter(
              (c: any) =>
                typeof c?.name === "string" &&
                c.name !== "geom_bbox" &&
                c.name !== "bbox" &&
                c.name !== "OGC_FID",
            )
            .map((c: any) => ({
              name: String(c.name),
              type: String(c.type || "string"),
              ...(typeof c.description === "string" && c.description.trim()
                ? { description: c.description.trim() }
                : {}),
            }))
        : [];
      const fields: string[] = columns
        .map((c) => c.name)
        .filter((n) => n !== "geom");
      const pmtilesLink = (collectionDoc.links || []).find((l: any) => l.rel === "pmtiles");
      const sourceLayers: string[] = Array.isArray(pmtilesLink?.["pmtiles:layers"])
        ? pmtilesLink["pmtiles:layers"]
        : [collectionId];

      // 1. Load styles/default.json if present in collection assets
      const assets = collectionDoc.assets || {};
      let parsedStyle: Record<string, any> = { minZoom: 0, maxZoom: 24 };
      let customLayerType: "point" | "line" | "polygon" | undefined;

      for (const asset of Object.values(assets) as any[]) {
        const roles: string[] = Array.isArray(asset?.roles) ? asset.roles : [];
        if (roles.includes("style") || String(asset?.href || "").endsWith(".json")) {
          const styleUri = resolveStacHref(collectionUri, asset.href);
          const styleDoc = await fetchStacJson(styleUri);
          if (styleDoc) {
            const parsed = parseMaplibreStyleJsonToGeoLibreStyle(styleDoc);
            parsedStyle = parsed.style;
            customLayerType = parsed.customLayerType;
            break;
          }
        }
      }

      // 2. Build GeoParquet, PMTiles, and Thumbnail entries from collection assets
      const formats: any[] = [];
      let thumbnailUrl: string | undefined;
      let parquetAssetUri: string | undefined;

      for (const [assetKey, asset] of Object.entries(assets) as [string, any][]) {
        const href = String(asset?.href || "");
        const mediaType = String(asset?.type || "");
        const roles: string[] = Array.isArray(asset?.roles) ? asset.roles : [];
        const assetUri = resolveStacHref(collectionUri, href);
        if (mediaType.includes("parquet") || href.endsWith(".parquet")) {
          parquetAssetUri = assetUri;
        }
      }

      for (const [assetKey, asset] of Object.entries(assets) as [string, any][]) {
        const href = String(asset?.href || "");
        const mediaType = String(asset?.type || "");
        const roles: string[] = Array.isArray(asset?.roles) ? asset.roles : [];
        const assetUri = resolveStacHref(collectionUri, href);

        if (
          assetKey === "thumbnail" ||
          roles.includes("thumbnail") ||
          mediaType.startsWith("image/") ||
          href.endsWith(".jpg") ||
          href.endsWith(".jpeg") ||
          href.endsWith(".png")
        ) {
          try {
            thumbnailUrl = assetUri.startsWith("gcs://")
              ? await resolveReadableUrl(toHitachiCloudUri(assetUri))
              : assetUri;
          } catch {
            thumbnailUrl = assetUri;
          }
          continue;
        }

        if (mediaType.includes("parquet") || href.endsWith(".parquet")) {
          formats.push({
            label: "GeoParquet",
            layer: {
              id: `stac_${collectionId}_parquet`,
              name: title,
              type: "geoparquet",
              source: {
                type: "geojson",
                url: assetUri,
              },
              style: { ...parsedStyle },
              opacity: 1,
              metadata: {
                ...(customLayerType ? { customLayerType } : {}),
                parquetUrl: toHitachiCloudUri(assetUri),
                externalNativeLayer: true,
                controlOwnsPaint: true,
                sourceKind: "maplibre-gl-vector",
                vectorSource: "url",
                fields,
                vectorState: {
                  format: "geoparquet",
                  renderMode: "geojson",
                  ingestMode: "table",
                  picker: true,
                  style: { ...parsedStyle },
                },
              },
            },
          });
        } else if (mediaType.includes("pmtiles") || href.endsWith(".pmtiles")) {
          formats.push({
            label: "Vector Tiles",
            layer: {
              id: `stac_${collectionId}_pmtiles`,
              name: title,
              type: "pmtiles",
              source: {
                type: "vector",
                url: assetUri,
              },
              style: { ...parsedStyle },
              opacity: 1,
              metadata: {
                ...(parquetAssetUri ? { parquetUrl: toHitachiCloudUri(parquetAssetUri) } : {}),
                sourceLayers,
                fields,
              },
            },
          });
        }
      }

      const featureCount: number | undefined =
        typeof collectionDoc["geoparquet:feature_count"] === "number"
          ? collectionDoc["geoparquet:feature_count"]
          : typeof collectionDoc["table:row_count"] === "number"
            ? collectionDoc["table:row_count"]
            : undefined;
      const geometryType: string | undefined =
        Array.isArray(collectionDoc["geoparquet:geometry_type"]) && collectionDoc["geoparquet:geometry_type"][0]
          ? String(collectionDoc["geoparquet:geometry_type"][0])
          : customLayerType;
      const zoomRange: string | undefined =
        collectionDoc["pmtiles:min_zoom"] != null && collectionDoc["pmtiles:max_zoom"] != null
          ? `z${collectionDoc["pmtiles:min_zoom"]}–${collectionDoc["pmtiles:max_zoom"]}`
          : undefined;

      const keywords: string[] = Array.isArray(collectionDoc.keywords)
        ? collectionDoc.keywords.filter((k: any) => typeof k === "string")
        : [];

      if (formats.length > 0) {
        datasets.push({
          id: collectionId,
          title,
          description,
          category: categoryTitle,
          thumbnailUrl,
          parquetUrl: parquetAssetUri,
          featureCount,
          geometryType,
          zoomRange,
          fieldCount: fields.length,
          columns,
          keywords,
          formats,
        });
      }
    };

    await Promise.all(
      childLinks.map(async (childLink: any) => {
        const childUri = resolveStacHref(candidate.uri, childLink.href);
        const childDoc = await fetchStacJson(childUri);
        if (!childDoc) return;

        if (childDoc.type === "Catalog") {
          const categoryTitle = childDoc.title || childLink.title || childDoc.id || "General";
          const subChildren = (childDoc.links || []).filter((l: any) => l.rel === "child" && l.href);
          await Promise.all(
            subChildren.map(async (subLink: any) => {
              const colUri = resolveStacHref(childUri, subLink.href);
              const colDoc = await fetchStacJson(colUri);
              if (colDoc && colDoc.type === "Collection") {
                await processCollection(colDoc, colUri, categoryTitle);
              }
            }),
          );
        } else if (childDoc.type === "Collection") {
          await processCollection(childDoc, childUri, rootCatalog.title || "General");
        }
      }),
    );

    if (datasets.length > 0) {
      return { sourceLabel: candidate.label, datasets };
    }
  }

  return null;
}

let cachedPortolanCatalogPromise: Promise<{ sourceLabel: string; datasets: any[] } | null> | null = null;
let unregisterCatalogGuidance: (() => void) | null = null;

function sanitizeSqlAlias(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_/, "")
    .replace(/_$/, "");
}

/**
 * Builds a concise AI Assistant system-prompt section describing every Portolan STAC
 * collection, its DuckDB SQL table name, geometry type, row count, and column schema.
 * Capped safely below MAX_ASSISTANT_GUIDANCE_LENGTH (4000 chars).
 */
function buildPortolanCatalogAssistantGuidance(datasets: any[]): string {
  const header = [
    "## Hitachi Energy Portolan STAC Catalog (Pre-Registered in DuckDB)",
    "- Every collection below is pre-registered in DuckDB (`geom` in `EPSG:4326` lon/lat) and can be queried via `run_sql` AT ANY TIME — even when 0 layers are added to the map.",
    "- For catalog, PMTiles, or external GeoParquet layers (or if `run_algorithm` reports no GeoJSON features), use `run_sql` with DuckDB Spatial and `add_as_layer: true`.",
    "- **CRS / Projection rule in DuckDB**: `geom` is in degrees (`OGC:CRS84` / `EPSG:4326` lon,lat) — NEVER pass meters/miles directly to `ST_Buffer(geom, d)` or `ST_Area(geom)` on unprojected degrees! Reproject to a planar meter CRS (e.g. `EPSG:5070` for North America) and reproject back to `OGC:CRS84` for map display: `ST_Transform(ST_Buffer(ST_Transform(geom, 'OGC:CRS84', 'EPSG:5070'), 100), 'EPSG:5070', 'OGC:CRS84') AS geom`. For point proximity/distances, prefer built-in spheroid macros `distance_meters(a, b)`, `distance_miles(a, b)`, and `dwithin_miles(a, b, mi)`.",
    "- Call `describe_catalog_layer` whenever you need full FGDC column descriptions, coded domain values, or want to search across 100+ catalog layers.",
    "- Call `add_catalog_layer` when the user wants a catalog layer added to the map with its full thematic/voltage-class styling (prefer `pmtiles` for fast visual display).",
    "",
  ].join("\n");

  const lines: string[] = [header];
  for (const ds of datasets) {
    const tableName = sanitizeSqlAlias(ds.id || ds.title);
    const aliasName = sanitizeSqlAlias(ds.title);
    const aliasNote = aliasName && aliasName !== tableName ? ` (or \`${aliasName}\`)` : "";
    const metaParts = [
      ds.category,
      ds.geometryType,
      typeof ds.featureCount === "number" ? `${ds.featureCount.toLocaleString()} rows` : null,
    ].filter(Boolean);
    const desc = ds.description
      ? ` — ${String(ds.description).slice(0, 140)}${String(ds.description).length > 140 ? "…" : ""}`
      : "";
    const cols: RemoteSqlCatalogColumn[] = Array.isArray(ds.columns) ? ds.columns : [];
    const colSummary = cols
      .map((c) => {
        const shortDesc = c.description ? ` (${c.description.split(".")[0].slice(0, 55)})` : "";
        return `${c.name}:${c.type}${shortDesc}`;
      })
      .join(", ");

    const entry =
      `- **${ds.title}**: SQL table \`${tableName}\`${aliasNote} [${metaParts.join(", ")}]${desc}\n` +
      (colSummary ? `  Columns: ${colSummary}` : "");

    if (lines.join("\n").length + entry.length + 2 > 3850) {
      // Compact fallback if catalog has many layers so we never exceed the 4000-char guidance limit
      const compactCols = cols.map((c) => c.name).join(", ");
      const compactEntry = `- **${ds.title}**: SQL table \`${tableName}\`${aliasNote} [${metaParts.join(", ")}] cols: ${compactCols}`;
      if (lines.join("\n").length + compactEntry.length + 2 <= 3950) {
        lines.push(compactEntry);
      }
    } else {
      lines.push(entry);
    }
  }
  return lines.join("\n");
}

/**
 * Eagerly loads the Portolan STAC catalog once, registers all GeoParquet collections
 * in DuckDB (`__geolibreRemoteSqlCatalog` + `__geolibreRemoteSqlCatalogMeta`), and
 * injects the catalog schema into GeoLibre's AI Assistant via `registerAssistantGuidance`.
 */
export function ensurePortolanCatalogLoaded(): Promise<{
  sourceLabel: string;
  datasets: any[];
} | null> {
  installHitachiCloudSigner();
  if (!cachedPortolanCatalogPromise) {
    cachedPortolanCatalogPromise = loadPortolanStacDatasets().then((loaded) => {
      if (!loaded || loaded.datasets.length === 0) {
        cachedPortolanCatalogPromise = null;
        return null;
      }
      for (const ds of loaded.datasets) {
        for (const fmt of ds.formats) {
          if (fmt.label !== "Vector Tiles" && fmt.layer?.source?.url) {
            const tableName = sanitizeSqlAlias(ds.id || ds.title);
            const aliasTableName = sanitizeSqlAlias(ds.title);
            registerHitachiSqlTable(ds.title, fmt.layer.source.url, {
              id: ds.id,
              title: ds.title,
              tableName,
              aliasTableName,
              category: ds.category,
              description: ds.description,
              geometryType: ds.geometryType,
              featureCount: ds.featureCount,
              columns: ds.columns,
            });
          }
        }
      }
      try {
        unregisterCatalogGuidance?.();
        unregisterCatalogGuidance = registerAssistantGuidance(
          buildPortolanCatalogAssistantGuidance(loaded.datasets),
        );
      } catch (err) {
        console.warn("[Hitachi Energy] Failed to register assistant guidance:", err);
      }
      return loaded;
    });
  }
  return cachedPortolanCatalogPromise;
}

// Eagerly warm the Portolan STAC catalog in the background so DuckDB and the AI Assistant
// know about every layer & column schema immediately on startup, even before the user opens
// the Hitachi Energy panel or adds any layer to the map.
if (typeof window !== "undefined") {
  void ensurePortolanCatalogLoaded();
  // Re-wrap after all synchronous top-level imports (including `s3-signer-setup.ts`) finish
  queueMicrotask(() => installHitachiCloudSigner());
}

/**
 * Normalizes a catalog format's style definition into the `VectorLayerStyle`
 * expected by `maplibre-gl-vector` (`addVectorLayerFromUrl`), so GeoParquet
 * layers are created with their exact colors from the start instead of `#3b82f6`.
 */
function buildHitachiVectorControlStyle(format: any): Record<string, unknown> {
  const rawStyle = format.layer?.style || {};
  const vectorStyle = format.layer?.metadata?.vectorState?.style || {};
  const s = { ...rawStyle, ...vectorStyle };

  const result: Record<string, unknown> = {};
  const fillColor = s.fillColor ?? s.circleColor;
  const fillOpacity = s.fillOpacity ?? s.circleOpacity;
  const lineColor = s.lineColor ?? s.strokeColor ?? s.circleStrokeColor;
  const lineWidth = s.lineWidth ?? s.strokeWidth ?? s.circleStrokeWidth;
  const circleColor = s.circleColor ?? s.fillColor;
  const circleRadius = s.circleRadius;
  const circleOpacity = s.circleOpacity ?? s.fillOpacity;

  if (fillColor !== undefined) result.fillColor = fillColor;
  if (fillOpacity !== undefined) result.fillOpacity = fillOpacity;
  if (lineColor !== undefined) result.lineColor = lineColor;
  if (lineWidth !== undefined) result.lineWidth = lineWidth;
  if (circleColor !== undefined) result.circleColor = circleColor;
  if (circleRadius !== undefined) result.circleRadius = circleRadius;
  if (circleOpacity !== undefined) result.circleOpacity = circleOpacity;
  if (s.fillColorExpression !== undefined) result.fillColorExpression = s.fillColorExpression;
  if (s.lineColorExpression !== undefined) result.lineColorExpression = s.lineColorExpression;
  if (s.circleColorExpression !== undefined) result.circleColorExpression = s.circleColorExpression;
  if (s.circleRadiusExpression !== undefined) result.circleRadiusExpression = s.circleRadiusExpression;
  if (s.circleStrokeWidthExpression !== undefined) result.circleStrokeWidthExpression = s.circleStrokeWidthExpression;
  if (s.lineWidthExpression !== undefined) result.lineWidthExpression = s.lineWidthExpression;

  return result;
}

/**
 * Normalizes a catalog format's style into GeoLibre's `LayerStyle` schema.
 *
 * GeoLibre's `layer-sync.ts` and `vector-layer-sync.ts` map:
 * - `fillColor` -> both polygon `fill-color` AND point `circle-color`
 * - `fillOpacity` -> both polygon `fill-opacity` AND point `circle-opacity`
 * - `strokeColor` -> `line-color`, `fill-outline-color`, AND `circle-stroke-color`
 * - `strokeWidth` -> `line-width` AND `circle-stroke-width`
 * - `vectorStyleMode` / `vectorStyleProperty` / `vectorStyleStops` -> categorized/graduated expressions
 *
 * Without mapping `circleColor -> fillColor` and `lineColor/circleStrokeColor -> strokeColor`,
 * GeoLibre's store retains the default `#3b82f6` blue and overwrites all existing layers
 * whenever a subsequent layer is added or adopted into the store.
 */
function buildHitachiStoreLayerStyle(existingStyle: any, format: any): any {
  const rawStyle = format.layer?.style || {};
  const vectorStyle = format.layer?.metadata?.vectorState?.style || {};
  const s = { ...rawStyle, ...vectorStyle };

  const fillColor = s.fillColor ?? s.circleColor ?? existingStyle?.fillColor;
  const fillOpacity = s.fillOpacity ?? s.circleOpacity ?? existingStyle?.fillOpacity;
  const strokeColor = s.strokeColor ?? s.lineColor ?? s.circleStrokeColor ?? existingStyle?.strokeColor;
  const strokeWidth = s.strokeWidth ?? s.lineWidth ?? s.circleStrokeWidth ?? existingStyle?.strokeWidth;
  const strokeOpacity = s.strokeOpacity ?? s.lineOpacity ?? existingStyle?.strokeOpacity;
  const circleRadius = s.circleRadius ?? existingStyle?.circleRadius;

  const cleanedExisting = { ...existingStyle };
  if (s.vectorStyleMode === "single" || (!s.circleColorExpression && !s.lineColorExpression && !s.fillColorExpression)) {
    delete cleanedExisting.circleColorExpression;
    delete cleanedExisting.lineColorExpression;
    delete cleanedExisting.fillColorExpression;
  }
  if (!s.circleRadiusExpression) {
    delete cleanedExisting.circleRadiusExpression;
    delete cleanedExisting.__hitachiBaseRadius;
  }
  if (!s.circleStrokeWidthExpression) {
    delete cleanedExisting.circleStrokeWidthExpression;
    delete cleanedExisting.__hitachiBaseStrokeWidth;
  }
  if (!s.lineWidthExpression) {
    delete cleanedExisting.lineWidthExpression;
    delete cleanedExisting.__hitachiBaseLineWidth;
  }

  return {
    ...cleanedExisting,
    ...s,
    ...(fillColor !== undefined ? { fillColor, circleColor: s.circleColor ?? fillColor } : {}),
    ...(fillOpacity !== undefined ? { fillOpacity, circleOpacity: s.circleOpacity ?? fillOpacity } : {}),
    ...(strokeColor !== undefined ? { strokeColor, lineColor: s.lineColor ?? strokeColor } : {}),
    ...(strokeWidth !== undefined ? { strokeWidth, lineWidth: s.lineWidth ?? strokeWidth } : {}),
    ...(strokeOpacity !== undefined ? { strokeOpacity } : {}),
    ...(circleRadius !== undefined ? { circleRadius } : {}),
  };
}

/**
 * Synchronizes layer styling, popup definitions, and paint properties between
 * the catalog specification (gcs-layers-v2.json), the GeoLibre Zustand store,
 * and the active MapLibre GL map instance.
 *
 * @param api - GeoLibre application API instance.
 * @param dataset - Dataset metadata entry from the catalog.
 * @param format - Specific format definition (GeoParquet or PMTiles) being styled.
 * @param resolvedUrl - Cloud URI (`gcs://...`) or signed HTTPS URL for this layer.
 * @param existingMapLayers - Set of MapLibre layer IDs present prior to adding this layer.
 * @param signedVectorUrl - Optional signed HTTPS URL passed to `addVectorLayerFromUrl`.
 */
function applyHitachiLayerStyling(
  api: import("../types").GeoLibreAppAPI,
  dataset: any,
  format: any,
  resolvedUrl: string,
  existingMapLayers?: Set<string>,
  signedVectorUrl?: string,
) {
  const map = api.getMap?.();
  const rawStyle = format.layer?.style || {};
  const vectorStyle = format.layer?.metadata?.vectorState?.style || {};
  const style = buildHitachiStoreLayerStyle({}, format);
  const vectorControlStyle = {
    ...rawStyle,
    ...vectorStyle,
    ...buildHitachiVectorControlStyle(format),
  };
  // Honor explicit opacity if defined; default to 1 (100% opaque) rather than the vector default (80%)
  const targetOpacity = format.layer?.opacity !== undefined ? format.layer.opacity : 1;

  const store = useAppStore.getState();
  const parquetFormat = dataset.formats?.find((f: any) => f.label !== "Vector Tiles");
  const parquetRawUrl = parquetFormat?.layer?.url || parquetFormat?.layer?.source?.url || resolvedUrl;
  const parquetCloudUri = parquetRawUrl ? toHitachiCloudUri(parquetRawUrl) : resolvedUrl;

  const matchesTargetLayer = (l: any) => {
    const srcUrl = typeof l.source === "object" ? (l.source as any)?.url : undefined;
    return (
      l.name === dataset.title ||
      (srcUrl && (srcUrl === resolvedUrl || srcUrl === parquetCloudUri || (signedVectorUrl && srcUrl === signedVectorUrl))) ||
      l.metadata?.parquetUrl === resolvedUrl ||
      l.metadata?.parquetUrl === parquetCloudUri ||
      (signedVectorUrl && l.metadata?.parquetUrl === signedVectorUrl) ||
      (format.layer.id && l.id.includes(format.layer.id)) ||
      (format.layer.metadata?.sourceLayers &&
        format.layer.metadata.sourceLayers.some((sl: string) => l.name.toLowerCase().includes(sl.toLowerCase())))
    );
  };

  // Find all store layers matching this dataset by name, URL, sourceLayers, or layer ID
  // Find all store layers matching this dataset by name, URL, sourceLayers, or layer ID
  const syncStoreLayers = () => {
    const currentLayers = useAppStore.getState().layers.filter(matchesTargetLayer);
    for (const l of currentLayers) {
      const normalizedStyle = buildHitachiStoreLayerStyle(l.style, format);
      const existingVectorState = (l.metadata as any)?.vectorState;
      useAppStore.getState().updateLayer(l.id, {
        name: dataset.title,
        opacity: targetOpacity,
        ...(format.layer?.popup ? { popup: format.layer.popup } : {}),
        descriptiveMetadata: {
          title: dataset.title,
          ...(dataset.description ? { abstract: dataset.description } : {}),
          ...(Array.isArray(dataset.keywords) && dataset.keywords.length > 0
            ? { keywords: dataset.keywords }
            : {}),
          license: dataset.license === "other" ? "proprietary" : dataset.license || "proprietary",
          attribution: dataset.attribution || "Hitachi Energy",
          contact: {
            name: dataset.contact?.name || "Hitachi Energy — Velocity Suite Customer Support",
            email: dataset.contact?.email || "customercare.es@hitachienergy.com",
            organization: "Hitachi Energy",
          },
          ...(dataset.processingNotes ? { lineage: dataset.processingNotes } : {}),
        },
        style: normalizedStyle,
        metadata: {
          ...l.metadata,
          ...(format.layer.metadata?.fields ? { fields: format.layer.metadata.fields } : {}),
          ...(format.layer.metadata?.sourceLayers ? { sourceLayers: format.layer.metadata.sourceLayers } : {}),
          ...(existingVectorState
            ? {
                vectorState: {
                  ...existingVectorState,
                  style: {
                    ...(existingVectorState.style || {}),
                    ...vectorControlStyle,
                  },
                },
              }
            : {}),
          parquetUrl: parquetCloudUri,
        },
      });
    }
  };

  // Synchronize store layer once upon adding
  syncStoreLayers();

  /**
   * Directly updates MapLibre GL paint properties on the underlying style layers.
   */
  const applyStyleToMap = () => {
    if (!map) return;
    const styleObj = map.getStyle();
    if (!styleObj || !styleObj.layers) return;

    const currentStoreLayers = useAppStore.getState().layers.filter(matchesTargetLayer);

    const storeNativeIds = new Set<string>();
    const storeSourceIds = new Set<string>();
    for (const ml of currentStoreLayers) {
      if (ml.metadata?.nativeLayerIds && Array.isArray(ml.metadata.nativeLayerIds)) {
        for (const nid of ml.metadata.nativeLayerIds) storeNativeIds.add(nid);
      }
      if (typeof ml.metadata?.sourceId === "string") {
        storeSourceIds.add(ml.metadata.sourceId);
      }
      if (Array.isArray((ml.metadata as any)?.sourceIds)) {
        for (const sid of (ml.metadata as any).sourceIds) {
          if (typeof sid === "string") storeSourceIds.add(sid);
        }
      }
      storeSourceIds.add(`geolibre-src-${ml.id}`);
      storeNativeIds.add(`geolibre-lyr-${ml.id}`);
      storeNativeIds.add(`geolibre-lyr-${ml.id}-outline`);
      storeNativeIds.add(`geolibre-lyr-${ml.id}-line`);
      storeNativeIds.add(`geolibre-lyr-${ml.id}-point`);
    }

    for (const ml of styleObj.layers) {
      const mlAny = ml as any;
      const isNew = existingMapLayers && !existingMapLayers.has(ml.id);
      const isStoreNativeLayer = storeNativeIds.has(ml.id);
      const isStoreSourceLayer = typeof mlAny.source === "string" && storeSourceIds.has(mlAny.source);
      const isMatchingSource =
        isStoreNativeLayer ||
        isStoreSourceLayer ||
        (typeof mlAny.source === "string" && (
          mlAny.source.includes(dataset.id) ||
          mlAny.source.includes(format.layer.id) ||
          (format.layer.metadata?.sourceLayers &&
            format.layer.metadata.sourceLayers.some((sl: string) => mlAny["source-layer"] === sl || ml.id.includes(sl)))
        )) ||
        (format.layer.metadata?.sourceLayers &&
          format.layer.metadata.sourceLayers.some((sl: string) => mlAny["source-layer"] === sl || ml.id.includes(sl))) ||
        ml.id.includes(dataset.id) ||
        ml.id.includes(format.layer.id);

      if (isNew || isMatchingSource) {
        try {
          if (typeof (map as any).setLayerZoomRange === "function") {
            (map as any).setLayerZoomRange(
              ml.id,
              typeof style.minZoom === "number" ? style.minZoom : 0,
              typeof style.maxZoom === "number" ? style.maxZoom : 24,
            );
          }
          // Line paint styling (transmission lines, borders, routes)
          if (ml.type === "line") {
            const effectiveLineOpacity =
              (style.strokeOpacity !== undefined ? style.strokeOpacity : (style.lineOpacity !== undefined ? style.lineOpacity : 1)) *
              (targetOpacity !== undefined ? targetOpacity : 1);
            map.setPaintProperty(ml.id, "line-opacity", effectiveLineOpacity);
            if (style.lineColorExpression) {
              map.setPaintProperty(ml.id, "line-color", style.lineColorExpression);
            } else if (style.strokeColor) {
              map.setPaintProperty(ml.id, "line-color", style.strokeColor);
            }
            if (style.lineWidthExpression) {
              map.setPaintProperty(ml.id, "line-width", style.lineWidthExpression);
            } else if (style.lineWidth !== undefined) {
              map.setPaintProperty(ml.id, "line-width", style.lineWidth);
            } else if (style.strokeWidth !== undefined) {
              map.setPaintProperty(ml.id, "line-width", style.strokeWidth);
            }
          // Polygon fill paint styling (census tracts, regions)
          } else if (ml.type === "fill") {
            const effectiveFillOpacity =
              (style.fillOpacity !== undefined ? style.fillOpacity : 1) *
              (targetOpacity !== undefined ? targetOpacity : 1);
            map.setPaintProperty(ml.id, "fill-opacity", effectiveFillOpacity);
            if (style.fillColorExpression) {
              map.setPaintProperty(ml.id, "fill-color", style.fillColorExpression);
            } else if (style.fillColor) {
              map.setPaintProperty(ml.id, "fill-color", style.fillColor);
            }
            if (style.strokeColor) {
              map.setPaintProperty(ml.id, "fill-outline-color", style.strokeColor);
            }
          // Point / Circle paint styling (substations, plants, data centers, weather stations)
          } else if (ml.type === "circle") {
            const effectiveCircleOpacity =
              (style.circleOpacity !== undefined ? style.circleOpacity : (style.fillOpacity !== undefined ? style.fillOpacity : 1)) *
              (targetOpacity !== undefined ? targetOpacity : 1);
            map.setPaintProperty(ml.id, "circle-opacity", effectiveCircleOpacity);
            if (style.circleColorExpression) {
              map.setPaintProperty(ml.id, "circle-color", style.circleColorExpression);
            } else if (style.circleColor || style.fillColor) {
              map.setPaintProperty(ml.id, "circle-color", style.circleColor ?? style.fillColor);
            }
            if (style.circleRadiusExpression) {
              map.setPaintProperty(ml.id, "circle-radius", style.circleRadiusExpression);
            } else if (style.circleRadius !== undefined) {
              map.setPaintProperty(ml.id, "circle-radius", style.circleRadius);
            }
            if (style.circleStrokeColor || style.strokeColor) {
              map.setPaintProperty(ml.id, "circle-stroke-color", style.circleStrokeColor ?? style.strokeColor);
            }
            if (style.circleStrokeWidthExpression) {
              map.setPaintProperty(ml.id, "circle-stroke-width", style.circleStrokeWidthExpression);
            } else if (style.circleStrokeWidth !== undefined || style.strokeWidth !== undefined) {
              map.setPaintProperty(ml.id, "circle-stroke-width", style.circleStrokeWidth ?? style.strokeWidth);
            }
          // Raster paint styling (Cloud-Optimized GeoTIFF, imagery)
          } else if (ml.type === "raster") {
            const effectiveRasterOpacity =
              (style.rasterOpacity !== undefined ? style.rasterOpacity : (style.opacity !== undefined ? style.opacity : 1)) *
              (targetOpacity !== undefined ? targetOpacity : 1);
            map.setPaintProperty(ml.id, "raster-opacity", effectiveRasterOpacity);
            if (style.rasterResampling) {
              map.setPaintProperty(ml.id, "raster-resampling", style.rasterResampling);
            }
          }
        } catch (e) {
          console.warn("[Hitachi Plugin] Failed setting paint property on layer", ml.id, e);
        }
      }
    }
  };

  // Apply styling immediately to any existing layers
  applyStyleToMap();

  if (!map) return;

  // Listen to MapLibre's 'styledata' event to apply paint properties when tiles/sources arrive.
  // CRITICAL: NEVER update Zustand store layers inside styledata, as that causes an infinite recursive loop!
  const onStyleData = () => {
    applyStyleToMap();
  };
  map.on("styledata", onStyleData);

  // Automatically clean up the listener once the map finishes loading and enters idle state
  map.once("idle", () => {
    syncStoreLayers();
    applyStyleToMap();
    map.off("styledata", onStyleData);
  });
}

/**
 * Adds a specific dataset format (PMTiles, GeoParquet, or COG) to the active GeoLibre map
 * and synchronizes its Hitachi/Portolan thematic styling.
 */
export async function addCatalogDatasetFormatToMap(
  api: GeoLibreAppAPI,
  dataset: any,
  format: any,
): Promise<void> {
  installHitachiCloudSigner();
  const originalUrl = format?.layer?.url || format?.layer?.source?.url;
  if (!originalUrl) {
    throw new Error(`Dataset "${dataset?.title || dataset?.id}" has no source URL.`);
  }
  const cloudUri = toHitachiCloudUri(originalUrl);
  const map = api.getMap?.();
  const existingMapLayers = new Set(map?.getStyle?.()?.layers?.map((l: any) => l.id) || []);

  let signedVectorUrl: string | undefined;
  if (
    format.label === "Vector Tiles" ||
    format.layer?.type === "pmtiles" ||
    format.layer?.source?.type === "vector"
  ) {
    await addPMTilesAsset(cloudUri, dataset.title);
  } else if (
    format.label.toLowerCase().includes("cog") ||
    format.label.toLowerCase().includes("raster") ||
    format.label.toLowerCase().includes("geotiff") ||
    format.layer?.type === "raster" ||
    format.layer?.type === "cog" ||
    cloudUri.toLowerCase().endsWith(".tif") ||
    cloudUri.toLowerCase().endsWith(".tiff")
  ) {
    if (typeof api.addCogLayer === "function") {
      await api.addCogLayer(dataset.title, cloudUri, {
        opacity: format.layer?.opacity ?? 1,
      });
    }
    return;
  } else {
    // Match `maplibre-s3-browser.ts`: `VectorControl.addData` gates `urlLoader` on `/^https?:\/\//i`,
    // so pass `s3ObjectHttpsUrl(location)` — `app.fetchVectorUrl` parses its bucket, signs via `/api/sign`,
    // and keeps the unsigned URL on `layer.source.url` so saved maps drop embedded GeoJSON and reload cleanly.
    const loc = parseS3Url(cloudUri);
    signedVectorUrl = loc ? s3ObjectHttpsUrl(loc) : cloudUri;
    await addVectorLayerFromUrl(api, signedVectorUrl, {
      name: dataset.title,
      fitBounds: false,
      visible: true,
      opacity: format.layer?.opacity ?? 1,
      style: buildHitachiVectorControlStyle(format),
    });
  }

  applyHitachiLayerStyling(api, dataset, format, cloudUri, existingMapLayers, signedVectorUrl);
}

/**
 * Registers scalable AI Assistant tools (`describe_catalog_layer` & `add_catalog_layer`)
 * so the LLM can search 100+ Portolan STAC collections, inspect full FGDC column metadata
 * & coded values, and add styled PMTiles/GeoParquet layers to the map on command.
 */
function registerHitachiAssistantTools(api: GeoLibreAppAPI): () => void {
  const disposers: Array<() => void> = [];
  try {
    disposers.push(
      registerAssistantToolSpec({
        name: "describe_catalog_layer",
        description:
          "Search the Hitachi Energy Portolan STAC catalog or inspect full FGDC column descriptions, types, coded values, feature counts, and DuckDB SQL table names for one or more layers. Works even when 0 layers are loaded on the map.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description:
                "Layer ID (e.g. 'e_transln', 'e_substn'), title, category, or search keyword. Leave empty to list all catalog layers.",
            },
          },
        },
        callback: async (rawInput) => {
          const input = (rawInput ?? {}) as { query?: string };
          const loaded = await ensurePortolanCatalogLoaded();
          const allDatasets = loaded?.datasets ?? [];
          const q = (input.query ?? "").trim().toLowerCase();

          if (!q) {
            return {
              totalLayers: allDatasets.length,
              layers: allDatasets.map((ds: any) => ({
                id: ds.id,
                sqlTable: sanitizeSqlAlias(ds.id || ds.title),
                title: ds.title,
                category: ds.category,
                geometryType: ds.geometryType ?? null,
                featureCount: ds.featureCount ?? null,
              })),
            };
          }

          const matches = allDatasets.filter((ds: any) => {
            const id = String(ds.id || "").toLowerCase();
            const title = String(ds.title || "").toLowerCase();
            const cat = String(ds.category || "").toLowerCase();
            const desc = String(ds.description || "").toLowerCase();
            const kws: string[] = Array.isArray(ds.keywords) ? ds.keywords : [];
            return (
              id === q ||
              title === q ||
              id.includes(q) ||
              title.includes(q) ||
              cat.includes(q) ||
              desc.includes(q) ||
              kws.some((k) => k.toLowerCase().includes(q))
            );
          });

          return {
            matchCount: matches.length,
            matches: matches.slice(0, 10).map((ds: any) => ({
              id: ds.id,
              sqlTable: sanitizeSqlAlias(ds.id || ds.title),
              aliasSqlTable: sanitizeSqlAlias(ds.title),
              title: ds.title,
              category: ds.category,
              description: ds.description,
              geometryType: ds.geometryType ?? null,
              featureCount: ds.featureCount ?? null,
              availableFormats: (ds.formats || []).map((f: any) => f.label),
              columns: ds.columns ?? [],
            })),
          };
        },
      }),
    );

    disposers.push(
      registerAssistantToolSpec({
        name: "add_catalog_layer",
        description:
          "Add a Hitachi Energy Portolan STAC catalog layer directly to the map with its official MapLibre thematic styling (e.g. voltage class colors). Prefer format 'pmtiles' for fast rendering of large datasets.",
        inputSchema: {
          type: "object",
          properties: {
            layer: {
              type: "string",
              description: "Catalog layer ID (e.g. 'e_transln', 'e_substn') or title.",
            },
            format: {
              type: "string",
              enum: ["pmtiles", "geoparquet"],
              description: "Delivery format: 'pmtiles' (fast vector tiles, default) or 'geoparquet'.",
            },
          },
          required: ["layer"],
        },
        callback: async (rawInput) => {
          const input = (rawInput ?? {}) as { layer?: string; format?: string };
          const target = (input.layer ?? "").trim().toLowerCase();
          if (!target) throw new Error("A layer ID or title is required.");

          const loaded = await ensurePortolanCatalogLoaded();
          const allDatasets = loaded?.datasets ?? [];
          const ds =
            allDatasets.find(
              (d: any) =>
                String(d.id || "").toLowerCase() === target ||
                String(d.title || "").toLowerCase() === target,
            ) ??
            allDatasets.find(
              (d: any) =>
                String(d.id || "").toLowerCase().includes(target) ||
                String(d.title || "").toLowerCase().includes(target),
            );

          if (!ds) {
            throw new Error(`No catalog layer matching "${input.layer}". Call describe_catalog_layer first.`);
          }

          const wantParquet = input.format === "geoparquet";
          const chosenFormat =
            (ds.formats || []).find((f: any) =>
              wantParquet ? f.label === "GeoParquet" : f.label === "Vector Tiles",
            ) ?? ds.formats?.[0];

          if (!chosenFormat) {
            throw new Error(`Layer "${ds.title}" has no loadable format.`);
          }

          await addCatalogDatasetFormatToMap(api, ds, chosenFormat);
          return {
            added: true,
            id: ds.id,
            title: ds.title,
            format: chosenFormat.label,
            sqlTable: sanitizeSqlAlias(ds.id || ds.title),
          };
        },
      }),
    );
  } catch (err) {
    console.warn("[Hitachi Energy] Could not register assistant tools:", err);
  }

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Ignore stale disposer errors
      }
    }
  };
}

function slugifyMapName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function buildMapShareUrl(slug: string): string {
  if (typeof window === "undefined" || !window.location) {
    return `/api/maps/${slug}.geolibre.json`;
  }
  const origin = window.location.origin;
  const apiBase =
    isLocalLoopbackHost() && window.location.port !== "8000" && window.location.port !== "8080"
      ? "http://127.0.0.1:8000"
      : origin;
  const projectJsonUrl = `${apiBase}/api/maps/${encodeURIComponent(slug)}.geolibre.json`;
  const appUrl = new URL(window.location.pathname, origin);
  appUrl.searchParams.set("url", projectJsonUrl);
  return appUrl.href;
}

function resolveProjectJsonFetchUrl(slug: string): string {
  if (typeof window === "undefined" || !window.location) {
    return `/api/maps/${slug}.geolibre.json`;
  }
  const apiBase =
    isLocalLoopbackHost() && window.location.port !== "8000" && window.location.port !== "8080"
      ? "http://127.0.0.1:8000"
      : window.location.origin;
  return `${apiBase}/api/maps/${encodeURIComponent(slug)}.geolibre.json`;
}

const HITACHI_LABEL_PREFIX = "hitachi-pmtiles-label-";

/**
 * Lightweight PMTiles-only label sync (`layer.type === "pmtiles"`).
 * GeoParquet / GeoJSON layers already render labels natively via GeoLibre's `vector-layer-sync.ts`.
 */
function installPMTilesLabelSync(api: GeoLibreAppAPI): () => void {
  const renderedSignature = new Map<string, string>();
  let attachedMap: any = null;

  const setPaintIfChanged = (map: any, layerId: string, prop: string, value: unknown) => {
    try {
      const current = map.getPaintProperty?.(layerId, prop);
      if (JSON.stringify(current) !== JSON.stringify(value)) {
        map.setPaintProperty?.(layerId, prop, value);
      }
    } catch {
      // Ignore transient style layer updates while tiles initialize
    }
  };

  const sync = () => {
    const map = api.getMap?.() as any;
    const styleLayers: any[] | undefined = map?.getStyle?.()?.layers;
    if (!map || typeof map.getLayer !== "function" || !Array.isArray(styleLayers)) return;

    if (attachedMap !== map) {
      attachedMap?.off?.("styledata", scheduleSync);
      attachedMap = map;
      attachedMap?.on?.("styledata", scheduleSync);
    }

    // 1. Re-apply Portolan zoom/property paint expressions after GeoLibre's `layer-sync.ts`
    //    resets `circle-radius`, `circle-stroke-width`, or `line-width` to flat numbers.
    //    Yields immediately if the user manually edits `circleRadius` or `strokeWidth` in Style Panel.
    for (const layer of useAppStore.getState().layers) {
      const s = layer.style as any;
      if (!s) continue;
      const hasExpr =
        Array.isArray(s.circleRadiusExpression) ||
        Array.isArray(s.circleStrokeWidthExpression) ||
        Array.isArray(s.lineWidthExpression) ||
        Array.isArray(s.circleColorExpression) ||
        Array.isArray(s.lineColorExpression);
      if (!hasExpr) continue;

      const candidateIds = new Set<string>([
        ...((layer.metadata?.nativeLayerIds as string[] | undefined) ?? []),
        `layer-${layer.id}-circle`,
        `layer-${layer.id}-line`,
        `geolibre-lyr-${layer.id}`,
        `geolibre-lyr-${layer.id}-point`,
        `geolibre-lyr-${layer.id}-line`,
      ]);
      const srcId =
        typeof layer.metadata?.sourceId === "string" ? layer.metadata.sourceId : undefined;

      for (const ml of styleLayers) {
        const matches =
          candidateIds.has(ml.id) || (srcId && typeof ml.source === "string" && ml.source === srcId);
        if (!matches) continue;

        if (ml.type === "circle") {
          if (
            Array.isArray(s.circleColorExpression) &&
            (s.vectorStyleMode === "categorized" || s.vectorStyleMode === "graduated")
          ) {
            setPaintIfChanged(map, ml.id, "circle-color", s.circleColorExpression);
          }
          if (
            Array.isArray(s.circleRadiusExpression) &&
            (s.__hitachiBaseRadius === undefined || s.circleRadius === s.__hitachiBaseRadius)
          ) {
            setPaintIfChanged(map, ml.id, "circle-radius", s.circleRadiusExpression);
          }
          if (
            Array.isArray(s.circleStrokeWidthExpression) &&
            (s.__hitachiBaseStrokeWidth === undefined || s.strokeWidth === s.__hitachiBaseStrokeWidth)
          ) {
            setPaintIfChanged(map, ml.id, "circle-stroke-width", s.circleStrokeWidthExpression);
          }
        } else if (ml.type === "line") {
          if (
            Array.isArray(s.lineWidthExpression) &&
            (s.__hitachiBaseLineWidth === undefined || s.strokeWidth === s.__hitachiBaseLineWidth)
          ) {
            setPaintIfChanged(map, ml.id, "line-width", s.lineWidthExpression);
          }
        }
      }
    }

    const basemapFont =
      styleLayers.find((l) => l?.type === "symbol" && Array.isArray(l.layout?.["text-font"]))
        ?.layout?.["text-font"] ?? ["Noto Sans Regular"];
    const activeIds = new Set<string>();

    for (const layer of useAppStore.getState().layers) {
      if (layer.type !== "pmtiles" || map.getLayer(`layer-${layer.id}-label`)) continue;
      const labelId = `${HITACHI_LABEL_PREFIX}${layer.id}`;
      const labels = layer.style?.labels;
      const field = labels?.field?.trim() ?? "";

      if (!labels?.enabled || !field || layer.style?.extrusionEnabled) {
        if (map.getLayer(labelId)) map.removeLayer(labelId);
        renderedSignature.delete(labelId);
        continue;
      }

      const nativeIds = (layer.metadata?.nativeLayerIds as string[] | undefined) ?? [];
      const base = styleLayers.find((ml) => nativeIds.includes(ml.id) && ml.source);
      if (!base?.source || !map.getSource(base.source)) continue;

      const spec = {
        id: labelId,
        type: "symbol",
        source: base.source,
        ...(base["source-layer"] ? { "source-layer": base["source-layer"] } : {}),
        minzoom: Math.max(layer.style?.minZoom ?? 0, labels.minZoom ?? 0),
        maxzoom: Math.min(layer.style?.maxZoom ?? 24, labels.maxZoom ?? 24),
        layout: {
          visibility: layer.visible === false ? "none" : "visible",
          "text-field": ["to-string", ["get", field]],
          "text-font": basemapFont,
          "text-size": Math.max(1, Number(labels.size ?? 13)),
          "symbol-placement": labels.placement === "line" ? "line" : "point",
          "text-allow-overlap": Boolean(labels.allowOverlap),
          "text-anchor": labels.anchor || "center",
        },
        paint: {
          "text-color": labels.color || "#111827",
          "text-halo-color": labels.haloColor || "#ffffff",
          "text-halo-width": Math.max(0, Number(labels.haloWidth ?? 1.5)),
          "text-opacity": layer.opacity ?? 1,
        },
      };

      const sig = JSON.stringify(spec);
      if (renderedSignature.get(labelId) !== sig || !map.getLayer(labelId)) {
        if (map.getLayer(labelId)) map.removeLayer(labelId);
        map.addLayer(spec as any);
        renderedSignature.set(labelId, sig);
      } else {
        // Keep the label layer above the PMTiles fill/line/circle layers after GeoLibre's own layer-sync moves them
        map.moveLayer(labelId);
      }
      activeIds.add(labelId);
    }

    for (const id of [...renderedSignature.keys()]) {
      if (!activeIds.has(id)) {
        if (map.getLayer(id)) map.removeLayer(id);
        renderedSignature.delete(id);
      }
    }
  };

  let queued = false;
  let rafId: number | null = null;
  const scheduleSync = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      sync();
      if (typeof requestAnimationFrame === "function") {
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = null;
          sync();
        });
      }
    });
  };

  const unsub = useAppStore.subscribe(scheduleSync);
  scheduleSync();
  return () => {
    unsub();
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    attachedMap?.off?.("styledata", scheduleSync);
    attachedMap = null;
    const map = api.getMap?.();
    for (const id of renderedSignature.keys()) {
      if (map?.getLayer?.(id)) map.removeLayer(id);
    }
    renderedSignature.clear();
  };
}

let unregisterPanel: (() => void) | null = null;
let unregisterAssistantTools: (() => void) | null = null;
let unregisterLabelSync: (() => void) | null = null;

/**
 * Reusable Hitachi Energy generic symbology & ramp presets seeded into GeoLibre's
 * app-level Style Manager (`styleLibrary`) so any SQL/GeoJSON/Vector-Tile layer can
 * apply clean grid cartography in one click.
 */
export function seedHitachiStyleLibraryPresets(): void {
  try {
    const store = useAppStore.getState();
    if (typeof store.saveStyleLibraryEntry !== "function") return;
    const now = "2026-11-25T00:00:00.000Z";
    const presets: Array<Parameters<typeof store.saveStyleLibraryEntry>[0]> = [
      {
        id: "hitachi-preset-substation-dots",
        name: "Hitachi — Substation Points (Violet)",
        kind: "symbol",
        tags: ["hitachi", "point", "grid", "substation"],
        style: {
          fillColor: "#6d28d9",
          fillOpacity: 0.9,
          circleRadius: 3.5,
          strokeColor: "#ffffff",
          strokeWidth: 1,
          markerEnabled: false,
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-plant-dots",
        name: "Hitachi — Power Plant Points (Teal)",
        kind: "symbol",
        tags: ["hitachi", "point", "generation", "plant"],
        style: {
          fillColor: "#0d9488",
          fillOpacity: 0.92,
          circleRadius: 4.5,
          strokeColor: "#ffffff",
          strokeWidth: 1.2,
          markerEnabled: false,
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-datacenter-dots",
        name: "Hitachi — Data Center Dots (Crimson)",
        kind: "symbol",
        tags: ["hitachi", "point", "datacenter"],
        style: {
          fillColor: "#dc2626",
          fillOpacity: 0.92,
          circleRadius: 5,
          strokeColor: "#ffffff",
          strokeWidth: 1.2,
          markerEnabled: false,
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-datacenter-diamond",
        name: "Hitachi — Facility Diamond Marker",
        kind: "symbol",
        tags: ["hitachi", "point", "datacenter", "marker"],
        style: {
          markerEnabled: true,
          markerShape: "diamond",
          markerColor: "#dc2626",
          markerSize: 16,
          fillColor: "#dc2626",
          circleRadius: 5,
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-corridor-emerald",
        name: "Hitachi — Primary Grid Corridor (Emerald)",
        kind: "symbol",
        tags: ["hitachi", "line", "transmission", "routing"],
        style: {
          strokeColor: "#059669",
          strokeWidth: 4.5,
          strokeWidthUnit: "pixels",
          strokeOpacity: 0.95,
          strokeDash: [],
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-345kv-orange",
        name: "Hitachi — 345 kV Transmission Line",
        kind: "symbol",
        tags: ["hitachi", "line", "transmission"],
        style: {
          strokeColor: "#ea580c",
          strokeWidth: 2.6,
          strokeWidthUnit: "pixels",
          strokeOpacity: 0.95,
          strokeDash: [],
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-iso-zone-polygon",
        name: "Hitachi — ISO / Service Territory Zone",
        kind: "symbol",
        tags: ["hitachi", "polygon", "boundary", "iso"],
        style: {
          fillColor: "#6366f1",
          fillOpacity: 0.14,
          strokeColor: "#4f46e5",
          strokeWidth: 1.8,
          fillPattern: "none",
        },
        updatedAt: now,
      },
      {
        id: "hitachi-preset-ramp-lmp-inferno",
        name: "Hitachi — Thermal / LMP (Inferno, 5 quantiles)",
        kind: "ramp",
        tags: ["hitachi", "ramp", "lmp"],
        style: {
          vectorStyleColorRamp: "inferno",
          vectorStyleClassCount: 5,
          vectorStyleClassificationScheme: "quantile",
        },
        updatedAt: now,
      },
    ];

    for (const preset of presets) {
      store.saveStyleLibraryEntry(preset, "app");
    }
  } catch (err) {
    console.warn("[Hitachi Energy] Failed to seed Style Manager presets:", err);
  }
}

/**
 * Switches a catalog dataset's active Portolan style variant (`dataset.styles`)
 * and immediately restyles any already-loaded map layers for that dataset.
 */
export function selectCatalogDatasetStyle(
  api: GeoLibreAppAPI | null | undefined,
  dataset: any,
  styleId: string,
): boolean {
  const variants: Array<{ id: string; title: string; style: Record<string, any> }> = Array.isArray(dataset?.styles)
    ? dataset.styles
    : [];
  const chosen = variants.find((v) => v.id === styleId);
  if (!chosen) return false;

  dataset.activeStyleId = chosen.id;
  for (const fmt of dataset.formats || []) {
    if (fmt.layer) {
      fmt.layer.style = { ...chosen.style };
      if (fmt.layer.metadata?.vectorState) {
        fmt.layer.metadata.vectorState.style = { ...chosen.style };
      }
    }
    if (api) {
      const rawUrl = fmt.layer?.url || fmt.layer?.source?.url;
      if (rawUrl) {
        applyHitachiLayerStyling(api, dataset, fmt, toHitachiCloudUri(rawUrl));
      }
    }
  }
  return true;
}

/**
 * Hitachi Energy Layer Management Plugin definition.
 */
export const maplibreHitachiEnergyPlugin: GeoLibrePlugin = {
  id: "hitachi-energy-layers",
  name: "Hitachi Energy Layers",
  version: "1.0.0",
  restoresPanelCollapseState: true,

  activate(api) {
    // Hook our /api/sign backend into GeoLibre's native Cloud Storage URL signer
    // and ensure the Portolan STAC catalog + AI tools are registered
    installHitachiCloudSigner();
    seedHitachiStyleLibraryPresets();
    if (typeof window !== "undefined") {
      void ensurePortolanCatalogLoaded();
    }
    unregisterAssistantTools?.();
    unregisterAssistantTools = registerHitachiAssistantTools(api);
    unregisterLabelSync?.();
    unregisterLabelSync = installPMTilesLabelSync(api);

    let activePanelTab: "layers" | "maps" = "layers";
    let currentSearchQuery = "";
    let activeCategoryFilter = "All";
    const expandedCategories = new Set<string>([
      "Infrastructure",
      "Administrative Boundaries",
      "Environment",
    ]);
    const expandedLayerIds = new Set<string>();

    // Register the Right Panel UI in GeoLibre
    if (api.registerRightPanel) {
      unregisterPanel = api.registerRightPanel({
        id: "hitachi-energy-layers",
        title: "Hitachi Energy",
        dock: "replace-style",
        defaultWidth: 380,
        deactivatePluginOnClose: true,
        render(container) {
          container.replaceChildren();
          const panel = document.createElement("div");
          panel.style.cssText =
            "display:flex;flex-direction:column;gap:10px;padding:12px;height:100%;box-sizing:border-box;font-size:13px;color:hsl(var(--foreground));overflow:hidden;";

          // Top Mode Switcher: Layers Catalog vs Private GCS Saved Maps
          const tabBar = document.createElement("div");
          tabBar.style.cssText =
            "display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:3px;border-radius:7px;background:hsl(var(--muted)/0.6);border:1px solid hsl(var(--border)/0.7);flex-shrink:0;";

          const layersTabBtn = document.createElement("button");
          layersTabBtn.type = "button";
          layersTabBtn.textContent = "⚡ Catalog Layers";

          const mapsTabBtn = document.createElement("button");
          mapsTabBtn.type = "button";
          mapsTabBtn.textContent = "💾 Saved Maps";

          const styleTabBtn = (btn: HTMLButtonElement, active: boolean) => {
            btn.style.cssText =
              "padding:5px 8px;border-radius:5px;border:none;font-size:11.5px;font-weight:600;cursor:pointer;transition:all 0.12s ease;" +
              (active
                ? "background:hsl(var(--background));color:hsl(var(--foreground));box-shadow:0 1px 2px rgba(0,0,0,0.08);"
                : "background:transparent;color:hsl(var(--muted-foreground));");
          };

          tabBar.append(layersTabBtn, mapsTabBtn);
          panel.append(tabBar);

          // Container for the Catalog Layers view
          const layersView = document.createElement("div");
          layersView.style.cssText =
            "display:flex;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0;overflow:hidden;";

          // Container for the Saved Maps (GCS) view
          const savedMapsView = document.createElement("div");
          savedMapsView.style.cssText =
            "display:none;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0;overflow:hidden;";

          panel.append(layersView, savedMapsView);

          // -----------------------------------------------------------------
          // TAB 1: Catalog Layers UI
          // -----------------------------------------------------------------
          const searchContainer = document.createElement("div");
          searchContainer.style.cssText = "position:relative;width:100%;box-sizing:border-box;";

          const searchInput = document.createElement("input");
          searchInput.type = "text";
          searchInput.placeholder = "Search layers (e.g. transmission, weather)...";
          searchInput.value = currentSearchQuery;
          searchInput.style.cssText =
            "padding:8px 28px 8px 12px;border:1px solid hsl(var(--border));border-radius:6px;" +
            "background:hsl(var(--background));color:hsl(var(--foreground));width:100%;box-sizing:border-box;font-size:12px;outline:none;";

          const clearBtn = document.createElement("button");
          clearBtn.type = "button";
          clearBtn.textContent = "✕";
          clearBtn.style.cssText =
            "position:absolute;right:8px;top:50%;transform:translateY(-50%);background:none;border:none;" +
            "color:hsl(var(--muted-foreground));cursor:pointer;font-size:11px;padding:2px 4px;display:" +
            (currentSearchQuery ? "block" : "none") +
            ";";

          searchContainer.append(searchInput, clearBtn);
          layersView.append(searchContainer);

          const categoryChipsRow = document.createElement("div");
          categoryChipsRow.style.cssText =
            "display:flex;gap:4px;overflow-x:auto;padding-bottom:2px;flex-shrink:0;scrollbar-width:none;";
          layersView.append(categoryChipsRow);

          const headerRow = document.createElement("div");
          headerRow.style.cssText =
            "display:flex;justify-content:space-between;align-items:center;padding:0 2px;font-size:11px;color:hsl(var(--muted-foreground));";

          const statsText = document.createElement("span");
          const toggleAllBtn = document.createElement("button");
          toggleAllBtn.type = "button";
          toggleAllBtn.style.cssText =
            "background:none;border:none;color:hsl(var(--primary));cursor:pointer;font-size:11px;padding:0;font-weight:500;";

          headerRow.append(statsText, toggleAllBtn);
          layersView.append(headerRow);

          const results = document.createElement("div");
          results.style.cssText =
            "display:flex;flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;flex-direction:column;gap:10px;padding-right:4px;padding-bottom:28px;";
          layersView.append(results);

          let datasets: any[] = [];

          statsText.textContent = "Loading Portolan STAC catalog...";
          void ensurePortolanCatalogLoaded().then((loaded) => {
            if (loaded && loaded.datasets.length > 0) {
              datasets = loaded.datasets;
            }
            renderDatasets();
          });

          const getCategoryIcon = (category: string) => {
            const key = category.trim().toLowerCase().replace(/[_-]+/g, " ");
            switch (key) {
              case "infrastructure":
              case "electric":
              case "transmission":
                return "⚡";
              case "administrative boundaries":
              case "boundaries":
                return "🗺️";
              case "environment":
              case "climate":
              case "weather":
                return "🌦️";
              case "demographics":
                return "👥";
              case "land use":
                return "🏞️";
              case "iso market indicators":
              case "market indicators":
              case "markets":
                return "📈";
              case "reference":
              case "data centers":
                return "🏢";
              case "natural gas":
              case "oil and gas":
                return "🔥";
              case "renewables":
                return "☀️";
              default:
                return "📁";
            }
          };

          const formatCompactCount = (n?: number) => {
            if (typeof n !== "number") return "";
            if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
            if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
            return String(n);
          };

          const renderDatasets = () => {
            results.replaceChildren();
            categoryChipsRow.replaceChildren();
            const q = currentSearchQuery.trim().toLowerCase();

            const allCategories = Array.from(
              new Set(
                datasets
                  .filter((d) => !d.title.includes("Stream") && !d.title.includes("Table"))
                  .map((d) => d.category || "General"),
              ),
            );

            if (allCategories.length > 1) {
              for (const chipCat of ["All", ...allCategories]) {
                const isSelected = activeCategoryFilter === chipCat;
                const chip = document.createElement("button");
                chip.type = "button";
                chip.textContent = chipCat === "All" ? "All" : `${getCategoryIcon(chipCat)} ${chipCat}`;
                chip.style.cssText =
                  "padding:3px 8px;border-radius:12px;font-size:11px;font-weight:500;white-space:nowrap;cursor:pointer;transition:all 0.12s ease;border:1px solid " +
                  (isSelected
                    ? "hsl(var(--primary));background:hsl(var(--primary));color:hsl(var(--primary-foreground));"
                    : "hsl(var(--border));background:hsl(var(--muted)/0.35);color:hsl(var(--muted-foreground));");
                chip.onclick = () => {
                  activeCategoryFilter = chipCat;
                  renderDatasets();
                };
                categoryChipsRow.append(chip);
              }
            }

            const categoriesMap = new Map<string, any[]>();
            let totalVisibleDatasets = 0;

            for (const dataset of datasets) {
              if (dataset.title.includes("Stream") || dataset.title.includes("Table")) continue;

              const category = dataset.category || "General";
              if (activeCategoryFilter !== "All" && category !== activeCategoryFilter) continue;

              const matchesSearch =
                !q ||
                dataset.title.toLowerCase().includes(q) ||
                dataset.description.toLowerCase().includes(q) ||
                category.toLowerCase().includes(q) ||
                (Array.isArray(dataset.keywords) &&
                  dataset.keywords.some((kw: string) => kw.toLowerCase().includes(q))) ||
                (dataset.formats &&
                  dataset.formats.some((f: any) => f.label.toLowerCase().includes(q)));

              if (matchesSearch) {
                if (!categoriesMap.has(category)) {
                  categoriesMap.set(category, []);
                }
                categoriesMap.get(category)!.push(dataset);
                totalVisibleDatasets++;
              }
            }

            const totalCategories = categoriesMap.size;
            statsText.textContent = q
              ? `${totalVisibleDatasets} layer${totalVisibleDatasets === 1 ? "" : "s"} in ${totalCategories} categor${totalCategories === 1 ? "y" : "ies"}`
              : `${totalVisibleDatasets} layer${totalVisibleDatasets === 1 ? "" : "s"} • Click row for preview & details`;

            const allExpanded = Array.from(categoriesMap.keys()).every((cat) =>
              expandedCategories.has(cat),
            );
            toggleAllBtn.textContent = allExpanded ? "Collapse all" : "Expand all";
            toggleAllBtn.onclick = () => {
              if (allExpanded) {
                expandedCategories.clear();
              } else {
                for (const cat of categoriesMap.keys()) expandedCategories.add(cat);
              }
              renderDatasets();
            };

            if (totalVisibleDatasets === 0) {
              const emptyState = document.createElement("div");
              emptyState.style.cssText =
                "display:flex;flex-direction:column;align-items:center;justify-content:center;padding:32px 16px;text-align:center;color:hsl(var(--muted-foreground));gap:6px;";
              emptyState.innerHTML = `<div style="font-size:24px;">🔍</div><div style="font-weight:500;">No matching layers</div><div style="font-size:11px;">Try searching for "transmission", "weather", or "census"</div>`;
              results.append(emptyState);
              return;
            }

            for (const [category, items] of categoriesMap.entries()) {
              const isExpanded =
                q || activeCategoryFilter !== "All" ? true : expandedCategories.has(category);

              const folder = document.createElement("div");
              folder.style.cssText =
                "display:flex;flex-direction:column;flex-shrink:0;border:1px solid hsl(var(--border)/0.8);border-radius:6px;background:hsl(var(--card));overflow:hidden;";

              const folderHeader = document.createElement("button");
              folderHeader.type = "button";
              folderHeader.style.cssText =
                "display:flex;align-items:center;justify-content:space-between;width:100%;flex-shrink:0;padding:7px 10px;" +
                "background:hsl(var(--muted)/0.4);border:none;border-bottom:" +
                (isExpanded ? "1px solid hsl(var(--border)/0.6);" : "none;") +
                "color:hsl(var(--foreground));cursor:pointer;text-align:left;font-size:12px;font-weight:600;gap:8px;transition:background 0.15s ease;";

              folderHeader.onmouseenter = () => {
                folderHeader.style.background = "hsl(var(--muted)/0.7)";
              };
              folderHeader.onmouseleave = () => {
                folderHeader.style.background = "hsl(var(--muted)/0.4)";
              };

              const leftHeader = document.createElement("div");
              leftHeader.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;flex:1;";

              const chevron = document.createElement("span");
              chevron.innerHTML = isExpanded
                ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`
                : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`;
              chevron.style.cssText =
                "display:inline-flex;align-items:center;justify-content:center;color:hsl(var(--muted-foreground));";

              const icon = document.createElement("span");
              icon.textContent = getCategoryIcon(category);
              icon.style.cssText = "font-size:13px;";

              const title = document.createElement("span");
              title.textContent = category;
              title.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

              leftHeader.append(chevron, icon, title);

              const countBadge = document.createElement("span");
              countBadge.textContent = String(items.length);
              countBadge.style.cssText =
                "font-size:10px;font-weight:600;color:hsl(var(--muted-foreground));background:hsl(var(--muted));padding:1px 7px;border-radius:10px;flex-shrink:0;";

              folderHeader.append(leftHeader, countBadge);

              folderHeader.onclick = () => {
                if (expandedCategories.has(category)) {
                  expandedCategories.delete(category);
                } else {
                  expandedCategories.add(category);
                }
                renderDatasets();
              };

              folder.append(folderHeader);

              if (isExpanded) {
                const itemsList = document.createElement("div");
                itemsList.style.cssText =
                  "display:flex;flex-direction:column;flex-shrink:0;divide-y:1px solid hsl(var(--border)/0.4);";

                items.forEach((dataset, idx) => {
                  const layerKey = dataset.id || dataset.title;
                  const isRowExpanded = expandedLayerIds.has(layerKey);

                  const itemContainer = document.createElement("article");
                  itemContainer.style.cssText =
                    "display:flex;flex-direction:column;flex-shrink:0;background:hsl(var(--background));" +
                    (idx > 0 ? "border-top:1px solid hsl(var(--border)/0.45);" : "");

                  const compactRow = document.createElement("div");
                  compactRow.style.cssText =
                    "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;cursor:pointer;transition:background 0.12s ease;";
                  compactRow.onmouseenter = () => {
                    compactRow.style.background = "hsl(var(--muted)/0.25)";
                  };
                  compactRow.onmouseleave = () => {
                    compactRow.style.background = "transparent";
                  };

                  const rowLeft = document.createElement("div");
                  rowLeft.style.cssText = "display:flex;align-items:center;gap:8px;min-width:0;flex:1;";

                  const miniThumb = document.createElement("div");
                  miniThumb.style.cssText =
                    "width:28px;height:28px;border-radius:4px;overflow:hidden;border:1px solid hsl(var(--border)/0.7);" +
                    "background:hsl(var(--muted)/0.4);display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:11px;color:hsl(var(--muted-foreground));";
                  if (dataset.thumbnailUrl) {
                    const img = document.createElement("img");
                    img.src = dataset.thumbnailUrl;
                    img.alt = "";
                    img.loading = "lazy";
                    img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;";
                    img.onerror = () => {
                      miniThumb.textContent = "🗺️";
                    };
                    miniThumb.append(img);
                  } else {
                    miniThumb.textContent = "🗺️";
                  }

                  const titleBlock = document.createElement("div");
                  titleBlock.style.cssText =
                    "display:flex;align-items:center;gap:5px;min-width:0;flex:1;";

                  const cardTitle = document.createElement("span");
                  cardTitle.textContent = dataset.title;
                  cardTitle.title = dataset.title;
                  cardTitle.style.cssText =
                    "font-size:12px;font-weight:600;color:hsl(var(--foreground));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
                  titleBlock.append(cardTitle);

                  const countStr = formatCompactCount(dataset.featureCount);
                  if (countStr) {
                    const featBadge = document.createElement("span");
                    featBadge.textContent = countStr;
                    featBadge.title = `${dataset.featureCount?.toLocaleString()} features`;
                    featBadge.style.cssText =
                      "font-size:9px;font-weight:500;color:hsl(var(--muted-foreground));background:hsl(var(--muted)/0.7);padding:1px 5px;border-radius:4px;flex-shrink:0;";
                    titleBlock.append(featBadge);
                  }

                  rowLeft.append(miniThumb, titleBlock);

                  const rowRight = document.createElement("div");
                  rowRight.style.cssText = "display:flex;align-items:center;gap:4px;flex-shrink:0;";

                  let isFirst = true;
                  for (const format of dataset.formats) {
                    const shortLabel =
                      format.label === "Vector Tiles"
                        ? "+ Tiles"
                        : format.label === "GeoParquet"
                          ? "+ Parquet"
                          : `+ ${format.label}`;

                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.textContent = shortLabel;
                    btn.title = `Add ${dataset.title} (${format.label})`;
                    btn.style.cssText =
                      (isFirst
                        ? "background:hsl(var(--primary));color:hsl(var(--primary-foreground));border:1px solid hsl(var(--primary));"
                        : "background:hsl(var(--secondary));color:hsl(var(--secondary-foreground));border:1px solid hsl(var(--border));") +
                      "padding:3px 7px;border-radius:4px;cursor:pointer;font-size:10px;font-weight:600;line-height:1.2;white-space:nowrap;";

                    btn.addEventListener("click", async (ev) => {
                      ev.stopPropagation();
                      const originalText = btn.textContent;
                      btn.textContent = "...";
                      btn.disabled = true;
                      btn.style.opacity = "0.7";

                      try {
                        await addCatalogDatasetFormatToMap(api, dataset, format);
                      } catch (e) {
                        console.error("[Hitachi Plugin] Failed to load layer", e);
                        alert("Failed to load layer. Check console.");
                      } finally {
                        btn.textContent = originalText;
                        btn.disabled = false;
                        btn.style.opacity = "1";
                      }
                    });

                    rowRight.append(btn);
                    isFirst = false;
                  }

                  const infoCaret = document.createElement("span");
                  infoCaret.textContent = isRowExpanded ? "▴" : "▾";
                  infoCaret.title = isRowExpanded ? "Hide layer details" : "Show preview & metadata";
                  infoCaret.style.cssText =
                    "font-size:10px;color:hsl(var(--muted-foreground));padding:0 2px;user-select:none;";
                  rowRight.append(infoCaret);

                  compactRow.onclick = () => {
                    if (expandedLayerIds.has(layerKey)) {
                      expandedLayerIds.delete(layerKey);
                    } else {
                      expandedLayerIds.add(layerKey);
                    }
                    renderDatasets();
                  };

                  compactRow.append(rowLeft, rowRight);
                  itemContainer.append(compactRow);

                  if (isRowExpanded) {
                    const drawer = document.createElement("div");
                    drawer.style.cssText =
                      "display:flex;gap:10px;padding:6px 10px 10px 10px;background:hsl(var(--muted)/0.18);border-top:1px dashed hsl(var(--border)/0.5);align-items:flex-start;";

                    if (dataset.thumbnailUrl) {
                      const previewLink = document.createElement("a");
                      previewLink.href = dataset.thumbnailUrl;
                      previewLink.target = "_blank";
                      previewLink.rel = "noopener noreferrer";
                      previewLink.title = "Click to view full thumbnail";
                      previewLink.style.cssText =
                        "width:96px;height:64px;border-radius:4px;overflow:hidden;border:1px solid hsl(var(--border)/0.7);background:hsl(var(--muted)/0.4);flex-shrink:0;display:block;";
                      const previewImg = document.createElement("img");
                      previewImg.src = dataset.thumbnailUrl;
                      previewImg.alt = `${dataset.title} preview`;
                      previewImg.loading = "lazy";
                      previewImg.style.cssText =
                        "width:100%;height:100%;object-fit:cover;display:block;";
                      previewImg.onerror = () => {
                        previewLink.style.display = "none";
                      };
                      previewLink.append(previewImg);
                      drawer.append(previewLink);
                    }

                    const metaCol = document.createElement("div");
                    metaCol.style.cssText =
                      "display:flex;flex-direction:column;gap:5px;min-width:0;flex:1;";

                    const desc = document.createElement("p");
                    desc.textContent = dataset.description || "No description provided.";
                    desc.style.cssText =
                      "margin:0;font-size:11px;color:hsl(var(--muted-foreground));line-height:1.35;";
                    metaCol.append(desc);

                    const metaTags = document.createElement("div");
                    metaTags.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";
                    const pillTexts = [
                      dataset.geometryType,
                      dataset.featureCount != null
                        ? `${dataset.featureCount.toLocaleString()} rows`
                        : undefined,
                      dataset.zoomRange,
                      dataset.fieldCount ? `${dataset.fieldCount} cols` : undefined,
                    ].filter(Boolean) as string[];

                    for (const text of pillTexts) {
                      const tag = document.createElement("span");
                      tag.textContent = text;
                      tag.style.cssText =
                        "font-size:9.5px;color:hsl(var(--foreground)/0.8);background:hsl(var(--muted));padding:1px 6px;border-radius:4px;border:1px solid hsl(var(--border)/0.6);";
                      metaTags.append(tag);
                    }
                    if (pillTexts.length > 0) {
                      metaCol.append(metaTags);
                    }

                    if (Array.isArray(dataset.styles) && dataset.styles.length > 1) {
                      const styleRow = document.createElement("div");
                      styleRow.style.cssText =
                        "display:flex;align-items:center;gap:6px;margin-top:3px;";

                      const styleLbl = document.createElement("span");
                      styleLbl.textContent = "Style:";
                      styleLbl.style.cssText =
                        "font-size:10.5px;font-weight:600;color:hsl(var(--muted-foreground));flex-shrink:0;";

                      const styleSelect = document.createElement("select");
                      styleSelect.style.cssText =
                        "flex:1;min-width:0;padding:3px 6px;border-radius:4px;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));font-size:11px;cursor:pointer;";

                      for (const v of dataset.styles) {
                        const opt = document.createElement("option");
                        opt.value = v.id;
                        opt.textContent = v.title;
                        if (v.id === (dataset.activeStyleId || "default")) {
                          opt.selected = true;
                        }
                        styleSelect.append(opt);
                      }

                      styleSelect.addEventListener("click", (ev) => ev.stopPropagation());
                      styleSelect.addEventListener("change", (ev) => {
                        ev.stopPropagation();
                        selectCatalogDatasetStyle(api, dataset, styleSelect.value);
                      });

                      styleRow.append(styleLbl, styleSelect);
                      metaCol.append(styleRow);
                    }

                    drawer.append(metaCol);
                    itemContainer.append(drawer);
                  }

                  itemsList.append(itemContainer);
                });

                folder.append(itemsList);
              }

              results.append(folder);
            }
          };

          searchInput.addEventListener("input", (e) => {
            currentSearchQuery = (e.target as HTMLInputElement).value;
            clearBtn.style.display = currentSearchQuery ? "block" : "none";
            renderDatasets();
          });

          clearBtn.addEventListener("click", () => {
            currentSearchQuery = "";
            searchInput.value = "";
            clearBtn.style.display = "none";
            searchInput.focus();
            renderDatasets();
          });

          // -----------------------------------------------------------------
          // TAB 2: Private GCS Saved Maps UI (`/api/maps`)
          // -----------------------------------------------------------------
          const saveCard = document.createElement("div");
          saveCard.style.cssText =
            "display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid hsl(var(--border));border-radius:6px;background:hsl(var(--card));flex-shrink:0;";

          const saveTitle = document.createElement("div");
          saveTitle.textContent = "Save Current Map to GCS";
          saveTitle.style.cssText = "font-size:12px;font-weight:600;color:hsl(var(--foreground));";

          const saveRow = document.createElement("div");
          saveRow.style.cssText = "display:flex;gap:6px;align-items:center;";

          const mapNameInput = document.createElement("input");
          mapNameInput.type = "text";
          mapNameInput.placeholder = "Map name (e.g. ERCOT 500kV Study)";
          mapNameInput.style.cssText =
            "flex:1;min-width:0;padding:6px 10px;border:1px solid hsl(var(--border));border-radius:5px;background:hsl(var(--background));color:hsl(var(--foreground));font-size:12px;outline:none;";

          const saveMapBtn = document.createElement("button");
          saveMapBtn.type = "button";
          saveMapBtn.textContent = "Save & Copy Link";
          saveMapBtn.style.cssText = PRIMARY_BUTTON_STYLE + "white-space:nowrap;padding:6px 10px;";

          saveRow.append(mapNameInput, saveMapBtn);

          const saveStatus = document.createElement("div");
          saveStatus.style.cssText = "font-size:11px;color:hsl(var(--muted-foreground));display:none;word-break:break-all;";

          saveCard.append(saveTitle, saveRow, saveStatus);
          savedMapsView.append(saveCard);

          const mapsListHeader = document.createElement("div");
          mapsListHeader.style.cssText =
            "display:flex;justify-content:space-between;align-items:center;padding:0 2px;font-size:11px;color:hsl(var(--muted-foreground));flex-shrink:0;";
          const mapsListCount = document.createElement("span");
          mapsListCount.textContent = "Private GCS Maps";
          const refreshMapsBtn = document.createElement("button");
          refreshMapsBtn.type = "button";
          refreshMapsBtn.textContent = "↻ Refresh";
          refreshMapsBtn.style.cssText =
            "background:none;border:none;color:hsl(var(--primary));cursor:pointer;font-size:11px;font-weight:500;padding:0;";
          mapsListHeader.append(mapsListCount, refreshMapsBtn);
          savedMapsView.append(mapsListHeader);

          const mapsList = document.createElement("div");
          mapsList.style.cssText =
            "display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-height:0;overflow-y:auto;padding-right:4px;padding-bottom:24px;";
          savedMapsView.append(mapsList);

          const loadSavedMapsList = async () => {
            mapsListCount.textContent = "Loading saved maps from GCS...";
            try {
              const res = await fetchHitachiSidecar("/api/maps");
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              const data = await res.json();
              const maps: any[] = Array.isArray(data?.maps) ? data.maps : [];
              mapsListCount.textContent = `${maps.length} saved map${maps.length === 1 ? "" : "s"} in GCS`;
              mapsList.replaceChildren();

              if (maps.length === 0) {
                const empty = document.createElement("div");
                empty.style.cssText =
                  "padding:24px 12px;text-align:center;color:hsl(var(--muted-foreground));font-size:11.5px;";
                empty.textContent = "No maps saved yet. Save your current map above to share a private IAP link.";
                mapsList.append(empty);
                return;
              }

              for (const item of maps) {
                const card = document.createElement("div");
                card.style.cssText =
                  "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid hsl(var(--border)/0.8);border-radius:6px;background:hsl(var(--card));";

                const info = document.createElement("div");
                info.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;";

                const mTitle = document.createElement("div");
                mTitle.textContent = item.name || item.slug;
                mTitle.style.cssText =
                  "font-size:12px;font-weight:600;color:hsl(var(--foreground));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

                const dateStr = item.updatedAt
                  ? new Date(item.updatedAt).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })
                  : "";
                const subParts = [
                  item.author && item.author !== "unknown" ? item.author : null,
                  item.layerCount != null ? `${item.layerCount} layers` : null,
                  dateStr || null,
                ].filter(Boolean);

                const mSub = document.createElement("div");
                mSub.textContent = subParts.join(" • ");
                mSub.style.cssText =
                  "font-size:10px;color:hsl(var(--muted-foreground));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

                info.append(mTitle, mSub);

                const actions = document.createElement("div");
                actions.style.cssText = "display:flex;align-items:center;gap:4px;flex-shrink:0;";

                const openBtn = document.createElement("button");
                openBtn.type = "button";
                openBtn.textContent = "Open";
                openBtn.style.cssText =
                  "padding:3px 8px;font-size:10.5px;font-weight:600;border-radius:4px;cursor:pointer;background:hsl(var(--primary));color:hsl(var(--primary-foreground));border:1px solid hsl(var(--primary));";
                openBtn.onclick = async () => {
                  const prev = openBtn.textContent;
                  openBtn.textContent = "...";
                  openBtn.disabled = true;
                  try {
                    installHitachiCloudSigner();
                    const projectUrl = resolveProjectJsonFetchUrl(item.slug);
                    if (typeof api.openProjectFromUrl === "function") {
                      await api.openProjectFromUrl(projectUrl);
                    } else {
                      window.location.href = buildMapShareUrl(item.slug);
                    }
                  } catch (err) {
                    console.error("[Hitachi Plugin] Failed to open map", err);
                    const detail = err instanceof Error ? err.message : String(err);
                    alert(`Failed to open saved map "${item.name || item.slug}": ${detail}`);
                  } finally {
                    openBtn.textContent = prev;
                    openBtn.disabled = false;
                  }
                };

                const copyBtn = document.createElement("button");
                copyBtn.type = "button";
                copyBtn.textContent = "🔗 Link";
                copyBtn.title = "Copy private share link to clipboard";
                copyBtn.style.cssText =
                  "padding:3px 7px;font-size:10.5px;font-weight:500;border-radius:4px;cursor:pointer;background:hsl(var(--secondary));color:hsl(var(--secondary-foreground));border:1px solid hsl(var(--border));";
                copyBtn.onclick = async () => {
                  const shareUrl = buildMapShareUrl(item.slug);
                  try {
                    await navigator.clipboard.writeText(shareUrl);
                    copyBtn.textContent = "✓ Copied";
                    setTimeout(() => {
                      copyBtn.textContent = "🔗 Link";
                    }, 1600);
                  } catch {
                    prompt("Copy private map link:", shareUrl);
                  }
                };

                const delBtn = document.createElement("button");
                delBtn.type = "button";
                delBtn.textContent = "✕";
                delBtn.title = "Delete saved map from GCS";
                delBtn.style.cssText =
                  "padding:3px 6px;font-size:10px;border-radius:4px;cursor:pointer;background:transparent;color:hsl(var(--muted-foreground));border:1px solid transparent;";
                delBtn.onclick = async () => {
                  if (!confirm(`Delete saved map "${item.name || item.slug}" from GCS?`)) return;
                  try {
                    const delRes = await fetchHitachiSidecar(`/api/maps/${encodeURIComponent(item.slug)}`, {
                      method: "DELETE",
                    });
                    if (delRes.ok) {
                      void loadSavedMapsList();
                    }
                  } catch (err) {
                    console.error("[Hitachi Plugin] Failed to delete map", err);
                  }
                };

                actions.append(openBtn, copyBtn, delBtn);
                card.append(info, actions);
                mapsList.append(card);
              }
            } catch (err) {
              mapsListCount.textContent = "Could not connect to /api/maps";
              console.warn("[Hitachi Plugin] Saved maps list error:", err);
            }
          };

          saveMapBtn.onclick = async () => {
            const state = useAppStore.getState();
            const rawTitle =
              mapNameInput.value.trim() ||
              (state.projectName && state.projectName !== "Untitled Project" ? state.projectName : "");
            if (!rawTitle) {
              mapNameInput.focus();
              saveStatus.style.display = "block";
              saveStatus.style.color = "hsl(var(--destructive))";
              saveStatus.textContent = "Enter a name for the map first.";
              return;
            }
            const slug = slugifyMapName(rawTitle);
            if (!slug) {
              saveStatus.style.display = "block";
              saveStatus.style.color = "hsl(var(--destructive))";
              saveStatus.textContent = "Map name must contain letters or numbers.";
              return;
            }

            const prevLabel = saveMapBtn.textContent;
            saveMapBtn.textContent = "Saving...";
            saveMapBtn.disabled = true;
            try {
              const snapshot =
                typeof api.getProjectSnapshot === "function"
                  ? api.getProjectSnapshot()
                  : projectFromStore(state as any);
              const namedProject = { ...snapshot, name: rawTitle };
              const jsonBody = serializeProject(namedProject);

              const res = await fetchHitachiSidecar(`/api/maps/${encodeURIComponent(slug)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: jsonBody,
              });
              if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData?.detail || `HTTP ${res.status}`);
              }

              const shareUrl = buildMapShareUrl(slug);
              let copied = false;
              try {
                await navigator.clipboard.writeText(shareUrl);
                copied = true;
              } catch {
                // Clipboard may be blocked outside user gesture in some contexts
              }

              saveStatus.style.display = "block";
              saveStatus.style.color = "hsl(var(--primary))";
              saveStatus.textContent = copied
                ? `✓ Saved "${rawTitle}" & copied private link to clipboard!`
                : `✓ Saved! Share link: ${shareUrl}`;
              mapNameInput.value = "";
              void loadSavedMapsList();
            } catch (err) {
              saveStatus.style.display = "block";
              saveStatus.style.color = "hsl(var(--destructive))";
              saveStatus.textContent = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
            } finally {
              saveMapBtn.textContent = prevLabel;
              saveMapBtn.disabled = false;
            }
          };

          refreshMapsBtn.onclick = () => {
            void loadSavedMapsList();
          };

          const updateActiveTab = (tab: "layers" | "maps") => {
            activePanelTab = tab;
            styleTabBtn(layersTabBtn, tab === "layers");
            styleTabBtn(mapsTabBtn, tab === "maps");
            layersView.style.display = tab === "layers" ? "flex" : "none";
            savedMapsView.style.display = tab === "maps" ? "flex" : "none";
            if (tab === "maps") {
              const currName = useAppStore.getState().projectName;
              if (!mapNameInput.value && currName && currName !== "Untitled Project") {
                mapNameInput.value = currName;
              }
              void loadSavedMapsList();
            }
          };

          layersTabBtn.onclick = () => updateActiveTab("layers");
          mapsTabBtn.onclick = () => updateActiveTab("maps");

          updateActiveTab(activePanelTab);
          renderDatasets();
          container.append(panel);

          return () => {
            container.replaceChildren();
          };
        },
      });

      api.openRightPanel?.("hitachi-energy-layers");
    } else {
      api.openRightPanel?.("hitachi-energy-layers");
    }
  },

  deactivate(api) {
    api.closeRightPanel?.("hitachi-energy-layers");
    if (unregisterPanel) {
      unregisterPanel();
      unregisterPanel = null;
    }
    // Keep `unregisterAssistantTools` and `unregisterLabelSync` active when the user
    // closes or switches away from the Hitachi right panel (e.g. to open the AI Assistant
    // or Layer Style dock) so AI tools and PMTiles labels continue working seamlessly!
  },
};
