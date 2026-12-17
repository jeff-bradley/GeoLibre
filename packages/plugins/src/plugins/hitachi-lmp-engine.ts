/**
 * Hitachi Energy Real-Time LMP Data Engine
 *
 * Clean 2-projection historical Parquet architecture on GCS (`shlmp_prices/`):
 * 1. Map Frames (Daily):
 *    `shlmp_prices/by_time/date=YYYY-MM-DD/prices.parquet`
 *    Sorted by `(INTERVAL_UTC, ISONAME, PRICENODEID)`, 288 row groups/day (~80k
 *    rows = 1 per 5-min slice). Cached Parquet footer covers ALL 288 steps of a
 *    day — scrubbing across hours makes 1 single Range GET (~400-600 KiB).
 * 2. Node History & Monthly SQL (Monthly per ISO):
 *    `shlmp_prices/by_node/month=YYYY-MM/iso=<ISO>/prices.parquet`
 *    Sorted by `(PRICENODEID, MARKETTYPE, GMTDATETIME)`, `ROW_GROUP_SIZE 150000`.
 *    1 file serves 1d, 7d, and full-month node charts (~500 KiB, 1-2 row groups).
 * 3. Discovery Manifest:
 *    `shlmp_prices/manifest.json` -> `{ min_utc, max_utc, isos }`
 */

import type { Feature, FeatureCollection, Point } from "geojson";
import { resolveReadableUrl } from "@geolibre/core";
import {
  asyncBufferFromUrl,
  parquetMetadataAsync,
  parquetRead,
  type AsyncBuffer,
  type FileMetaData,
} from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { HITACHI_BUCKET } from "./gcs-protocol";

export const LMP_NODES_URI = `s3://${HITACHI_BUCKET}/catalog/infrastructure/lmp_points/lmp_points.parquet`;
export const LMP_MANIFEST_URI = `s3://${HITACHI_BUCKET}/shlmp_prices/manifest.json`;

export const DEFAULT_MIN_UTC = "2026-12-01T00:00:00Z";
export const DEFAULT_MAX_UTC = "2026-12-16T17:55:00Z";

export const LMP_ISOS = [
  "ALL",
  "ERCOT",
  "PJM",
  "MISO",
  "CAISO",
  "SPP",
  "NYISO",
  "NEISO",
] as const;
export type LmpIsoFilter = (typeof LMP_ISOS)[number];

export type LmpMarketFilter = "RT5" | "RT15" | "ALL";
export type LmpMetric = "lmp" | "congestion" | "loss";
export type LmpColorScaleMode = "fixed" | "dynamic";
export type LmpChartWindow = "1d" | "7d" | "month";

export interface LmpManifest {
  minUtc: string;
  maxUtc: string;
  isos: string[];
}

export interface LmpNodeMeta {
  id: number;
  name: string;
  nodeType: string;
  isoName: string;
  state: string;
  lon: number;
  lat: number;
}

export interface LmpPriceRow {
  priceNodeId: number;
  isoName: string;
  marketType: string;
  gmtMs: number;
  lmp: number;
  loss: number;
  congestion: number;
}

export interface ParquetLoadTiming {
  uri: string;
  bytes: number;
  requests: number;
  fetchAndParseMs: number;
  rowCount: number;
  fromCache: boolean;
}

export interface LmpPriceDataset {
  key: string;
  rows: LmpPriceRow[];
  isos: string[];
  minGmtMs: number;
  maxGmtMs: number;
  timing: ParquetLoadTiming;
}

export interface LmpSnapshotStats {
  matchedNodes: number;
  totalPriceRows: number;
  minVal: number;
  p05Val: number;
  medianVal: number;
  meanVal: number;
  p95Val: number;
  maxVal: number;
  negativeCount: number;
  spikeCount: number;
  joinMs: number;
  bounds: [number, number, number, number] | null;
}

