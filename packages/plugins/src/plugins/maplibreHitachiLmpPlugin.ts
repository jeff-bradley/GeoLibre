/**
 * MapLibre Hitachi Energy Historical LMP Plugin for GeoLibre
 *
 * Sister plugin to `maplibreHitachiEnergyPlugin` for historical time-slider
 * exploration of 5-minute real-time power LMP prices (`RT5` / `RT15`) stored
 * in our clean 2-projection GCS Parquet layout (`shlmp_prices/`):
 *
 * - Map frames: `by_time/date=YYYY-MM-DD/prices.parquet` (1 file/day, 288 RGs)
 * - Node charts & monthly SQL: `by_node/month=YYYY-MM/iso=<ISO>/prices.parquet`
 * - Native MapLibre `setFeatureState` rendering (3D Globe + 2D, Attribute Table,
 *   Export, Style panel live-sync, zero tile rebuilds).
 * - Bound directly to GeoLibre's native bottom Time Slider via
 *   `TemporalLayerAdapter` (`minute` / `hour` / `day` stepping).
 */

import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import type { TemporalLayerAdapter } from "../temporal-layers";
import { getActiveTimeSliderControl } from "../time-slider-state";
import { installHitachiCloudSigner, registerHitachiSqlTable } from "./gcs-protocol";
import {
  buildDailyByTimeUri,
  buildLmpBinarySnapshot,
  buildMonthlyByNodeUri,
  buildStaticNodesGeoJson,
  clearLmpCaches,
  getLmpHistoryTimelineDates,
  hasCachedFiveMinSlice,
  LMP_ISOS,
  loadFiveMinSlice,
  loadLmpManifest,
  loadLmpNodes,
  loadNodeMonthlySeries,
  type LmpBinarySnapshot,
  type LmpChartWindow,
  type LmpColorScaleMode,
  type LmpIsoFilter,
  type LmpMarketFilter,
  type LmpMetric,
  type LmpNodeMeta,
  type LmpNodeSeriesResult,
  type LmpPriceDataset,
  type LmpPriceRow,
} from "./hitachi-lmp-engine";

export const HITACHI_LMP_PLUGIN_ID = "hitachi-lmp-prices";
export const HITACHI_LMP_SOURCE_KIND = "hitachi-lmp-prices";

interface SelectedNodeInfo {
  priceNodeId: number;
  name: string;
  iso: string;
  market: string;
  nodeType: string;
  state: string;
  lmp: number;
  congestion: number;
  loss: number;
  gmtTime: string;
}

const GRIDSTATUS_COLORS = [
  "#1e3a8a", // <= -40
  "#3b82f6", // -20
  "#f8fafc", // 0
  "#fde68a", // 25
  "#f59e0b", // 50
  "#ea580c", // 100
  "#dc2626", // 175
  "#7f1d1d", // >= 225
] as const;

const FIXED_STOP_VALUES = [-40, -20, 0, 25, 50, 100, 175, 225] as const;

const LMP_SQL_COLUMNS = [
  { name: "PRICENODEID", type: "INTEGER", description: "Pricing node ID (joins lmp_points.price_node_id)" },
  { name: "ISONAME", type: "VARCHAR", description: "ISO market (CAISO, ERCOT, MISO, NEISO, NYISO, PJM, SPP)" },
  { name: "MARKETTYPE", type: "VARCHAR", description: "Real-time interval (RT5 or RT15)" },
  { name: "INTERVAL_UTC", type: "TIMESTAMP", description: "5-minute floored UTC interval timestamp" },
  { name: "GMTDATETIME", type: "TIMESTAMP", description: "Exact realized UTC timestamp" },
  { name: "LMP", type: "FLOAT", description: "Locational Marginal Price ($/MWh)" },
  { name: "LOSS", type: "FLOAT", description: "Marginal Loss Component ($/MWh)" },
  { name: "CONGESTION", type: "FLOAT", description: "Marginal Congestion Component ($/MWh)" },
];

function syncLmpSqlTable(opts: { dateStr: string; isoFilter: LmpIsoFilter }): void {
  installHitachiCloudSigner();
  const monthStr = opts.dateStr.slice(0, 7);
  const activeUri =
    opts.isoFilter !== "ALL"
      ? buildMonthlyByNodeUri(monthStr, opts.isoFilter)
      : buildDailyByTimeUri(opts.dateStr);

  const activeDesc =
    opts.isoFilter !== "ALL"
      ? `Full-month ${opts.isoFilter} LMP prices for ${monthStr} (by_node monthly Parquet).`
      : `Full-day all-ISO LMP prices for ${opts.dateStr} (by_time daily Parquet).`;

  registerHitachiSqlTable("lmp_prices", activeUri, {
    id: "lmp_prices",
    title: "Real-Time LMP Prices (Active View)",
    tableName: "lmp_prices",
    category: "Power Markets",
    description: activeDesc,
    columns: LMP_SQL_COLUMNS,
  });
}

function buildDynamicStopValues(p05: number, p95: number): number[] {
  let lo = Number.isFinite(p05) ? p05 : -20;
  let hi = Number.isFinite(p95) ? p95 : 100;
  if (hi - lo < 10) {
    lo -= 5;
    hi += 5;
  }
  const steps = GRIDSTATUS_COLORS.length;
  const vals: number[] = [];
  for (let i = 0; i < steps; i++) {
    vals.push(Number((lo + (i / (steps - 1)) * (hi - lo)).toFixed(1)));
  }
  return vals;
}

function buildGraduatedStyleForValues(stopValues: readonly number[]) {
  const stops = stopValues.map((value, idx) => ({
    value,
    color: GRIDSTATUS_COLORS[Math.min(idx, GRIDSTATUS_COLORS.length - 1)]!,
  }));

  return {
    vectorStyleMode: "graduated" as const,
    vectorStyleProperty: "price_node_id",
    vectorStyleStops: stops,
    fillColor: "#f59e0b",
    strokeColor: "#0f172a",
    strokeWidth: 0.7,
    pointRadius: 4.5,
    fillOpacity: 0.9,
  };
}

function buildFeatureStateColorExpression(
  layer: GeoLibreLayer | undefined,
  fallbackStops: readonly number[],
): unknown {
  const style = layer?.style as any;
  const mode = style?.vectorStyleMode ?? "graduated";
  if (mode === "single") {
    return String(style?.fillColor ?? "#f59e0b");
  }

  const rawStops: Array<{ value: number; color: string }> =
    Array.isArray(style?.vectorStyleStops) && style.vectorStyleStops.length >= 2
      ? style.vectorStyleStops
          .map((s: any) => ({ value: Number(s.value), color: String(s.color ?? "#f59e0b") }))
          .filter((s: { value: number }) => Number.isFinite(s.value))
          .sort((a: { value: number }, b: { value: number }) => a.value - b.value)
      : fallbackStops.map((value, idx) => ({
          value,
          color: GRIDSTATUS_COLORS[Math.min(idx, GRIDSTATUS_COLORS.length - 1)]!,
        }));

  const expr: unknown[] = [
    "interpolate",
    ["linear"],
    ["coalesce", ["feature-state", "metric_val"], 0],
  ];
  let prevVal = -Infinity;
  for (const s of rawStops) {
    if (s.value > prevVal) {
      expr.push(s.value, s.color);
      prevVal = s.value;
    }
  }
  return expr.length >= 7 ? expr : "#f59e0b";
}