export interface LmpBinarySnapshot {
  count: number;
  positions: Float32Array;
  values: Float32Array;
  nodeIds: Int32Array;
  rows: LmpPriceRow[];
  stats: LmpSnapshotStats;
  datasetTiming: ParquetLoadTiming;
  nodesTiming: ParquetLoadTiming;
}

export interface LmpTimeSeriesPoint {
  gmtMs: number;
  marketType: string;
  lmp: number;
  congestion: number;
  loss: number;
}

export interface LmpNodeSeriesResult {
  priceNodeId: number;
  isoName: string;
  monthStr: string;
  window: LmpChartWindow;
  points: LmpTimeSeriesPoint[];
  totalBytes: number;
  requests: number;
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// In-memory caches (manifest + slices + Parquet footers)
// ---------------------------------------------------------------------------

interface CachedParquetFooter {
  signedUrl: string;
  byteLength: number;
  metadata: FileMetaData;
  expiresAt: number;
}

const FOOTER_CACHE_TTL_MS = 45 * 60 * 1000;
const MAX_FOOTER_CACHE_ENTRIES = 32;
const footerCache = new Map<string, CachedParquetFooter>();

let manifestCache: LmpManifest | null = null;
let cachedTimelineDates: Date[] | null = null;

let nodesCache: Map<number, LmpNodeMeta> | null = null;
let nodesTimingCache: ParquetLoadTiming | null = null;
let nodesInFlight: Promise<{ nodes: Map<number, LmpNodeMeta>; timing: ParquetLoadTiming }> | null =
  null;

const MAX_SLICE_CACHE_ENTRIES = 64;
const priceDatasetCache = new Map<string, LmpPriceDataset>();
const priceInFlight = new Map<string, Promise<LmpPriceDataset>>();

export function clearLmpCaches(): void {
  priceDatasetCache.clear();
  priceInFlight.clear();
  footerCache.clear();
}

export function buildDailyByTimeUri(dateStr: string): string {
  return `s3://${HITACHI_BUCKET}/shlmp_prices/by_time/date=${dateStr}/prices.parquet`;
}

export function buildMonthlyByNodeUri(monthStr: string, isoName: string): string {
  const normalizedIso = isoName.toUpperCase() === "ISONE" ? "NEISO" : isoName.toUpperCase();
  return `s3://${HITACHI_BUCKET}/shlmp_prices/by_node/month=${monthStr}/iso=${normalizedIso}/prices.parquet`;
}

function sliceCacheKey(dateStr: string, hour: number, minute: number): string {
  const hh = String(Math.max(0, Math.min(23, Math.floor(hour)))).padStart(2, "0");
  const mm = String(Math.floor(Math.max(0, Math.min(55, minute)) / 5) * 5).padStart(2, "0");
  return `slice:${dateStr}:${hh}:${mm}`;
}

export function hasCachedFiveMinSlice(dateStr: string, hour: number, minute: number): boolean {
  return priceDatasetCache.has(sliceCacheKey(dateStr, hour, minute));
}

export async function loadLmpManifest(): Promise<LmpManifest> {
  if (manifestCache) return manifestCache;
  try {
    const signedUrl = await resolveReadableUrl(LMP_MANIFEST_URI);
    const res = await fetch(signedUrl);
    if (res.ok) {
      const json = (await res.json()) as Record<string, unknown>;
      const minUtc = typeof json.min_utc === "string" ? json.min_utc : DEFAULT_MIN_UTC;
      const maxUtc = typeof json.max_utc === "string" ? json.max_utc : DEFAULT_MAX_UTC;
      const isos = Array.isArray(json.isos)
        ? json.isos.map((s) => String(s))
        : ["CAISO", "ERCOT", "MISO", "NEISO", "NYISO", "PJM", "SPP"];
      manifestCache = { minUtc, maxUtc, isos };
      cachedTimelineDates = null;
      return manifestCache;
    }
  } catch {
    // Fall back to default window if manifest isn't published yet
  }
  manifestCache = {
    minUtc: DEFAULT_MIN_UTC,
    maxUtc: DEFAULT_MAX_UTC,
    isos: ["CAISO", "ERCOT", "MISO", "NEISO", "NYISO", "PJM", "SPP"],
  };
  return manifestCache;
}

export function getLmpHistoryTimelineDates(): Date[] {
  if (cachedTimelineDates) return cachedTimelineDates;
  const minIso = manifestCache?.minUtc ?? DEFAULT_MIN_UTC;
  const maxIso = manifestCache?.maxUtc ?? DEFAULT_MAX_UTC;
  const startMs = Date.parse(minIso);
  const endMs = Date.parse(maxIso);
  const stepMs = 5 * 60 * 1000;
  const dates: Date[] = [];
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
    for (let ms = startMs; ms <= endMs; ms += stepMs) {
      dates.push(new Date(ms));
    }
  }
  cachedTimelineDates = dates;
  return dates;
}