function fmtMoney(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toFixed(2)}`;
}

function fmtMiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.00 MiB";
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function renderSparklineSvg(series: LmpNodeSeriesResult, metric: LmpMetric): string {
  const pts = series.points;
  if (pts.length === 0) {
    return `<div style="font-size:11px;color:hsl(var(--muted-foreground));padding:8px 0;">No intervals found for this node in the selected window.</div>`;
  }
  // Downsample visually to <= 360 SVG points for crisp rendering on month-long series
  const stride = Math.max(1, Math.floor(pts.length / 360));
  const sampled: LmpNodeSeriesResult["points"] = [];
  for (let i = 0; i < pts.length; i += stride) {
    sampled.push(pts[i]!);
  }
  if (sampled[sampled.length - 1] !== pts[pts.length - 1]) {
    sampled.push(pts[pts.length - 1]!);
  }

  const vals = sampled.map((p) =>
    metric === "lmp" ? p.lmp : metric === "congestion" ? p.congestion : p.loss,
  );
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);
  if (minV === maxV) {
    minV -= 5;
    maxV += 5;
  }
  const pad = (maxV - minV) * 0.08;
  const yMin = minV - pad;
  const yMax = maxV + pad;
  const w = 340;
  const h = 92;
  const left = 6;
  const right = w - 6;
  const top = 8;
  const bottom = h - 18;

  const coords = sampled.map((_, idx) => {
    const x =
      sampled.length === 1
        ? (left + right) / 2
        : left + (idx / (sampled.length - 1)) * (right - left);
    const v = vals[idx]!;
    const y = bottom - ((v - yMin) / (yMax - yMin)) * (bottom - top);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const zeroY =
    yMin < 0 && yMax > 0
      ? bottom - ((0 - yMin) / (yMax - yMin)) * (bottom - top)
      : null;

  const firstTs = new Date(pts[0]!.gmtMs).toISOString().slice(5, 16).replace("T", " ");
  const lastTs = new Date(pts[pts.length - 1]!.gmtMs).toISOString().slice(5, 16).replace("T", " ");

  return `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:${h}px;display:block;overflow:visible;">
      ${
        zeroY !== null
          ? `<line x1="${left}" y1="${zeroY.toFixed(1)}" x2="${right}" y2="${zeroY.toFixed(1)}" stroke="rgba(148,163,184,0.45)" stroke-dasharray="3 3" stroke-width="1" />`
          : ""
      }
      <polyline fill="none" stroke="#ea580c" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" points="${coords.join(" ")}" />
      <text x="${left}" y="${h - 2}" font-size="9" fill="currentColor" opacity="0.65">${firstTs} UTC</text>
      <text x="${right}" y="${h - 2}" font-size="9" fill="currentColor" opacity="0.65" text-anchor="end">${lastTs} UTC</text>
      <text x="${left}" y="${top + 8}" font-size="9" fill="currentColor" opacity="0.75">Max ${fmtMoney(maxV)}</text>
      <text x="${right}" y="${top + 8}" font-size="9" fill="currentColor" opacity="0.75" text-anchor="end">Min ${fmtMoney(minV)}</text>
    </svg>
  `;
}

// ---------------------------------------------------------------------------
// Plugin Definition
// ---------------------------------------------------------------------------

let unregisterLmpPanel: (() => void) | null = null;
let unsubscribeStore: (() => void) | null = null;

export const maplibreHitachiLmpPlugin: GeoLibrePlugin = {
  id: HITACHI_LMP_PLUGIN_ID,
  name: "Hitachi LMP Prices",
  version: "2.0.0",
  restoresPanelCollapseState: true,

  activate(api: GeoLibreAppAPI) {
    installHitachiCloudSigner();

    let dateStr = "2026-12-15";
    let hour = 14;
    let minute = 15;
    let isoFilter: LmpIsoFilter = "ALL";
    let marketFilter: LmpMarketFilter = "RT5";
    let metric: LmpMetric = "lmp";
    let colorScaleMode: LmpColorScaleMode = "fixed";
    let chartWindow: LmpChartWindow = "1d";
    let activeStopValues: number[] = [...FIXED_STOP_VALUES];

    syncLmpSqlTable({ dateStr, isoFilter });

    let loading = false;
    let statusText = "Loading manifest & nodes…";
    let errorText: string | null = null;

    let storeLayerId: string | null = null;
    let timeSliderBound = false;
    let activeDataset: LmpPriceDataset | null = null;
    let lastSnapshot: LmpBinarySnapshot | null = null;
    let cachedNodesMap: Map<number, LmpNodeMeta> | null = null;
    let currentRowsByNodeId = new Map<number, LmpPriceRow>();
    let previouslyActiveNodeIds = new Set<number>();
    let stateUpdateMs = 0;

    let selectedNode: SelectedNodeInfo | null = null;
    let nodeSeries: LmpNodeSeriesResult | null = null;
    let nodeSeriesLoading = false;
    let nodeSeriesError: string | null = null;

    let requestSeq = 0;
    let timeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let activeAbortController: AbortController | null = null;
    let rerenderPanel: (() => void) | null = null;
    let tooltipEl: HTMLDivElement | null = null;
    let paintSyncRaf: number | null = null;

    const ensureTooltip = (): HTMLDivElement | null => {
      if (tooltipEl) return tooltipEl;
      const map = api.getMap?.() as any;
      const container = map?.getContainer?.() as HTMLElement | undefined;
      if (!container) return null;
      const el = document.createElement("div");
      el.style.cssText =
        "position:absolute;pointer-events:none;z-index:25;display:none;padding:6px 8px;border-radius:6px;" +
        "background:rgba(15,23,42,0.92);color:#f8fafc;font-size:11px;line-height:1.35;" +
        "border:1px solid rgba(148,163,184,0.35);box-shadow:0 4px 12px rgba(0,0,0,0.35);max-width:260px;";
      container.appendChild(el);
      tooltipEl = el;
      return el;
    };

    const hideTooltip = () => {
      if (tooltipEl) tooltipEl.style.display = "none";
    };

    const findExistingStoreLayer = (): GeoLibreLayer | undefined => {
      const layers = useAppStore.getState().layers;
      if (storeLayerId) {
        const hit = layers.find((l) => l.id === storeLayerId);
        if (hit) return hit;
      }
      const found = layers.find(
        (l) =>
          (l.metadata as Record<string, unknown> | undefined)?.sourceKind ===
          HITACHI_LMP_SOURCE_KIND,
      );
      storeLayerId = found?.id ?? null;
      return found;
    };

    const applyFeatureStatePaint = (layerId: string) => {
      const map = api.getMap?.() as any;
      const circleId = `layer-${layerId}-circle`;
      if (!map || typeof map.getLayer !== "function" || !map.getLayer(circleId)) return;

      const storeLayer = findExistingStoreLayer();
      const style = storeLayer?.style as any;
      const layerOpacity = storeLayer?.opacity ?? 1;
      const fillOpacity = Math.max(
        0,
        Math.min(1, layerOpacity * Number(style?.fillOpacity ?? 0.9)),
      );
      const colorExpr = buildFeatureStateColorExpression(storeLayer, activeStopValues);

      try {
        map.setPaintProperty(circleId, "circle-color", colorExpr);
        map.setPaintProperty(circleId, "circle-opacity", [
          "case",
          ["==", ["feature-state", "active"], 1],
          fillOpacity,
          0,
        ]);
        map.setPaintProperty(circleId, "circle-stroke-opacity", [
          "case",
          ["==", ["feature-state", "active"], 1],
          Math.min(1, layerOpacity * 0.75),
          0,
        ]);
        if (style?.proportionalSizeEnabled) {
          const propName = String(style?.proportionalSizeProperty ?? "").toLowerCase();
          if (
            !propName ||
            propName === "lmp" ||
            propName === "congestion" ||
            propName === "loss" ||
            propName === "metric_val"
          ) {
            const minV = Number.isFinite(Number(style.proportionalSizeMinValue))
              ? Number(style.proportionalSizeMinValue)
              : 0;
            const rawMaxV = Number.isFinite(Number(style.proportionalSizeMaxValue))
              ? Number(style.proportionalSizeMaxValue)
              : 150;
            const maxV = rawMaxV > minV ? rawMaxV : minV + 10;
            const minR = Number.isFinite(Number(style.proportionalSizeMinRadius))
              ? Math.max(1, Number(style.proportionalSizeMinRadius))
              : 3;
            const maxR = Number.isFinite(Number(style.proportionalSizeMaxRadius))
              ? Math.max(minR, Number(style.proportionalSizeMaxRadius))
              : 16;
            map.setPaintProperty(circleId, "circle-radius", [
              "interpolate",
              ["linear"],
              ["coalesce", ["feature-state", "metric_val"], minV],
              minV,
              minR,
              maxV,
              maxR,
            ]);
          }
        } else {
          const baseRadius = Number.isFinite(Number(style?.pointRadius))
            ? Math.max(1, Number(style.pointRadius))
            : 4.5;
          map.setPaintProperty(circleId, "circle-radius", baseRadius);
        }
      } catch {
        // Style may still be transitioning
      }
    };

    const pushFeatureStatesToMap = (layerId: string, snap: LmpBinarySnapshot): boolean => {
      const map = api.getMap?.() as any;
      const srcId = `source-${layerId}`;
      if (!map || typeof map.getSource !== "function") return false;
      const src = map.getSource(srcId);
      if (!src) return false;

      const t0 = performance.now();
      const isVector = src.type === "vector";
      const nextActive = new Set<number>();
      const nextRowsByNode = new Map<number, LmpPriceRow>();

      for (let i = 0; i < snap.count; i++) {
        const nodeId = snap.nodeIds[i]!;
        const val = snap.values[i]!;
        nextActive.add(nodeId);
        nextRowsByNode.set(nodeId, snap.rows[i]!);
        map.setFeatureState(
          isVector ? { source: srcId, sourceLayer: "data", id: nodeId } : { source: srcId, id: nodeId },
          { active: 1, metric_val: val },
        );
      }

      for (const oldId of previouslyActiveNodeIds) {
        if (!nextActive.has(oldId)) {
          map.setFeatureState(
            isVector ? { source: srcId, sourceLayer: "data", id: oldId } : { source: srcId, id: oldId },
            { active: 0 },
          );
        }
      }

      previouslyActiveNodeIds = nextActive;
      currentRowsByNodeId = nextRowsByNode;

      // Sync live price & timestamp fields in-place for Attribute Table & Export
      const storeLayer = findExistingStoreLayer();
      const features = storeLayer?.geojson?.features;
      if (Array.isArray(features)) {
        for (let i = 0; i < features.length; i++) {
          const f = features[i];
          const props = f?.properties as Record<string, unknown> | null | undefined;
          if (!props) continue;
          const nid = Number(props.price_node_id ?? f?.id);
          const row = nextRowsByNode.get(nid);
          if (row) {
            props.market = row.marketType;
            props.lmp = Number(row.lmp.toFixed(2));
            props.congestion = Number(row.congestion.toFixed(2));
            props.loss = Number(row.loss.toFixed(2));
            props.gmt_time =
              row.gmtMs > 0
                ? new Date(row.gmtMs).toISOString().replace("T", " ").slice(0, 19) + " UTC"
                : "";
          } else {
            props.market = "";
            props.lmp = null;
            props.congestion = null;
            props.loss = null;
            props.gmt_time = "";
          }
        }
      }

      applyFeatureStatePaint(layerId);
      stateUpdateMs = Math.round(performance.now() - t0);
      return true;
    };

    const scheduleStatePush = (layerId: string, snap: LmpBinarySnapshot, attempt = 0) => {
      if (pushFeatureStatesToMap(layerId, snap)) {
        rerenderPanel?.();
        return;
      }
      if (attempt < 20) {
        setTimeout(() => scheduleStatePush(layerId, snap, attempt + 1), 60);
      }
    };

    const ensureStoreLayerAndApplyStates = (
      snap: LmpBinarySnapshot,
      nodes: Map<number, LmpNodeMeta>,
      opts?: { applyStyle?: boolean; autoZoom?: boolean; bindSlider?: boolean },
    ) => {
      const store = useAppStore.getState();
      const existing = findExistingStoreLayer();

      const nextStops =
        colorScaleMode === "fixed"
          ? [...FIXED_STOP_VALUES]
          : buildDynamicStopValues(snap.stats.p05Val, snap.stats.p95Val);
      activeStopValues = nextStops;

      let layerId: string;
      if (!existing) {
        const style = buildGraduatedStyleForValues(nextStops);
        layerId = store.addGeoJsonLayer(
          "Real-Time LMP",
          buildStaticNodesGeoJson(nodes),
          undefined,
          null,
          {
            metadata: {
              sourceKind: HITACHI_LMP_SOURCE_KIND,
              lmpMetric: metric,
            },
            style,
          },
        );
        storeLayerId = layerId;
        registerAdapterForLayer(layerId, Boolean(opts?.bindSlider));
      } else {
        layerId = existing.id;
        if (opts?.applyStyle) {
          store.setLayerStyle(layerId, buildGraduatedStyleForValues(nextStops));
        }
        if (opts?.bindSlider && !timeSliderBound) {
          registerAdapterForLayer(layerId, true);
        }
      }

      scheduleStatePush(layerId, snap);

      if (opts?.autoZoom && snap.stats.bounds) {
        const map = api.getMap?.() as any;
        const [minLon, minLat, maxLon, maxLat] = snap.stats.bounds;
        if (map && typeof map.fitBounds === "function" && maxLon > minLon && maxLat > minLat) {
          map.fitBounds(
            [
              [minLon, minLat],
              [maxLon, maxLat],
            ],
            { padding: 48, duration: 500, maxZoom: 9 },
          );
        }
      }
    };

    const registerAdapterForLayer = (layerId: string, bindNow: boolean) => {
      const adapter: TemporalLayerAdapter = {
        dimension: "time",
        granularity: "minute",
        displayUnits: ["minute", "hour", "day"],
        valueName: metric.toUpperCase(),
        getTimeValues: () => getLmpHistoryTimelineDates(),
        setTime: (date: Date) => {
          const iso = date.toISOString();
          const nextDate = iso.slice(0, 10);
          const nextHour = date.getUTCHours();
          const nextMin = Math.floor(date.getUTCMinutes() / 5) * 5;
          dateStr = nextDate;
          hour = nextHour;
          minute = nextMin;

          if (timeDebounceTimer !== null) {
            clearTimeout(timeDebounceTimer);
            timeDebounceTimer = null;
          }

          if (hasCachedFiveMinSlice(nextDate, nextHour, nextMin)) {
            void loadCurrentSelection({
              autoZoom: false,
              applyStyle: colorScaleMode === "dynamic",
            });
            return;
          }

          if (activeAbortController) {
            activeAbortController.abort();
            activeAbortController = null;
          }
          timeDebounceTimer = setTimeout(() => {
            timeDebounceTimer = null;
            void loadCurrentSelection({
              autoZoom: false,
              applyStyle: colorScaleMode === "dynamic",
            });
          }, 80);
        },
      };

      api.registerTemporalLayer?.(layerId, adapter, { bind: bindNow });
      if (bindNow) {
        timeSliderBound = true;
        // Set the native Time Slider to 5-minute increments by default once mounted
        const applyFiveMinStep = (attempt = 0) => {
          const ctrl = getActiveTimeSliderControl();
          const dates = getLmpHistoryTimelineDates();
          if (ctrl && dates.length >= 2) {
            ctrl.setRange(dates[0]!, dates[dates.length - 1]!, 5, "minute");
            const target = new Date(
              `${dateStr}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`,
            );
            if (!Number.isNaN(target.getTime())) {
              ctrl.goTo(target);
            }
            return;
          }
          if (attempt < 15) {
            setTimeout(() => applyFiveMinStep(attempt + 1), 100);
          }
        };
        setTimeout(() => applyFiveMinStep(), 120);
      }
    };

    const recomputeFromCurrentDataset = async (opts?: {
      autoZoom?: boolean;
      applyStyle?: boolean;
    }) => {
      if (!activeDataset) return;
      const { nodes, timing: nodesTiming } = await loadLmpNodes();
      cachedNodesMap = nodes;
      const snap = buildLmpBinarySnapshot({
        nodes,
        nodesTiming,
        dataset: activeDataset,
        isoFilter,
        marketFilter,
        metric,
      });
      lastSnapshot = snap;
      statusText = `${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC · ${snap.stats.matchedNodes.toLocaleString()} nodes`;
      ensureStoreLayerAndApplyStates(snap, nodes, opts);
      syncLmpSqlTable({ dateStr, isoFilter });
      rerenderPanel?.();
    };

    const loadCurrentSelection = async (opts?: {
      autoZoom?: boolean;
      applyStyle?: boolean;
      bindSlider?: boolean;
    }) => {
      if (activeAbortController) {
        activeAbortController.abort();
      }
      const controller = new AbortController();
      activeAbortController = controller;
      const seq = ++requestSeq;
      loading = true;
      errorText = null;
      statusText = `Loading ${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC…`;
      rerenderPanel?.();

      try {
        await loadLmpManifest();
        const [{ nodes, timing: nodesTiming }, dataset] = await Promise.all([
          loadLmpNodes(),
          loadFiveMinSlice(dateStr, hour, minute, controller.signal),
        ]);
        if (seq !== requestSeq || controller.signal.aborted) return;

        cachedNodesMap = nodes;
        activeDataset = dataset;
        const snap = buildLmpBinarySnapshot({
          nodes,
          nodesTiming,
          dataset,
          isoFilter,
          marketFilter,
          metric,
        });
        lastSnapshot = snap;
        statusText = `${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC · ${snap.stats.matchedNodes.toLocaleString()} nodes`;
        ensureStoreLayerAndApplyStates(snap, nodes, {
          autoZoom: Boolean(opts?.autoZoom),
          applyStyle: Boolean(opts?.applyStyle),
          bindSlider: Boolean(opts?.bindSlider),
        });
        syncLmpSqlTable({ dateStr, isoFilter });
      } catch (err) {
        if (seq !== requestSeq || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        errorText = err instanceof Error ? err.message : String(err);
        statusText = "Failed to load LMP prices.";
      } finally {
        if (seq === requestSeq) {
          loading = false;
          if (activeAbortController === controller) {
            activeAbortController = null;
          }
          rerenderPanel?.();
        }
      }
    };

    const loadSelectedNodeChart = async () => {
      if (!selectedNode) return;
      nodeSeriesLoading = true;
      nodeSeriesError = null;
      rerenderPanel?.();
      try {
        nodeSeries = await loadNodeMonthlySeries({
          priceNodeId: selectedNode.priceNodeId,
          isoName: selectedNode.iso,
          anchorDateStr: dateStr,
          window: chartWindow,
          marketFilter,
        });
      } catch (err) {
        nodeSeriesError = err instanceof Error ? err.message : String(err);
      } finally {
        nodeSeriesLoading = false;
        rerenderPanel?.();
      }
    };

    const onMouseMove = (e: any) => {
      const map = api.getMap?.() as any;
      if (!map || !storeLayerId) return;
      const circleId = `layer-${storeLayerId}-circle`;
      if (!map.getLayer?.(circleId)) return;
      const hits = map.queryRenderedFeatures?.(e.point, { layers: [circleId] });
      const hit = Array.isArray(hits) && hits.length > 0 ? hits[0] : null;
      if (!hit) {
        hideTooltip();
        return;
      }
      const nodeId = Number(hit.properties?.price_node_id ?? hit.id);
      const row = currentRowsByNodeId.get(nodeId);
      if (!row) {
        hideTooltip();
        return;
      }
      const meta = cachedNodesMap?.get(nodeId);
      const tip = ensureTooltip();
      if (tip) {
        const gmtStr =
          row.gmtMs > 0
            ? new Date(row.gmtMs).toISOString().replace("T", " ").slice(0, 19) + " UTC"
            : "";
        tip.innerHTML =
          `<div style="font-weight:600;margin-bottom:2px;">${meta?.name ?? String(hit.properties?.price_node_name ?? nodeId)}</div>` +
          `<div style="opacity:0.8;">${row.isoName} · ${row.marketType}${meta?.state ? ` · ${meta.state}` : ""}</div>` +
          `<div style="margin-top:3px;display:flex;gap:8px;">` +
          `<span><b>LMP:</b> ${fmtMoney(row.lmp)}</span>` +
          `<span><b>Cong:</b> ${fmtMoney(row.congestion)}</span>` +
          `<span><b>Loss:</b> ${fmtMoney(row.loss)}</span>` +
          `</div>` +
          `<div style="opacity:0.7;font-size:10px;margin-top:2px;">${gmtStr}</div>`;
        tip.style.left = `${Math.round((e.point?.x ?? 0) + 14)}px`;
        tip.style.top = `${Math.round((e.point?.y ?? 0) + 14)}px`;
        tip.style.display = "block";
      }
    };

    const onMapClick = (e: any) => {
      const map = api.getMap?.() as any;
      if (!map || !storeLayerId) return;
      const circleId = `layer-${storeLayerId}-circle`;
      if (!map.getLayer?.(circleId)) return;
      const hits = map.queryRenderedFeatures?.(e.point, { layers: [circleId] });
      const hit = Array.isArray(hits) && hits.length > 0 ? hits[0] : null;
      if (!hit) return;
      const nodeId = Number(hit.properties?.price_node_id ?? hit.id);
      const row = currentRowsByNodeId.get(nodeId);
      if (!row) return;
      const meta = cachedNodesMap?.get(nodeId);
      selectedNode = {
        priceNodeId: nodeId,
        name: meta?.name ?? String(hit.properties?.price_node_name ?? `Node ${nodeId}`),
        iso: row.isoName,
        market: row.marketType,
        nodeType: meta?.nodeType ?? "",
        state: meta?.state ?? "",
        lmp: Number(row.lmp.toFixed(2)),
        congestion: Number(row.congestion.toFixed(2)),
        loss: Number(row.loss.toFixed(2)),
        gmtTime:
          row.gmtMs > 0
            ? new Date(row.gmtMs).toISOString().replace("T", " ").slice(0, 19) + " UTC"
            : "",
      };
      nodeSeries = null;
      nodeSeriesError = null;
      rerenderPanel?.();
      void loadSelectedNodeChart();
    };

    const onStyleData = () => {
      if (storeLayerId && lastSnapshot) {
        applyFeatureStatePaint(storeLayerId);
      }
    };

    let prevStyleSig = "";
    unsubscribeStore?.();
    unsubscribeStore = useAppStore.subscribe((state) => {
      const layer = storeLayerId
        ? state.layers.find((l) => l.id === storeLayerId)
        : undefined;
      if (!layer) {
        if (storeLayerId) {
          storeLayerId = null;
          previouslyActiveNodeIds.clear();
          currentRowsByNodeId.clear();
        }
        return;
      }
      const sig = JSON.stringify([
        layer.visible,
        layer.opacity,
        (layer.style as any)?.vectorStyleMode,
        (layer.style as any)?.fillColor,
        (layer.style as any)?.fillOpacity,
        (layer.style as any)?.pointRadius,
        (layer.style as any)?.strokeColor,
        (layer.style as any)?.strokeWidth,
        (layer.style as any)?.vectorStyleStops,
        (layer.style as any)?.proportionalSizeEnabled,
        (layer.style as any)?.proportionalSizeProperty,
        (layer.style as any)?.proportionalSizeMinValue,
        (layer.style as any)?.proportionalSizeMaxValue,
        (layer.style as any)?.proportionalSizeMinRadius,
        (layer.style as any)?.proportionalSizeMaxRadius,
      ]);
      if (sig !== prevStyleSig) {
        prevStyleSig = sig;
        if (paintSyncRaf !== null) cancelAnimationFrame(paintSyncRaf);
        paintSyncRaf = requestAnimationFrame(() => {
          paintSyncRaf = null;
          if (storeLayerId) applyFeatureStatePaint(storeLayerId);
        });
      }
    });

    if (!unregisterLmpPanel && api.registerRightPanel) {
      unregisterLmpPanel = api.registerRightPanel({
        id: HITACHI_LMP_PLUGIN_ID,
        title: "Real-Time LMP",
        dock: "replace-style",
        defaultWidth: 390,
        deactivatePluginOnClose: true,
        render(container: HTMLElement) {
          container.style.cssText =
            "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:inherit;color:hsl(var(--foreground));background:hsl(var(--background));";

          const map = api.getMap?.() as any;
          if (map && typeof map.on === "function") {
            map.on("mousemove", onMouseMove);
            map.on("click", onMapClick);
            map.on("styledata", onStyleData);
          }

          const render = () => {
            container.innerHTML = "";
            const body = document.createElement("div");
            body.style.cssText =
              "flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:10px;";

            // 1. Native Time Slider Bar
            const topRow = document.createElement("div");
            topRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";

            const tsBadge = document.createElement("div");
            tsBadge.style.cssText = "font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;";
            tsBadge.textContent = `🕒 ${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC`;

            const sliderBtn = document.createElement("button");
            sliderBtn.type = "button";
            sliderBtn.textContent = "Show Slider";
            sliderBtn.title = "Open or re-focus GeoLibre's bottom Time Slider";
            sliderBtn.style.cssText =
              "padding:3px 8px;border-radius:5px;font-size:10.5px;font-weight:500;cursor:pointer;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--muted-foreground));";
            sliderBtn.addEventListener("click", () => {
              const existing = findExistingStoreLayer();
              if (existing) {
                registerAdapterForLayer(existing.id, true);
                render();
              } else {
                void loadCurrentSelection({ autoZoom: true, bindSlider: true });
              }
            });
            topRow.append(tsBadge, sliderBtn);
            body.appendChild(topRow);

            const hint = document.createElement("div");
            hint.style.cssText =
              "font-size:10.5px;color:hsl(var(--muted-foreground));line-height:1.4;";
            hint.textContent =
              isoFilter !== "ALL"
                ? `SQL table lmp_prices → full-month ${isoFilter} (${dateStr.slice(0, 7)}). Restyle colors/size anytime in Layers.`
                : `SQL table lmp_prices → full-day all-ISO (${dateStr}). Select an ISO for full-month SQL.`;
            body.appendChild(hint);

            // 2. Filters: ISO, Market, Metric
            const filterGrid = document.createElement("div");
            filterGrid.style.cssText = "display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;";

            const makeSelectField = <T extends string>(
              label: string,
              options: ReadonlyArray<{ value: T; text: string }>,
              current: T,
              onChange: (val: T) => void,
            ) => {
              const wrap = document.createElement("div");
              wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;";
              const lbl = document.createElement("label");
              lbl.textContent = label;
              lbl.style.cssText =
                "font-size:10.5px;font-weight:600;color:hsl(var(--muted-foreground));";
              const sel = document.createElement("select");
              sel.style.cssText =
                "padding:5px 6px;border-radius:6px;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));font-size:11.5px;";
              for (const o of options) {
                const opt = document.createElement("option");
                opt.value = o.value;
                opt.textContent = o.text;
                if (o.value === current) opt.selected = true;
                sel.appendChild(opt);
              }
              sel.addEventListener("change", () => onChange(sel.value as T));
              wrap.append(lbl, sel);
              return wrap;
            };

            filterGrid.append(
              makeSelectField(
                "Market / ISO",
                LMP_ISOS.map((iso) => ({ value: iso, text: iso === "ALL" ? "All Markets" : iso })),
                isoFilter,
                (val) => {
                  isoFilter = val;
                  void recomputeFromCurrentDataset({
                    autoZoom: true,
                    applyStyle: colorScaleMode === "dynamic",
                  });
                },
              ),
              makeSelectField<LmpMarketFilter>(
                "Interval",
                [
                  { value: "RT5", text: "RT5 (5-min)" },
                  { value: "RT15", text: "RT15 (15-min)" },
                  { value: "ALL", text: "All" },
                ],
                marketFilter,
                (val) => {
                  marketFilter = val;
                  void recomputeFromCurrentDataset({
                    autoZoom: false,
                    applyStyle: colorScaleMode === "dynamic",
                  });
                },
              ),
              makeSelectField<LmpMetric>(
                "Metric",
                [
                  { value: "lmp", text: "LMP ($/MWh)" },
                  { value: "congestion", text: "Congestion" },
                  { value: "loss", text: "Loss" },
                ],
                metric,
                (val) => {
                  metric = val;
                  void recomputeFromCurrentDataset({
                    autoZoom: false,
                    applyStyle: true,
                  });
                },
              ),
            );
            body.appendChild(filterGrid);

            // 3. GridStatus-style Color Scale (Fixed vs Dynamic)
            const scaleCard = document.createElement("div");
            scaleCard.style.cssText =
              "padding:8px 10px;border-radius:8px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.16);display:flex;flex-direction:column;gap:6px;";

            const scaleHeader = document.createElement("div");
            scaleHeader.style.cssText =
              "display:flex;align-items:center;justify-content:space-between;";
            const scaleLbl = document.createElement("span");
            scaleLbl.style.cssText = "font-size:11px;font-weight:600;";
            scaleLbl.textContent = "Color Scale ($/MWh)";

            const toggleWrap = document.createElement("div");
            toggleWrap.style.cssText = "display:flex;gap:4px;";
            for (const m of ["fixed", "dynamic"] as const) {
              const b = document.createElement("button");
              b.type = "button";
              b.textContent = m === "fixed" ? "Fixed" : "Dynamic";
              const active = colorScaleMode === m;
              b.style.cssText =
                "padding:2px 8px;border-radius:5px;font-size:10.5px;font-weight:600;cursor:pointer;border:1px solid " +
                (active
                  ? "hsl(var(--primary));background:hsl(var(--primary));color:hsl(var(--primary-foreground));"
                  : "hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));");
              b.addEventListener("click", () => {
                colorScaleMode = m;
                void recomputeFromCurrentDataset({ autoZoom: false, applyStyle: true });
              });
              toggleWrap.appendChild(b);
            }
            scaleHeader.append(scaleLbl, toggleWrap);

            const legendBar = document.createElement("div");
            legendBar.style.cssText =
              "height:9px;border-radius:4px;background:linear-gradient(90deg,#1e3a8a 0%,#3b82f6 14%,#f8fafc 29%,#fde68a 43%,#f59e0b 57%,#ea580c 71%,#dc2626 86%,#7f1d1d 100%);border:1px solid rgba(148,163,184,0.3);";

            const legendLabels = document.createElement("div");
            legendLabels.style.cssText =
              "display:flex;justify-content:space-between;font-size:9.5px;color:hsl(var(--muted-foreground));font-variant-numeric:tabular-nums;";
            for (let i = 0; i < activeStopValues.length; i++) {
              const s = document.createElement("span");
              const v = activeStopValues[i]!;
              s.textContent =
                i === 0 ? `<${v}` : i === activeStopValues.length - 1 ? `>${v}` : String(v);
              legendLabels.appendChild(s);
            }
            scaleCard.append(scaleHeader, legendBar, legendLabels);
            body.appendChild(scaleCard);

            // 4. Status / Error Banner
            if (errorText) {
              const errBox = document.createElement("div");
              errBox.style.cssText =
                "padding:8px 10px;border-radius:7px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.12);color:#ef4444;font-size:11.5px;";
              errBox.textContent = `⚠ ${errorText}`;
              body.appendChild(errBox);
            } else if (loading) {
              const loadBox = document.createElement("div");
              loadBox.style.cssText =
                "padding:8px 10px;border-radius:7px;border:1px solid rgba(56,189,248,0.45);background:rgba(56,189,248,0.10);color:#38bdf8;font-size:11.5px;font-weight:500;";
              loadBox.textContent = `⏳ ${statusText}`;
              body.appendChild(loadBox);
            }

            // 5. Summary & Benchmark Telemetry
            if (lastSnapshot) {
              const { stats, datasetTiming, nodesTiming } = lastSnapshot;
              const statsCard = document.createElement("div");
              statsCard.style.cssText =
                "padding:9px 10px;border-radius:8px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.18);display:flex;flex-direction:column;gap:6px;";

              const statTitleRow = document.createElement("div");
              statTitleRow.style.cssText =
                "display:flex;align-items:center;justify-content:space-between;";
              const statTitle = document.createElement("span");
              statTitle.style.cssText = "font-size:11.5px;font-weight:600;";
              statTitle.textContent = `${stats.matchedNodes.toLocaleString()} Pricing Nodes`;

              const zoomBtn = document.createElement("button");
              zoomBtn.type = "button";
              zoomBtn.textContent = "⌖ Fit";
              zoomBtn.style.cssText =
                "padding:2px 7px;border-radius:5px;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));font-size:10.5px;cursor:pointer;";
              zoomBtn.addEventListener("click", () => {
                if (lastSnapshot && cachedNodesMap) {
                  ensureStoreLayerAndApplyStates(lastSnapshot, cachedNodesMap, { autoZoom: true });
                }
              });
              statTitleRow.append(statTitle, zoomBtn);
              statsCard.appendChild(statTitleRow);

              const kpiGrid = document.createElement("div");
              kpiGrid.style.cssText =
                "display:grid;grid-template-columns:repeat(3,1fr);gap:5px;font-size:11px;";
              const kpis: Array<[string, string]> = [
                ["Median", fmtMoney(stats.medianVal)],
                ["Mean", fmtMoney(stats.meanVal)],
                ["Max", fmtMoney(stats.maxVal)],
                ["Min", fmtMoney(stats.minVal)],
                ["Neg (<$0)", stats.negativeCount.toLocaleString()],
                ["Spikes (≥$100)", stats.spikeCount.toLocaleString()],
              ];
              for (const [k, v] of kpis) {
                const cell = document.createElement("div");
                cell.style.cssText =
                  "padding:4px 6px;border-radius:5px;background:hsl(var(--background));border:1px solid hsl(var(--border)/0.6);";
                cell.innerHTML = `<div style="font-size:9.5px;color:hsl(var(--muted-foreground));">${k}</div><div style="font-weight:600;font-variant-numeric:tabular-nums;">${v}</div>`;
                kpiGrid.appendChild(cell);
              }
              statsCard.appendChild(kpiGrid);

              const bench = document.createElement("div");
              bench.style.cssText =
                "font-size:10px;color:hsl(var(--muted-foreground));line-height:1.45;border-top:1px solid hsl(var(--border)/0.6);padding-top:5px;";
              bench.innerHTML =
                `<b>Daily by_time Range:</b> ${fmtMiB(datasetTiming.bytes)} (${datasetTiming.requests} req) · ` +
                (datasetTiming.fromCache
                  ? `<span style="color:#10b981;font-weight:600;">CACHE HIT (0 ms)</span>`
                  : `${datasetTiming.fetchAndParseMs} ms`) +
                ` · Join ${stats.joinMs} ms · State ${stateUpdateMs} ms` +
                `<br/>Nodes: ${nodesTiming.rowCount.toLocaleString()} pts (${fmtMiB(nodesTiming.bytes)}, ${nodesTiming.fromCache ? "cached" : `${nodesTiming.fetchAndParseMs} ms`})`;
              statsCard.appendChild(bench);
              body.appendChild(statsCard);
            }

            // 6. Selected Node Card + 1d / 7d / Month Chart (from monthly `by_node`)
            const nodeCard = document.createElement("div");
            nodeCard.style.cssText =
              "padding:9px 10px;border-radius:8px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.14);display:flex;flex-direction:column;gap:6px;";

            if (!selectedNode) {
              nodeCard.innerHTML =
                `<div style="font-size:11.5px;font-weight:600;">Node Inspector & Price Chart</div>` +
                `<div style="font-size:11px;color:hsl(var(--muted-foreground));">Click any pricing node on the map to load its 1-day, 7-day, or full-month LMP chart from the monthly node-sorted Parquet (1 file, ~500 KiB).</div>`;
            } else {
              const hdr = document.createElement("div");
              hdr.style.cssText =
                "display:flex;align-items:flex-start;justify-content:space-between;gap:6px;";
              hdr.innerHTML =
                `<div>` +
                `<div style="font-size:12px;font-weight:700;">${selectedNode.name}</div>` +
                `<div style="font-size:10.5px;color:hsl(var(--muted-foreground));">ID ${selectedNode.priceNodeId} · ${selectedNode.iso} · ${selectedNode.market}${selectedNode.state ? ` · ${selectedNode.state}` : ""}</div>` +
                `</div>`;
              const clearBtn = document.createElement("button");
              clearBtn.type = "button";
              clearBtn.textContent = "✕";
              clearBtn.style.cssText =
                "padding:2px 6px;border-radius:5px;border:1px solid hsl(var(--border));background:transparent;color:hsl(var(--foreground));font-size:11px;cursor:pointer;";
              clearBtn.addEventListener("click", () => {
                selectedNode = null;
                nodeSeries = null;
                render();
              });
              hdr.appendChild(clearBtn);
              nodeCard.appendChild(hdr);

              const valsRow = document.createElement("div");
              valsRow.style.cssText =
                "display:grid;grid-template-columns:repeat(3,1fr);gap:5px;font-size:11px;";
              valsRow.innerHTML =
                `<div style="padding:4px 6px;border-radius:5px;background:hsl(var(--background));border:1px solid hsl(var(--border)/0.6);"><div style="font-size:9.5px;opacity:0.65;">LMP</div><div style="font-weight:700;">${fmtMoney(selectedNode.lmp)}</div></div>` +
                `<div style="padding:4px 6px;border-radius:5px;background:hsl(var(--background));border:1px solid hsl(var(--border)/0.6);"><div style="font-size:9.5px;opacity:0.65;">Congestion</div><div style="font-weight:700;">${fmtMoney(selectedNode.congestion)}</div></div>` +
                `<div style="padding:4px 6px;border-radius:5px;background:hsl(var(--background));border:1px solid hsl(var(--border)/0.6);"><div style="font-size:9.5px;opacity:0.65;">Loss</div><div style="font-weight:700;">${fmtMoney(selectedNode.loss)}</div></div>`;
              nodeCard.appendChild(valsRow);

              // 1d / 7d / Month toggle buttons
              const winRow = document.createElement("div");
              winRow.style.cssText = "display:grid;grid-template-columns:repeat(3,1fr);gap:5px;";
              const windows: Array<{ id: LmpChartWindow; label: string }> = [
                { id: "1d", label: "1 Day" },
                { id: "7d", label: "7 Days" },
                { id: "month", label: "Full Month" },
              ];
              for (const w of windows) {
                const wb = document.createElement("button");
                wb.type = "button";
                wb.disabled = nodeSeriesLoading;
                wb.textContent = w.label;
                const active = chartWindow === w.id;
                wb.style.cssText =
                  "padding:4px 6px;border-radius:5px;font-size:11px;font-weight:600;cursor:pointer;border:1px solid " +
                  (active
                    ? "hsl(var(--primary));background:hsl(var(--primary));color:hsl(var(--primary-foreground));"
                    : "hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));");
                wb.addEventListener("click", () => {
                  chartWindow = w.id;
                  void loadSelectedNodeChart();
                });
                winRow.appendChild(wb);
              }
              nodeCard.appendChild(winRow);

              if (nodeSeriesLoading) {
                const lDiv = document.createElement("div");
                lDiv.style.cssText = "font-size:11px;color:#38bdf8;padding:4px 0;";
                lDiv.textContent = `⏳ Loading ${chartWindow} series from monthly by_node Parquet…`;
                nodeCard.appendChild(lDiv);
              } else if (nodeSeriesError) {
                const eDiv = document.createElement("div");
                eDiv.style.cssText = "font-size:11px;color:#ef4444;";
                eDiv.textContent = `⚠ ${nodeSeriesError}`;
                nodeCard.appendChild(eDiv);
              } else if (nodeSeries) {
                const chartWrap = document.createElement("div");
                chartWrap.style.cssText =
                  "padding:6px;border-radius:6px;background:hsl(var(--background));border:1px solid hsl(var(--border)/0.6);";
                chartWrap.innerHTML =
                  renderSparklineSvg(nodeSeries, metric) +
                  `<div style="font-size:10px;color:hsl(var(--muted-foreground));margin-top:4px;">` +
                  `${nodeSeries.points.length.toLocaleString()} intervals (${nodeSeries.monthStr} · ${nodeSeries.isoName}) · ${fmtMiB(nodeSeries.totalBytes)} (${nodeSeries.requests} req) · ${nodeSeries.elapsedMs} ms` +
                  `</div>`;
                nodeCard.appendChild(chartWrap);
              }
            }
            body.appendChild(nodeCard);

            container.appendChild(body);
          };

          rerenderPanel = render;
          render();

          if (!lastSnapshot && !loading) {
            void loadCurrentSelection({ autoZoom: true, bindSlider: true });
          }

          return () => {
            if (timeDebounceTimer !== null) {
              clearTimeout(timeDebounceTimer);
              timeDebounceTimer = null;
            }
            if (activeAbortController) {
              activeAbortController.abort();
              activeAbortController = null;
            }
            if (paintSyncRaf !== null) {
              cancelAnimationFrame(paintSyncRaf);
              paintSyncRaf = null;
            }
            hideTooltip();
            if (tooltipEl) {
              tooltipEl.remove();
              tooltipEl = null;
            }
            if (map && typeof map.off === "function") {
              map.off("mousemove", onMouseMove);
              map.off("click", onMapClick);
              map.off("styledata", onStyleData);
            }
            rerenderPanel = null;
          };
        },
      });
    }

    api.openRightPanel?.(HITACHI_LMP_PLUGIN_ID);
  },

  deactivate(api: GeoLibreAppAPI) {
    api.closeRightPanel?.(HITACHI_LMP_PLUGIN_ID);
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    const layers = useAppStore.getState().layers;
    for (const l of layers) {
      if (
        (l.metadata as Record<string, unknown> | undefined)?.sourceKind ===
        HITACHI_LMP_SOURCE_KIND
      ) {
        api.unregisterTemporalLayer?.(l.id);
      }
    }
    if (unregisterLmpPanel) {
      unregisterLmpPanel();
      unregisterLmpPanel = null;
    }
    clearLmpCaches();
  },
};