function toTimestampMs(val: unknown): number {
  if (val instanceof Date) return val.getTime();
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (typeof val === "bigint") {
    const num = Number(val);
    if (num > 1e14) return Math.floor(num / 1000);
    return num;
  }
  if (typeof val === "string") {
    const parsed = Date.parse(val.endsWith("Z") ? val : `${val}Z`);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Cached Footer + Metered Range AsyncBuffer + Row-Group Pruning
// ---------------------------------------------------------------------------

function createMeteredRangeBuffer(
  signedUrl: string,
  byteLength: number,
  uriLabel: string,
  meter: { bytes: number; requests: number },
  signal?: AbortSignal,
): AsyncBuffer {
  return {
    byteLength,
    async slice(start: number, end?: number): Promise<ArrayBuffer> {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      meter.requests++;
      const rangeEnd = (end ?? byteLength) - 1;
      const res = await fetch(signedUrl, {
        headers: { Range: `bytes=${start}-${rangeEnd}` },
        signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} loading ${uriLabel}`);
      }
      const buf = await res.arrayBuffer();
      meter.bytes += buf.byteLength;
      return buf;
    },
  };
}

async function getFooterAndBuffer(
  s3Uri: string,
  meter: { bytes: number; requests: number },
  signal?: AbortSignal,
): Promise<{ file: AsyncBuffer; metadata: FileMetaData }> {
  const uriLabel = s3Uri.split("/").slice(-3).join("/");
  const now = Date.now();
  const cached = footerCache.get(s3Uri);
  if (cached && cached.expiresAt > now) {
    footerCache.delete(s3Uri);
    footerCache.set(s3Uri, cached);
    return {
      file: createMeteredRangeBuffer(cached.signedUrl, cached.byteLength, uriLabel, meter, signal),
      metadata: cached.metadata,
    };
  }

  const signedUrl = await resolveReadableUrl(s3Uri);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const meteredFetch: typeof fetch = async (input, init) => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    meter.requests++;
    const res = await fetch(input, { ...init, signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading ${uriLabel}`);
    }
    const cl = Number(res.headers.get("content-length") ?? 0);
    if (Number.isFinite(cl) && cl > 0) meter.bytes += cl;
    return res;
  };

  const initBuf = await asyncBufferFromUrl({ url: signedUrl, fetch: meteredFetch });
  const metadata = await parquetMetadataAsync(initBuf);

  const entry: CachedParquetFooter = {
    signedUrl,
    byteLength: initBuf.byteLength,
    metadata,
    expiresAt: Date.now() + FOOTER_CACHE_TTL_MS,
  };
  footerCache.set(s3Uri, entry);
  if (footerCache.size > MAX_FOOTER_CACHE_ENTRIES) {
    const oldest = footerCache.keys().next().value;
    if (oldest) footerCache.delete(oldest);
  }

  return {
    file: createMeteredRangeBuffer(signedUrl, initBuf.byteLength, uriLabel, meter, signal),
    metadata,
  };
}

function findMatchingRowGroupRanges(
  metadata: FileMetaData,
  columnName: string,
  targetNum: number,
  isTimestamp: boolean,
): Array<{ rowStart: number; rowEnd: number }> {
  const ranges: Array<{ rowStart: number; rowEnd: number }> = [];
  let rowOffset = 0;

  for (let i = 0; i < metadata.row_groups.length; i++) {
    const rg = metadata.row_groups[i]!;
    const numRows = Number(rg.num_rows);
    const rgStart = rowOffset;
    const rgEnd = rowOffset + numRows;
    rowOffset = rgEnd;

    const colChunk = rg.columns.find((c) => {
      const p = c.meta_data?.path_in_schema;
      return Array.isArray(p) && p[p.length - 1] === columnName;
    });
    const stats = colChunk?.meta_data?.statistics;
    const rawMin = stats?.min_value ?? stats?.min;
    const rawMax = stats?.max_value ?? stats?.max;

    if (rawMin == null || rawMax == null) {
      ranges.push({ rowStart: rgStart, rowEnd: rgEnd });
      continue;
    }

    const minVal = isTimestamp ? toTimestampMs(rawMin) : Number(rawMin);
    const maxVal = isTimestamp ? toTimestampMs(rawMax) : Number(rawMax);
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
      ranges.push({ rowStart: rgStart, rowEnd: rgEnd });
      continue;
    }

    if (targetNum >= minVal && targetNum <= maxVal) {
      const prev = ranges[ranges.length - 1];
      if (prev && prev.rowEnd === rgStart) {
        prev.rowEnd = rgEnd;
      } else {
        ranges.push({ rowStart: rgStart, rowEnd: rgEnd });
      }
    }
  }

  return ranges;
}

async function readParquetColumnarRanges(opts: {
  s3Uri: string;
  columns: string[];
  prune?: { columnName: string; targetNum: number; isTimestamp: boolean };
  signal?: AbortSignal;
}): Promise<{
  rows: unknown[][];
  bytes: number;
  requests: number;
  fetchAndParseMs: number;
}> {
  const t0 = performance.now();
  const meter = { bytes: 0, requests: 0 };
  const { file, metadata } = await getFooterAndBuffer(opts.s3Uri, meter, opts.signal);

  const ranges = opts.prune
    ? findMatchingRowGroupRanges(
        metadata,
        opts.prune.columnName,
        opts.prune.targetNum,
        opts.prune.isTimestamp,
      )
    : [{ rowStart: 0, rowEnd: Number(metadata.num_rows) }];

  const allRows: unknown[][] = [];
  for (const r of ranges) {
    if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    await parquetRead({
      file,
      metadata,
      compressors,
      columns: opts.columns,
      rowStart: r.rowStart,
      rowEnd: r.rowEnd,
      onComplete: (chunkRows) => {
        for (let i = 0; i < chunkRows.length; i++) {
          allRows.push(chunkRows[i]!);
        }
      },
    });
  }

  return {
    rows: allRows,
    bytes: meter.bytes,
    requests: meter.requests,
    fetchAndParseMs: Math.round(performance.now() - t0),
  };
}

// ---------------------------------------------------------------------------
// Load LMP Node Geometries (once per session, columnar)
// ---------------------------------------------------------------------------

export async function loadLmpNodes(): Promise<{
  nodes: Map<number, LmpNodeMeta>;
  timing: ParquetLoadTiming;
}> {
  if (nodesCache && nodesTimingCache) {
    return {
      nodes: nodesCache,
      timing: { ...nodesTimingCache, fromCache: true, fetchAndParseMs: 0, requests: 0 },
    };
  }
  if (nodesInFlight) return nodesInFlight;

  nodesInFlight = (async () => {
    const { rows, bytes, requests, fetchAndParseMs } = await readParquetColumnarRanges({
      s3Uri: LMP_NODES_URI,
      columns: ["price_node_id", "price_node_name", "node_type", "iso_name", "state", "bbox"],
    });

    const map = new Map<number, LmpNodeMeta>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const id = Number(r[0]);
      if (!Number.isFinite(id)) continue;
      const bbox = r[5] as { xmin?: number; ymin?: number } | null | undefined;
      const lon = Number(bbox?.xmin);
      const lat = Number(bbox?.ymin);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      map.set(id, {
        id,
        name: String(r[1] ?? `Node ${id}`),
        nodeType: String(r[2] ?? ""),
        isoName: String(r[3] ?? ""),
        state: String(r[4] ?? ""),
        lon,
        lat,
      });
    }

    const timing: ParquetLoadTiming = {
      uri: LMP_NODES_URI,
      bytes,
      requests,
      fetchAndParseMs,
      rowCount: map.size,
      fromCache: false,
    };
    nodesCache = map;
    nodesTimingCache = timing;
    return { nodes: map, timing };
  })();

  try {
    return await nodesInFlight;
  } finally {
    nodesInFlight = null;
  }
}

// ---------------------------------------------------------------------------
// Load 5-Min Historical Slice from Daily `by_time/date=YYYY-MM-DD/prices.parquet`
// ---------------------------------------------------------------------------

function storeDatasetInCache(key: string, dataset: LmpPriceDataset): void {
  priceDatasetCache.set(key, dataset);
  if (priceDatasetCache.size > MAX_SLICE_CACHE_ENTRIES) {
    const oldestKey = priceDatasetCache.keys().next().value;
    if (oldestKey) priceDatasetCache.delete(oldestKey);
  }
}

export async function loadFiveMinSlice(
  dateStr: string,
  hour: number,
  minute: number,
  signal?: AbortSignal,
): Promise<LmpPriceDataset> {
  const key = sliceCacheKey(dateStr, hour, minute);
  const cached = priceDatasetCache.get(key);
  if (cached) {
    priceDatasetCache.delete(key);
    priceDatasetCache.set(key, cached);
    return {
      ...cached,
      timing: { ...cached.timing, fromCache: true, fetchAndParseMs: 0, requests: 0 },
    };
  }

  const existing = priceInFlight.get(key);
  if (existing) return existing;

  const hh = String(Math.max(0, Math.min(23, Math.floor(hour)))).padStart(2, "0");
  const mm = String(Math.floor(Math.max(0, Math.min(55, minute)) / 5) * 5).padStart(2, "0");
  const s3Uri = buildDailyByTimeUri(dateStr);
  const targetMs = Date.parse(`${dateStr}T${hh}:${mm}:00Z`);

  const task = (async () => {
    const { rows: rawRows, bytes, requests, fetchAndParseMs } = await readParquetColumnarRanges({
      s3Uri,
      columns: [
        "PRICENODEID",
        "ISONAME",
        "MARKETTYPE",
        "INTERVAL_UTC",
        "GMTDATETIME",
        "LMP",
        "LOSS",
        "CONGESTION",
      ],
      prune: { columnName: "INTERVAL_UTC", targetNum: targetMs, isTimestamp: true },
      signal,
    });

    const rows: LmpPriceRow[] = [];
    const isoSet = new Set<string>();
    let minGmtMs = Infinity;
    let maxGmtMs = -Infinity;

    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i]!;
      if (toTimestampMs(r[3]) !== targetMs) continue;
      const priceNodeId = Number(r[0]);
      if (!Number.isFinite(priceNodeId)) continue;
      const gmtMs = toTimestampMs(r[4]);
      const isoName = String(r[1] ?? "");
      if (isoName) isoSet.add(isoName);
      if (gmtMs > 0) {
        if (gmtMs < minGmtMs) minGmtMs = gmtMs;
        if (gmtMs > maxGmtMs) maxGmtMs = gmtMs;
      }
      rows.push({
        priceNodeId,
        isoName,
        marketType: String(r[2] ?? ""),
        gmtMs,
        lmp: Number(r[5] ?? 0),
        loss: Number(r[6] ?? 0),
        congestion: Number(r[7] ?? 0),
      });
    }

    const dataset: LmpPriceDataset = {
      key,
      rows,
      isos: [...isoSet].sort(),
      minGmtMs: Number.isFinite(minGmtMs) ? minGmtMs : 0,
      maxGmtMs: Number.isFinite(maxGmtMs) ? maxGmtMs : 0,
      timing: {
        uri: s3Uri,
        bytes,
        requests,
        fetchAndParseMs,
        rowCount: rows.length,
        fromCache: false,
      },
    };
    storeDatasetInCache(key, dataset);
    return dataset;
  })();

  priceInFlight.set(key, task);
  try {
    return await task;
  } finally {
    priceInFlight.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Binary Snapshot + Static Nodes GeoJSON Builders
// ---------------------------------------------------------------------------

export function buildLmpBinarySnapshot(opts: {
  nodes: Map<number, LmpNodeMeta>;
  nodesTiming: ParquetLoadTiming;
  dataset: LmpPriceDataset;
  isoFilter: LmpIsoFilter;
  marketFilter: LmpMarketFilter;
  metric: LmpMetric;
}): LmpBinarySnapshot {
  const t0 = performance.now();
  const { nodes, nodesTiming, dataset, isoFilter, marketFilter, metric } = opts;

  const bestByNode = new Map<number, LmpPriceRow>();
  for (let i = 0; i < dataset.rows.length; i++) {
    const row = dataset.rows[i]!;
    if (isoFilter !== "ALL" && row.isoName !== isoFilter) continue;
    if (marketFilter !== "ALL" && row.marketType !== marketFilter) continue;

    const prev = bestByNode.get(row.priceNodeId);
    if (!prev || row.gmtMs >= prev.gmtMs) {
      bestByNode.set(row.priceNodeId, row);
    }
  }

  const maxCount = bestByNode.size;
  const positions = new Float32Array(maxCount * 2);
  const values = new Float32Array(maxCount);
  const nodeIds = new Int32Array(maxCount);
  const rows: LmpPriceRow[] = new Array(maxCount);

  let count = 0;
  let sum = 0;
  let negativeCount = 0;
  let spikeCount = 0;
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;

  for (const [nodeId, row] of bestByNode.entries()) {
    const meta = nodes.get(nodeId);
    if (!meta) continue;

    const val = metric === "lmp" ? row.lmp : metric === "congestion" ? row.congestion : row.loss;
    positions[count * 2] = meta.lon;
    positions[count * 2 + 1] = meta.lat;
    values[count] = val;
    nodeIds[count] = nodeId;
    rows[count] = row;
    count++;

    sum += val;
    if (val < 0) negativeCount++;
    if (val >= 100) spikeCount++;

    if (meta.lon < minLon) minLon = meta.lon;
    if (meta.lat < minLat) minLat = meta.lat;
    if (meta.lon > maxLon) maxLon = meta.lon;
    if (meta.lat > maxLat) maxLat = meta.lat;
  }

  rows.length = count;
  const finalPositions = count === maxCount ? positions : positions.subarray(0, count * 2);
  const finalValues = count === maxCount ? values : values.subarray(0, count);
  const finalNodeIds = count === maxCount ? nodeIds : nodeIds.subarray(0, count);

  const sorted = Float32Array.from(finalValues).sort();
  const stats: LmpSnapshotStats = {
    matchedNodes: count,
    totalPriceRows: dataset.rows.length,
    minVal: count > 0 ? sorted[0]! : 0,
    p05Val: count > 0 ? sorted[Math.floor(count * 0.05)]! : -20,
    medianVal: count > 0 ? sorted[Math.floor(count / 2)]! : 0,
    meanVal: count > 0 ? sum / count : 0,
    p95Val: count > 0 ? sorted[Math.min(count - 1, Math.floor(count * 0.95))]! : 100,
    maxVal: count > 0 ? sorted[count - 1]! : 0,
    negativeCount,
    spikeCount,
    joinMs: Math.round(performance.now() - t0),
    bounds: count > 0 && Number.isFinite(minLon) ? [minLon, minLat, maxLon, maxLat] : null,
  };

  return {
    count,
    positions: finalPositions,
    values: finalValues,
    nodeIds: finalNodeIds,
    rows,
    stats,
    datasetTiming: dataset.timing,
    nodesTiming,
  };
}

export function buildStaticNodesGeoJson(
  nodes: Map<number, LmpNodeMeta>,
): FeatureCollection<Point> {
  const features: Feature<Point>[] = [];
  for (const meta of nodes.values()) {
    features.push({
      type: "Feature",
      id: meta.id,
      geometry: {
        type: "Point",
        coordinates: [meta.lon, meta.lat],
      },
      properties: {
        price_node_id: meta.id,
        price_node_name: meta.name,
        node_type: meta.nodeType,
        iso_name: meta.isoName,
        state: meta.state,
        market: "",
        lmp: null,
        congestion: null,
        loss: null,
        gmt_time: "",
      },
    });
  }
  return {
    type: "FeatureCollection",
    features,
  };
}

// ---------------------------------------------------------------------------
// 1d / 7d / Month Single-Node Chart via `by_node/month=YYYY-MM/iso=<ISO>/prices.parquet`
// ---------------------------------------------------------------------------

export async function loadNodeMonthlySeries(opts: {
  priceNodeId: number;
  isoName: string;
  anchorDateStr: string;
  window: LmpChartWindow;
  marketFilter?: LmpMarketFilter;
}): Promise<LmpNodeSeriesResult> {
  const monthStr = opts.anchorDateStr.slice(0, 7);
  const s3Uri = buildMonthlyByNodeUri(monthStr, opts.isoName);
  const { rows, bytes, requests, fetchAndParseMs } = await readParquetColumnarRanges({
    s3Uri,
    columns: ["PRICENODEID", "MARKETTYPE", "GMTDATETIME", "LMP", "LOSS", "CONGESTION"],
    prune: { columnName: "PRICENODEID", targetNum: opts.priceNodeId, isTimestamp: false },
  });

  // Compute time filter window anchored on `anchorDateStr` (or full month)
  const anchorEndMs = Date.parse(`${opts.anchorDateStr}T23:59:59Z`);
  const windowStartMs =
    opts.window === "1d"
      ? Date.parse(`${opts.anchorDateStr}T00:00:00Z`)
      : opts.window === "7d"
        ? anchorEndMs - 7 * 86_400_000 + 1000
        : 0;

  const points: LmpTimeSeriesPoint[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (Number(r[0]) !== opts.priceNodeId) continue;
    const marketType = String(r[1] ?? "");
    if (opts.marketFilter && opts.marketFilter !== "ALL" && marketType !== opts.marketFilter) {
      continue;
    }
    const gmtMs = toTimestampMs(r[2]);
    if (opts.window !== "month" && (gmtMs < windowStartMs || gmtMs > anchorEndMs)) {
      continue;
    }
    points.push({
      gmtMs,
      marketType,
      lmp: Number(r[3] ?? 0),
      congestion: Number(r[5] ?? 0),
      loss: Number(r[4] ?? 0),
    });
  }
  points.sort((a, b) => a.gmtMs - b.gmtMs);

  return {
    priceNodeId: opts.priceNodeId,
    isoName: opts.isoName,
    monthStr,
    window: opts.window,
    points,
    totalBytes: bytes,
    requests,
    elapsedMs: fetchAndParseMs,
  };
}
