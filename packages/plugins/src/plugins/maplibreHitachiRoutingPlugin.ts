import { applyGroupEffects, DEFAULT_LAYER_STYLE, useAppStore, type VectorRule } from "@geolibre/core";
import {
  registerAssistantGuidance,
  registerAssistantToolSpec,
} from "../assistant-tool-registry";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { installHitachiCloudSigner } from "./gcs-protocol";
import {
  findReachablePlantsForDatacenter,
  routeBetweenSubstations,
  routePlantToDatacenter,
  searchDatacenters,
  searchPowerPlants,
  searchSubstations,
  snapClickToNearestDatacenter,
  snapClickToNearestPlant,
  snapClickToNearestSubstation,
  type DatacenterSearchItem,
  type GridRoutingResult,
  type PlantSearchItem,
  type ReachablePlantsResult,
  type RouteCorridorSummary,
  type SubstationSearchItem,
} from "./hitachi-routing-engine";

export const HITACHI_ROUTING_PLUGIN_ID = "hitachi-grid-routing";
export const HITACHI_ROUTING_SOURCE_KIND = "hitachi-grid-routing";

/**
 * True colorblind-safe palette (Blue / Bright Yellow-Gold / Jet Charcoal-Black):
 * maximally separated across BOTH the dichromatic Blue↔Yellow cone axis AND
 * luminance (0.19 vs 0.64 vs 0.01), so Protanopia, Deuteranopia, Tritanopia, and
 * grayscale vision distinguish #1, #2, and #3 effortlessly.
 */
export const ROUTE_RANK_STYLES: Readonly<
  Record<
    number,
    {
      color: string;
      textOnColor: string;
      strokeWidth: number;
      hopRadius: number;
      shortLabel: string;
    }
  >
> = {
  1: {
    color: "#0077ff", // Electric Blue (Primary #1 — vivid blue, medium luminance)
    textOnColor: "#ffffff",
    strokeWidth: 9.5,
    hopRadius: 8,
    shortLabel: "Primary (#1)",
  },
  2: {
    color: "#eab308", // Bright Gold-Yellow (Alternate #2 — high luminance yellow)
    textOnColor: "#0f172a",
    strokeWidth: 8,
    hopRadius: 7,
    shortLabel: "Alternate (#2)",
  },
  3: {
    color: "#111827", // Jet Charcoal-Black (Alternate #3 — ultra-dark luminance)
    textOnColor: "#ffffff",
    strokeWidth: 6.5,
    hopRadius: 6,
    shortLabel: "Alternate (#3)",
  },
};

export interface StoredRouteSummaryMeta {
  routeRank: number;
  totalMiles: number;
  substationCount: number;
  bounds: [number, number, number, number] | null;
}

function getRouteStyleForRank(rank: number) {
  return ROUTE_RANK_STYLES[rank] ?? ROUTE_RANK_STYLES[1]!;
}

function buildRouteVectorRules(
  routes: ReadonlyArray<Pick<RouteCorridorSummary, "routeRank" | "totalMiles">>,
  mode: "line" | "hops",
): VectorRule[] {
  const rules: VectorRule[] = routes.map((r) => {
    const st = getRouteStyleForRank(r.routeRank);
    return {
      id: `hitachi-route-rank-${r.routeRank}`,
      label: `${st.shortLabel} · ${r.totalMiles} mi`,
      filter: JSON.stringify(["==", ["to-number", ["get", "route_rank"]], r.routeRank]),
      color: st.color,
      isElse: false,
      enabled: true,
      ...(mode === "line"
        ? { strokeColor: st.color, strokeWidth: st.strokeWidth }
        : { strokeColor: "#ffffff", strokeWidth: 2.2, circleRadius: st.hopRadius }),
    };
  });
  rules.push({
    id: "hitachi-route-else",
    label: "Other",
    filter: "",
    color: "#64748b",
    isElse: true,
    enabled: false,
  });
  return rules;
}

/**
 * Reads the currently active route filter rank (`1 | 2 | 3`) from the active
 * `Grid Route` layer's `filterExpression` in the GeoLibre store, or `null` when
 * all routes are shown.
 */
export function getActiveRouteFilterRank(): number | null {
  const layers = useAppStore.getState().layers;
  const corridor = [...layers]
    .reverse()
    .find(
      (l) =>
        l.metadata?.sourceKind === HITACHI_ROUTING_SOURCE_KIND &&
        l.metadata?.routingLayerRole === "corridor",
    );
  const expr = corridor?.filterExpression;
  if (!Array.isArray(expr) || expr.length < 3) return null;
  if (expr[0] === "==" && typeof expr[2] === "number") {
    return expr[2];
  }
  return null;
}

function fitCameraToBounds(api: GeoLibreAppAPI | undefined, bounds: [number, number, number, number] | null | undefined) {
  const map = api?.getMap?.() as any;
  if (!map || !bounds) return;
  const [w, s, e, n] = bounds;
  if (Math.abs(e - w) < 0.005 && Math.abs(n - s) < 0.005) {
    map.flyTo?.({ center: [w, s], zoom: 12, duration: 1000 });
  } else if (typeof map.fitBounds === "function") {
    map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      { padding: 75, maxZoom: 12.5, duration: 1000 },
    );
  }
}

/**
 * Filters BOTH the `Grid Route` transmission line layer AND the `Substation Hops`
 * marker layer to a single `route_rank` (`1`, `2`, or `3`), or clears the filter
 * (`null`) so all alternate corridors and their substations display together.
 */
export function applyRouteRankFilter(
  rank: number | null,
  options?: { api?: GeoLibreAppAPI; fitBounds?: boolean; batchId?: string },
): void {
  const store = useAppStore.getState();
  const routingLayers = store.layers.filter(
    (l) => l.metadata?.sourceKind === HITACHI_ROUTING_SOURCE_KIND,
  );
  if (routingLayers.length === 0) return;

  const latestCorridor = [...routingLayers]
    .reverse()
    .find((l) => l.metadata?.routingLayerRole === "corridor");
  const targetBatchId =
    options?.batchId ?? (latestCorridor?.metadata?.routingBatchId as string | undefined);

  const filterExpr =
    rank === null ? null : ["==", ["to-number", ["get", "route_rank"]], rank];

  for (const layer of routingLayers) {
    const role = layer.metadata?.routingLayerRole;
    if (role !== "corridor" && role !== "hops") continue;
    if (targetBatchId && layer.metadata?.routingBatchId !== targetBatchId) continue;
    store.setLayerFilterExpression(layer.id, filterExpr);
  }

  if (options?.fitBounds && latestCorridor) {
    const summaries = (latestCorridor.metadata?.routeSummaries ?? []) as StoredRouteSummaryMeta[];
    const allBounds = (latestCorridor.metadata?.allBounds ?? null) as
      | [number, number, number, number]
      | null;
    const targetBounds =
      rank === null
        ? allBounds
        : (summaries.find((s) => s.routeRank === rank)?.bounds ?? allBounds);
    fitCameraToBounds(options.api, targetBounds);
  }
}

type RoutingMode = "plant-dc" | "find-plants" | "sub-sub";
type PickTarget = "plant" | "dc" | "start-sub" | "end-sub" | null;

let mountedRouteSwitcherMap: unknown = null;
let mountedRouteSwitcherCleanup: (() => void) | null = null;

/**
 * Mounts a compact, Floor-Picker-style on-map Route Switcher (`⚡ Route`) in the
 * top-right map control stack whenever a multi-corridor (`k > 1`) route is on
 * the map—staying available even when the right sidebar is closed to inspect the
 * Attribute Table, and hiding itself automatically when routes are cleared.
 */
function ensureOnMapRouteSwitcher(api: GeoLibreAppAPI): void {
  if (typeof document === "undefined") return;
  const map = api.getMap?.() as any;
  if (!map || mountedRouteSwitcherMap === map) return;

  if (mountedRouteSwitcherCleanup) {
    mountedRouteSwitcherCleanup();
    mountedRouteSwitcherCleanup = null;
  }

  const root = document.createElement("div");
  root.className = "maplibregl-ctrl hitachi-route-switcher-ctrl";
  root.style.cssText =
    "display:none;pointer-events:auto;min-width:136px;padding:6px;border-radius:8px;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--background)/0.94);" +
    "backdrop-filter:blur(8px);box-shadow:0 4px 14px rgba(0,0,0,0.18);" +
    "color:hsl(var(--foreground));font-family:inherit;user-select:none;";

  let lastRenderKey = "";

  const syncControlUi = () => {
    const state = useAppStore.getState();
    const effectiveLayers = applyGroupEffects(state.layers, state.layerGroups);
    const corridorLayer = [...effectiveLayers]
      .reverse()
      .find(
        (l) =>
          l.visible &&
          l.metadata?.sourceKind === HITACHI_ROUTING_SOURCE_KIND &&
          l.metadata?.routingLayerRole === "corridor",
      );
    const summaries = (corridorLayer?.metadata?.routeSummaries ?? []) as StoredRouteSummaryMeta[];
    if (!corridorLayer || summaries.length <= 1) {
      if (root.style.display !== "none") {
        root.style.display = "none";
        lastRenderKey = "";
      }
      return;
    }

    const activeRank = getActiveRouteFilterRank();
    const nextKey = `${corridorLayer.id}::${activeRank ?? "all"}::${summaries.map((s) => `${s.routeRank}:${s.totalMiles}`).join(",")}`;
    if (nextKey === lastRenderKey && root.style.display !== "none") return;
    lastRenderKey = nextKey;

    root.style.display = "flex";
    root.style.flexDirection = "column";
    root.style.gap = "4px";
    root.replaceChildren();

    const header = document.createElement("div");
    header.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:6px;padding:1px 2px 3px;border-bottom:1px solid hsl(var(--border)/0.65);";
    const title = document.createElement("span");
    title.textContent = "⚡ Corridor";
    title.style.cssText = "font-size:11px;font-weight:700;letter-spacing:0.01em;";

    const fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.textContent = "⤢ Fit";
    fitBtn.title = "Zoom map to the selected route";
    fitBtn.style.cssText =
      "padding:1px 5px;border-radius:4px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.45);color:hsl(var(--foreground));font-size:10px;font-weight:600;cursor:pointer;";
    fitBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyRouteRankFilter(getActiveRouteFilterRank(), {
        api,
        fitBounds: true,
        batchId: corridorLayer.metadata?.routingBatchId as string | undefined,
      });
    });
    header.append(title, fitBtn);
    root.appendChild(header);

    const makeRowBtn = (
      label: string,
      dotColor: string | null,
      textOnSelected: string,
      isSelected: boolean,
      onClick: () => void,
      onDblClick?: () => void,
    ) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.style.cssText =
        "display:flex;align-items:center;gap:6px;width:100%;padding:4px 7px;border-radius:5px;font-size:11px;font-weight:600;text-align:left;cursor:pointer;transition:all 0.1s;" +
        (isSelected
          ? `border:1.5px solid ${dotColor ?? "hsl(var(--primary))"};background:${dotColor ?? "hsl(var(--primary))"};color:${textOnSelected};`
          : "border:1px solid transparent;background:transparent;color:hsl(var(--foreground));");
      if (dotColor) {
        const swatch = document.createElement("span");
        swatch.style.cssText =
          `width:8px;height:8px;border-radius:999px;flex-shrink:0;background:${isSelected ? textOnSelected : dotColor};` +
          (isSelected ? "" : "box-shadow:0 0 0 1px rgba(0,0,0,0.22);");
        btn.appendChild(swatch);
      }
      const txt = document.createElement("span");
      txt.textContent = label;
      txt.style.cssText = "white-space:nowrap;";
      btn.appendChild(txt);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
      });
      if (onDblClick) {
        btn.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          onDblClick();
        });
      }
      return btn;
    };

    const batchId = corridorLayer.metadata?.routingBatchId as string | undefined;
    root.appendChild(
      makeRowBtn(
        `All (${summaries.length})`,
        null,
        "hsl(var(--primary-foreground))",
        activeRank === null,
        () => applyRouteRankFilter(null, { api, batchId }),
        () => applyRouteRankFilter(null, { api, fitBounds: true, batchId }),
      ),
    );

    for (const s of summaries) {
      const st = getRouteStyleForRank(s.routeRank);
      const selected = activeRank === s.routeRank;
      root.appendChild(
        makeRowBtn(
          `#${s.routeRank} · ${s.totalMiles} mi`,
          st.color,
          st.textOnColor,
          selected,
          () => applyRouteRankFilter(selected ? null : s.routeRank, { api, batchId }),
          () => applyRouteRankFilter(s.routeRank, { api, fitBounds: true, batchId }),
        ),
      );
    }
  };

  const control = {
    onAdd: () => root,
    onRemove: () => {
      root.remove();
    },
  };

  let added = false;
  try {
    if (typeof api.addMapControl === "function") {
      added = Boolean(api.addMapControl(control as any, "top-right"));
    }
    if (!added && typeof map.addControl === "function") {
      map.addControl(control, "top-right");
      added = true;
    }
  } catch {
    // Ignore control mount errors in headless/mock tests
  }

  if (!added) return;
  mountedRouteSwitcherMap = map;
  const unsubStore = useAppStore.subscribe(syncControlUi);
  syncControlUi();

  mountedRouteSwitcherCleanup = () => {
    unsubStore();
    try {
      if (typeof api.removeMapControl === "function") {
        api.removeMapControl(control as any);
      } else if (typeof map.removeControl === "function") {
        map.removeControl(control);
      }
    } catch {
      // Ignore cleanup errors
    }
    mountedRouteSwitcherMap = null;
  };
}

/**
 * Removes all layers created by the Hitachi Grid Routing plugin and cleans up
 * any layer groups that belonged exclusively to those routing layers.
 */
export function clearHitachiRoutingLayers(): void {
  const store = useAppStore.getState();
  const routingGroupIds = new Set<string>();
  for (const existing of [...store.layers]) {
    if (existing.metadata?.sourceKind === HITACHI_ROUTING_SOURCE_KIND) {
      if (existing.groupId) routingGroupIds.add(existing.groupId);
      store.removeLayer(existing.id);
    }
  }
  if (routingGroupIds.size > 0) {
    const remainingLayers = useAppStore.getState().layers;
    for (const groupId of routingGroupIds) {
      const stillHasChildren = remainingLayers.some((l) => l.groupId === groupId);
      if (!stillHasChildren) {
        useAppStore.getState().removeLayerGroup(groupId);
      }
    }
  }
}

/**
 * Adds the generated routing GeoJSON layers (Corridor Lines, Door-to-Door Tie-Ins,
 * and Numbered 1..N Substation Hops) to a single collapsible GeoLibre Layer Group
 * and frames the camera.
 */
export function publishRoutingLayersToMap(
  api: GeoLibreAppAPI,
  result: GridRoutingResult,
  replacePrevious = true,
): string[] {
  if (replacePrevious) {
    clearHitachiRoutingLayers();
  }
  const store = useAppStore.getState();

  const createdIds: string[] = [];
  const shortOrigin = result.originLabel.slice(0, 26);
  const shortDest = result.destinationLabel.slice(0, 26);
  const routeTitle = `${shortOrigin} → ${shortDest}`;
  const routingBatchId = `route-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const routeSummaries: StoredRouteSummaryMeta[] = result.routes.map((r) => ({
    routeRank: r.routeRank,
    totalMiles: r.totalMiles,
    substationCount: r.substationCount,
    bounds: r.bounds,
  }));
  const primaryStyle = getRouteStyleForRank(1);
  const hasAlternates = result.routes.length > 1;

  // 1. Corridor Transmission Lines (bold rule-based colors & widths by route_rank #1/#2/#3)
  if (result.corridorFeatures.features.length > 0) {
    const corridorId = store.addGeoJsonLayer(
      `Grid Route: ${routeTitle}`,
      result.corridorFeatures,
      undefined,
      null,
      {
        metadata: {
          sourceKind: HITACHI_ROUTING_SOURCE_KIND,
          routingLayerRole: "corridor",
          routingBatchId,
          routeSummaries,
          allBounds: result.bounds,
        },
      },
    );
    if (hasAlternates) {
      store.setLayerStyle(corridorId, {
        vectorStyleMode: "rule-based",
        vectorRules: buildRouteVectorRules(result.routes, "line"),
        strokeColor: primaryStyle.color,
        strokeWidth: primaryStyle.strokeWidth,
        strokeOpacity: 0.95,
      });
    } else {
      store.setLayerStyle(corridorId, {
        vectorStyleMode: "single",
        fillColor: primaryStyle.color,
        strokeColor: primaryStyle.color,
        strokeWidth: primaryStyle.strokeWidth,
        strokeOpacity: 0.95,
      });
    }
    createdIds.push(corridorId);
  }

  // 2. Dashed Door-to-Door Last-Mile Tie Lines + Endpoint Pins
  if (result.tieFeatures.features.length > 0) {
    const tieId = store.addGeoJsonLayer(
      `POI Tie-In: ${routeTitle}`,
      result.tieFeatures,
      undefined,
      null,
      {
        metadata: {
          sourceKind: HITACHI_ROUTING_SOURCE_KIND,
          routingLayerRole: "tie",
          routingBatchId,
        },
      },
    );
    store.setLayerStyle(tieId, {
      vectorStyleMode: "rule-based",
      vectorRules: [
        {
          id: "hitachi-poi-plant",
          label: "Origin (Plant)",
          filter: JSON.stringify(["==", ["get", "role"], "PLANT"]),
          color: "#f97316",
          isElse: false,
          enabled: true,
          strokeColor: "#ffffff",
          strokeWidth: 2.5,
          circleRadius: 9,
        },
        {
          id: "hitachi-poi-dc",
          label: "Destination (Data Center)",
          filter: JSON.stringify(["==", ["get", "role"], "DATACENTER"]),
          color: "#06b6d4",
          isElse: false,
          enabled: true,
          strokeColor: "#0f172a",
          strokeWidth: 3,
          circleRadius: 9.5,
        },
        {
          id: "hitachi-poi-tie-else",
          label: "POI Tie-In Connector",
          filter: "",
          color: "#475569",
          isElse: true,
          enabled: true,
          strokeColor: "#475569",
          strokeWidth: 3.5,
          circleRadius: 8,
        },
      ],
      strokeColor: "#475569",
      fillColor: "#06b6d4",
      strokeWidth: 3.5,
      strokeDash: [4, 2],
      circleRadius: 9,
      labels: {
        ...DEFAULT_LAYER_STYLE.labels,
        enabled: true,
        field: "label",
        color: "#ffffff",
        haloColor: "#0f172a",
        haloWidth: 2.2,
        size: 12.5,
        anchor: "top",
        offsetY: 0.9,
      },
    });
    createdIds.push(tieId);
  }

  // 3. Numbered 1..N Substation Hop Markers (includes hops for ALL 1..k routes!)
  if (result.hopFeatures.features.length > 0) {
    const hopsId = store.addGeoJsonLayer(
      `Substation Hops: ${routeTitle}`,
      result.hopFeatures,
      undefined,
      null,
      {
        metadata: {
          sourceKind: HITACHI_ROUTING_SOURCE_KIND,
          routingLayerRole: "hops",
          routingBatchId,
        },
      },
    );
    if (hasAlternates) {
      store.setLayerStyle(hopsId, {
        vectorStyleMode: "rule-based",
        vectorRules: buildRouteVectorRules(result.routes, "hops"),
        fillColor: primaryStyle.color,
        strokeColor: "#ffffff",
        strokeWidth: 2.2,
        circleRadius: primaryStyle.hopRadius,
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: true,
          field: "label",
          dedupe: "unique",
          color: "#f8fafc",
          haloColor: "#0f172a",
          haloWidth: 2,
          size: 11.5,
          anchor: "bottom",
          offsetY: -0.7,
        },
      });
    } else {
      store.setLayerStyle(hopsId, {
        vectorStyleMode: "single",
        fillColor: primaryStyle.color,
        strokeColor: "#ffffff",
        strokeWidth: 2.2,
        circleRadius: primaryStyle.hopRadius,
        labels: {
          ...DEFAULT_LAYER_STYLE.labels,
          enabled: true,
          field: "label",
          dedupe: "unique",
          color: "#f8fafc",
          haloColor: "#0f172a",
          haloWidth: 2,
          size: 11.5,
          anchor: "bottom",
          offsetY: -0.7,
        },
      });
    }
    createdIds.push(hopsId);
  }

  // Group all generated routing layers into one collapsible Layers-panel folder
  if (createdIds.length > 0 && typeof store.addLayerGroup === "function") {
    store.addLayerGroup(`Grid Route: ${routeTitle}`, createdIds);
  }

  // Ensure the on-map quick corridor switcher is mounted when k > 1
  ensureOnMapRouteSwitcher(api);

  // Fit camera to corridor bounds
  fitCameraToBounds(api, result.bounds);

  return createdIds;
}

export function publishReachablePlantsToMap(
  api: GeoLibreAppAPI,
  result: ReachablePlantsResult,
  replacePrevious = true,
): string | null {
  if (replacePrevious) {
    clearHitachiRoutingLayers();
  }
  const store = useAppStore.getState();
  if (result.plantFeatures.features.length === 0) return null;

  const shortDc = result.datacenterName.slice(0, 28);
  const createdIds: string[] = [];

  // 1. Subtle Dashed Spider Lines (DC Hub -> Each Reachable Plant, toggleable independently)
  const spiderFeatures = {
    type: "FeatureCollection" as const,
    features: result.plants.map((p) => ({
      type: "Feature" as const,
      properties: {
        rank: p.rank,
        datacenter_name: result.datacenterName,
        plant_id: p.plantId,
        plant_name: p.plantName,
        operating_mw: p.operatingMw,
        crow_flies_miles: p.crowFliesMiles,
        grid_score: p.gridWeightedCost,
      },
      geometry: {
        type: "LineString" as const,
        coordinates: [
          [result.dcLon, result.dcLat],
          [p.lon, p.lat],
        ],
      },
    })),
  };
  const spiderId = store.addGeoJsonLayer(
    `Spider Lines: ${shortDc}`,
    spiderFeatures,
    undefined,
    null,
    {
      metadata: {
        sourceKind: HITACHI_ROUTING_SOURCE_KIND,
        routingLayerRole: "spider",
      },
    },
  );
  store.setLayerStyle(spiderId, {
    strokeColor: "#0891b2",
    strokeWidth: 1.75,
    strokeOpacity: 0.5,
    strokeDash: [3, 3],
  });
  createdIds.push(spiderId);

  // 2. Reachable Power Plant Markers
  const layerId = store.addGeoJsonLayer(
    `Reachable Plants: ${shortDc}`,
    result.plantFeatures,
    undefined,
    null,
    {
      metadata: {
        sourceKind: HITACHI_ROUTING_SOURCE_KIND,
        routingLayerRole: "reachable-plants",
      },
    },
  );
  store.setLayerStyle(layerId, {
    fillColor: "#f97316",
    strokeColor: "#ffffff",
    strokeWidth: 2,
    circleRadius: 7,
    labels: {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "label",
      color: "#ffffff",
      haloColor: "#0f172a",
      haloWidth: 2,
      size: 11.5,
      anchor: "top",
      offsetY: 0.7,
    },
  });
  createdIds.push(layerId);

  // 3. Highlighted Target Data Center Hub Pin (drawn on top, label always visible)
  const dcHubFeatures = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: {
          role: "DATACENTER",
          datacenter_id: result.datacenterId,
          datacenter_name: result.datacenterName,
          grid_entry_substation: result.dcSubName,
          link_method: result.dcLinkMethod,
          tie_miles: result.dcTieMiles,
          reachable_plants: result.plants.length,
          label: `DC: ${result.datacenterName}`,
        },
        geometry: {
          type: "Point" as const,
          coordinates: [result.dcLon, result.dcLat],
        },
      },
    ],
  };
  const dcHubId = store.addGeoJsonLayer(
    `Target DC: ${shortDc}`,
    dcHubFeatures,
    undefined,
    null,
    {
      metadata: {
        sourceKind: HITACHI_ROUTING_SOURCE_KIND,
        routingLayerRole: "target-dc",
      },
    },
  );
  store.setLayerStyle(dcHubId, {
    fillColor: "#06b6d4",
    strokeColor: "#0f172a",
    strokeWidth: 3.5,
    circleRadius: 11,
    labels: {
      ...DEFAULT_LAYER_STYLE.labels,
      enabled: true,
      field: "label",
      allowOverlap: true,
      color: "#ffffff",
      haloColor: "#0f172a",
      haloWidth: 2.5,
      size: 13,
      anchor: "bottom",
      offsetY: -0.9,
    },
  });
  createdIds.push(dcHubId);

  if (typeof store.addLayerGroup === "function") {
    store.addLayerGroup(`Reachable Plants: ${shortDc}`, createdIds);
  }

  const map = api.getMap?.() as any;
  if (map && typeof map.fitBounds === "function") {
    let w = result.dcLon;
    let e = result.dcLon;
    let s = result.dcLat;
    let n = result.dcLat;
    for (const p of result.plants) {
      w = Math.min(w, p.lon);
      e = Math.max(e, p.lon);
      s = Math.min(s, p.lat);
      n = Math.max(n, p.lat);
    }
    map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      { padding: 75, maxZoom: 10.5, duration: 1400 },
    );
  }
  return layerId;
}

let unregisterRoutingAssistantTools: (() => void) | null = null;
let unregisterRoutingGuidance: (() => void) | null = null;
let unregisterRoutingPanel: (() => void) | null = null;

function registerHitachiRoutingAssistantTools(api: GeoLibreAppAPI): () => void {
  const disposers: Array<() => void> = [];
  try {
    disposers.push(
      registerAssistantToolSpec({
        name: "route_plant_to_datacenter",
        description:
          "Compute and map voltage-aware electric transmission line routes (k=1..3 corridors + ordered substation hops + last-mile POI ties) between a Power Plant (by name or plant_id) and a Data Center (by name or datacenterid) using DuckDB duckrouting.",
        inputSchema: {
          type: "object",
          properties: {
            plant: {
              type: "string",
              description: "Power plant name or integer plant_id (e.g. 'Tenaska Frontier' or '2107').",
            },
            datacenter: {
              type: "string",
              description: "Data center name or integer datacenterid (e.g. 'Delta Forge 1' or 'Project Dorothy').",
            },
            k: {
              type: "number",
              description: "Number of shortest routes to compute (1 to 3, default 1).",
            },
            minKv: {
              type: "number",
              description: "Minimum transmission voltage in kV (default 0; e.g. 115, 230, 345).",
            },
            includeProposed: {
              type: "boolean",
              description: "Whether to allow proposed/under-construction lines and substations (default false).",
            },
            fallbackDcMiles: {
              type: "number",
              description: "Fallback search radius in miles when the datacenter has no verified substation link (default 10).",
            },
          },
          required: ["plant", "datacenter"],
        },
        callback: async (rawInput: unknown) => {
          const input = (rawInput ?? {}) as {
            plant: string;
            datacenter: string;
            k?: number;
            minKv?: number;
            includeProposed?: boolean;
            fallbackDcMiles?: number;
          };
          const plants = await searchPowerPlants(String(input.plant), 5);
          if (plants.length === 0) {
            throw new Error(`No power plant found matching "${input.plant}".`);
          }
          const dcs = await searchDatacenters(String(input.datacenter), 5);
          if (dcs.length === 0) {
            throw new Error(`No data center found matching "${input.datacenter}".`);
          }
          const result = await routePlantToDatacenter({
            plantId: plants[0]!.plantId,
            datacenterId: dcs[0]!.datacenterId,
            k: input.k ?? 1,
            minKv: input.minKv ?? 0,
            includeProposed: input.includeProposed ?? false,
            fallbackDcMiles: input.fallbackDcMiles ?? 10,
          });
          publishRoutingLayersToMap(api, result, true);
          return {
            ok: true,
            plant: result.originLabel,
            datacenter: result.destinationLabel,
            dcLinkMethod: result.dcLinkMethod,
            dcTieMiles: result.dcTieMiles,
            routes: result.routes.map((r) => ({
              routeRank: r.routeRank,
              totalMiles: r.totalMiles,
              substationCount: r.substationCount,
              voltageStepCount: r.voltageStepCount,
              voltagesKv: r.voltagesKv,
              routeSummary: r.routeSummary,
            })),
          };
        },
      }),
    );

    disposers.push(
      registerAssistantToolSpec({
        name: "find_plants_for_datacenter",
        description:
          "Discover and map all grid-reachable Power Plants over the electric transmission network within maxMiles of a Data Center (using duckrouting_driving_distance), ranked by impedance-weighted grid distance.",
        inputSchema: {
          type: "object",
          properties: {
            datacenter: {
              type: "string",
              description: "Data center name or integer datacenterid (e.g. 'Project Dorothy' or '3137877').",
            },
            maxMiles: {
              type: "number",
              description: "Maximum grid search distance in miles (default 75).",
            },
            minPlantMw: {
              type: "number",
              description: "Minimum power plant capacity in MW (default 50).",
            },
            minKv: {
              type: "number",
              description: "Minimum transmission voltage in kV (default 115).",
            },
            includeProposed: {
              type: "boolean",
              description: "Include proposed plants and grid lines (default false).",
            },
            fallbackDcMiles: {
              type: "number",
              description: "Fallback substation snap radius in miles if unverified (default 10).",
            },
          },
          required: ["datacenter"],
        },
        callback: async (rawInput: unknown) => {
          const input = (rawInput ?? {}) as {
            datacenter: string;
            maxMiles?: number;
            minPlantMw?: number;
            minKv?: number;
            includeProposed?: boolean;
            fallbackDcMiles?: number;
          };
          const dcs = await searchDatacenters(String(input.datacenter), 5);
          if (dcs.length === 0) {
            throw new Error(`No data center found matching "${input.datacenter}".`);
          }
          const result = await findReachablePlantsForDatacenter({
            datacenterId: dcs[0]!.datacenterId,
            maxMiles: input.maxMiles ?? 75,
            minPlantMw: input.minPlantMw ?? 50,
            minKv: input.minKv ?? 115,
            includeProposed: input.includeProposed ?? false,
            fallbackDcMiles: input.fallbackDcMiles ?? 10,
          });
          publishReachablePlantsToMap(api, result, true);
          return {
            ok: true,
            datacenter: result.datacenterName,
            dcSubstation: result.dcSubName,
            dcLinkMethod: result.dcLinkMethod,
            reachablePlantsCount: result.plants.length,
            topPlants: result.plants.slice(0, 10),
          };
        },
      }),
    );

    disposers.push(
      registerAssistantToolSpec({
        name: "route_substations",
        description:
          "Compute and map voltage-aware electric transmission line routes between two Substations (by name or substation/entity_id).",
        inputSchema: {
          type: "object",
          properties: {
            startSubstation: {
              type: "string",
              description: "Origin substation name or integer entity_id.",
            },
            endSubstation: {
              type: "string",
              description: "Destination substation name or integer entity_id.",
            },
            k: {
              type: "number",
              description: "Number of shortest routes to compute (1 to 3, default 1).",
            },
            minKv: {
              type: "number",
              description: "Minimum transmission voltage in kV (default 0).",
            },
            includeProposed: {
              type: "boolean",
              description: "Include proposed lines/substations (default false).",
            },
          },
          required: ["startSubstation", "endSubstation"],
        },
        callback: async (rawInput: unknown) => {
          const input = (rawInput ?? {}) as {
            startSubstation: string;
            endSubstation: string;
            k?: number;
            minKv?: number;
            includeProposed?: boolean;
          };
          const s1 = await searchSubstations(String(input.startSubstation), 5);
          if (s1.length === 0) {
            throw new Error(`No substation found matching "${input.startSubstation}".`);
          }
          const s2 = await searchSubstations(String(input.endSubstation), 5);
          if (s2.length === 0) {
            throw new Error(`No substation found matching "${input.endSubstation}".`);
          }
          const result = await routeBetweenSubstations({
            startSubNodeId: s1[0]!.subNodeId,
            endSubNodeId: s2[0]!.subNodeId,
            k: input.k ?? 1,
            minKv: input.minKv ?? 0,
            includeProposed: input.includeProposed ?? false,
          });
          publishRoutingLayersToMap(api, result, true);
          return {
            ok: true,
            startSubstation: result.originLabel,
            endSubstation: result.destinationLabel,
            routes: result.routes.map((r) => ({
              routeRank: r.routeRank,
              totalMiles: r.totalMiles,
              substationCount: r.substationCount,
              voltageStepCount: r.voltageStepCount,
              voltagesKv: r.voltagesKv,
              routeSummary: r.routeSummary,
            })),
          };
        },
      }),
    );

    unregisterRoutingGuidance?.();
    unregisterRoutingGuidance = registerAssistantGuidance(
      [
        "## Hitachi Energy Grid Transmission Routing Tools",
        "- Call `route_plant_to_datacenter` when the user asks to route transmission lines between a Power Plant and a Data Center.",
        "- Call `find_plants_for_datacenter` when the user asks which power plants can supply or reach a Data Center along the transmission grid.",
        "- Call `route_substations` when the user asks to trace transmission paths between two substations.",
      ].join("\n"),
      HITACHI_ROUTING_PLUGIN_ID,
    );
  } catch (err) {
    console.warn("[Hitachi Grid Routing] Failed to register assistant tools:", err);
  }

  return () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}

export const maplibreHitachiRoutingPlugin: GeoLibrePlugin = {
  id: HITACHI_ROUTING_PLUGIN_ID,
  name: "Hitachi Grid Routing",
  version: "1.0.0",
  restoresPanelCollapseState: true,

  activate(api: GeoLibreAppAPI) {
    installHitachiCloudSigner();
    ensureOnMapRouteSwitcher(api);
    unregisterRoutingAssistantTools?.();
    unregisterRoutingAssistantTools = registerHitachiRoutingAssistantTools(api);

    let mode: RoutingMode = "plant-dc";
    let selectedPlant: PlantSearchItem | null = null;
    let selectedDc: DatacenterSearchItem | null = null;
    let selectedStartSub: SubstationSearchItem | null = null;
    let selectedEndSub: SubstationSearchItem | null = null;

    let kRoutes = 1;
    let minKv = 115;
    let fallbackDcMiles = 10;
    let maxSearchMiles = 75;
    let minPlantMw = 50;
    let includeProposed = false;
    let replacePrevious = true;

    let activePickTarget: PickTarget = null;
    let busyMessage: string | null = null;
    let errorMessage: string | null = null;
    let lastRouteResult: GridRoutingResult | null = null;
    let selectedRouteRank = 1;
    let lastReachableResult: ReachablePlantsResult | null = null;

    let mapClickCleanup: (() => void) | null = null;
    let rerenderPanel: (() => void) | null = null;

    const disarmMapPicker = () => {
      activePickTarget = null;
      if (mapClickCleanup) {
        mapClickCleanup();
        mapClickCleanup = null;
      }
      const map = api.getMap?.() as any;
      const canvas = map?.getCanvas?.();
      if (canvas?.style) {
        canvas.style.cursor = "";
      }
    };

    const armMapPicker = (target: Exclude<PickTarget, null>) => {
      if (activePickTarget === target) {
        disarmMapPicker();
        rerenderPanel?.();
        return;
      }
      disarmMapPicker();
      activePickTarget = target;
      const map = api.getMap?.() as any;
      if (!map || typeof map.on !== "function") {
        errorMessage = "Map is not ready yet.";
        activePickTarget = null;
        rerenderPanel?.();
        return;
      }
      const canvas = map.getCanvas?.();
      if (canvas?.style) {
        canvas.style.cursor = "crosshair";
      }

      const onMapClick = async (ev: any) => {
        const lng = Number(ev?.lngLat?.lng);
        const lat = Number(ev?.lngLat?.lat);
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
        const currentTarget = activePickTarget;
        disarmMapPicker();
        errorMessage = null;
        busyMessage = "Snapping map click to nearest grid asset…";
        rerenderPanel?.();

        try {
          // Check rendered feature IDs at the click pixel first if a catalog layer is visible
          let hitProps: Record<string, unknown> | null = null;
          if (ev?.point && typeof map.queryRenderedFeatures === "function") {
            const pad = 6;
            const bbox = [
              [ev.point.x - pad, ev.point.y - pad],
              [ev.point.x + pad, ev.point.y + pad],
            ];
            const hits = map.queryRenderedFeatures(bbox) || [];
            for (const h of hits) {
              const p = h?.properties || {};
              if (currentTarget === "plant" && p.plant_id != null) {
                hitProps = p;
                break;
              }
              if (currentTarget === "dc" && p.datacenterid != null) {
                hitProps = p;
                break;
              }
              if (
                (currentTarget === "start-sub" || currentTarget === "end-sub") &&
                (p.entity_id != null || p.substation_id != null || p.sub_node_id != null)
              ) {
                hitProps = p;
                break;
              }
            }
          }

          if (currentTarget === "plant") {
            if (hitProps?.plant_id != null) {
              const found = await searchPowerPlants(String(hitProps.plant_id), 1);
              selectedPlant = found[0] ?? (await snapClickToNearestPlant(lng, lat, 25));
            } else {
              selectedPlant = await snapClickToNearestPlant(lng, lat, 25);
            }
            if (!selectedPlant) {
              errorMessage = "No power plant found within 25 miles of that click.";
            }
          } else if (currentTarget === "dc") {
            if (hitProps?.datacenterid != null) {
              const found = await searchDatacenters(String(hitProps.datacenterid), 1);
              selectedDc = found[0] ?? (await snapClickToNearestDatacenter(lng, lat, 25));
            } else {
              selectedDc = await snapClickToNearestDatacenter(lng, lat, 25);
            }
            if (!selectedDc) {
              errorMessage = "No data center found within 25 miles of that click.";
            }
          } else if (currentTarget === "start-sub" || currentTarget === "end-sub") {
            const subId = hitProps?.sub_node_id ?? hitProps?.substation_id ?? hitProps?.entity_id;
            let snapped: SubstationSearchItem | null = null;
            if (subId != null) {
              const found = await searchSubstations(String(subId), 1);
              snapped = found[0] ?? null;
            }
            if (!snapped) {
              snapped = await snapClickToNearestSubstation(lng, lat, 25);
            }
            if (!snapped) {
              errorMessage = "No substation found within 25 miles of that click.";
            } else if (currentTarget === "start-sub") {
              selectedStartSub = snapped;
            } else {
              selectedEndSub = snapped;
            }
          }
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        } finally {
          busyMessage = null;
          rerenderPanel?.();
        }
      };

      map.on("click", onMapClick);
      mapClickCleanup = () => {
        try {
          map.off("click", onMapClick);
        } catch {
          // Ignore
        }
      };
      rerenderPanel?.();
    };

    const runAction = async () => {
      disarmMapPicker();
      errorMessage = null;
      try {
        if (mode === "plant-dc") {
          if (!selectedPlant || !selectedDc) {
            errorMessage = "Select both a Power Plant and a Data Center first.";
            rerenderPanel?.();
            return;
          }
          busyMessage = `Routing ${selectedPlant.plantName} → ${selectedDc.datacenterName}…`;
          rerenderPanel?.();
          const res = await routePlantToDatacenter({
            plantId: selectedPlant.plantId,
            datacenterId: selectedDc.datacenterId,
            k: kRoutes,
            minKv,
            includeProposed,
            fallbackDcMiles,
          });
          lastRouteResult = res;
          selectedRouteRank = res.routes[0]?.routeRank ?? 1;
          lastReachableResult = null;
          publishRoutingLayersToMap(api, res, replacePrevious);
        } else if (mode === "find-plants") {
          if (!selectedDc) {
            errorMessage = "Select a Data Center first.";
            rerenderPanel?.();
            return;
          }
          busyMessage = `Searching grid within ${maxSearchMiles} mi of ${selectedDc.datacenterName}…`;
          rerenderPanel?.();
          const res = await findReachablePlantsForDatacenter({
            datacenterId: selectedDc.datacenterId,
            maxMiles: maxSearchMiles,
            minPlantMw,
            minKv,
            includeProposed,
            fallbackDcMiles,
            limit: 25,
          });
          lastReachableResult = res;
          lastRouteResult = null;
          publishReachablePlantsToMap(api, res, replacePrevious);
        } else {
          if (!selectedStartSub || !selectedEndSub) {
            errorMessage = "Select both an Origin Substation and a Destination Substation.";
            rerenderPanel?.();
            return;
          }
          busyMessage = `Routing ${selectedStartSub.name} → ${selectedEndSub.name}…`;
          rerenderPanel?.();
          const res = await routeBetweenSubstations({
            startSubNodeId: selectedStartSub.subNodeId,
            endSubNodeId: selectedEndSub.subNodeId,
            k: kRoutes,
            minKv,
            includeProposed,
          });
          lastRouteResult = res;
          selectedRouteRank = res.routes[0]?.routeRank ?? 1;
          lastReachableResult = null;
          publishRoutingLayersToMap(api, res, replacePrevious);
        }
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
      } finally {
        busyMessage = null;
        rerenderPanel?.();
      }
    };

    if (!unregisterRoutingPanel && api.registerRightPanel) {
      unregisterRoutingPanel = api.registerRightPanel({
        id: HITACHI_ROUTING_PLUGIN_ID,
        title: "Grid Routing",
        dock: "replace-style",
        defaultWidth: 390,
        deactivatePluginOnClose: true,
        render(container: HTMLElement) {
        container.style.cssText =
          "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:inherit;color:hsl(var(--foreground));background:hsl(var(--background));";

        const buildSearchBox = <T>(opts: {
          label: string;
          placeholder: string;
          selectedText: string | null;
          selectedBadge?: { text: string; tone: "ok" | "warn" | "muted" } | null;
          pickTarget: Exclude<PickTarget, null>;
          onSearch: (q: string) => Promise<T[]>;
          formatItem: (item: T) => { title: string; subtitle: string };
          onSelect: (item: T) => void;
          onClear: () => void;
        }): HTMLElement => {
          const wrap = document.createElement("div");
          wrap.style.cssText = "display:flex;flex-direction:column;gap:5px;position:relative;";

          const headerRow = document.createElement("div");
          headerRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";

          const lbl = document.createElement("label");
          lbl.textContent = opts.label;
          lbl.style.cssText = "font-size:11.5px;font-weight:600;color:hsl(var(--foreground));";

          const pickBtn = document.createElement("button");
          pickBtn.type = "button";
          const isArmed = activePickTarget === opts.pickTarget;
          pickBtn.textContent = isArmed ? "✕ Cancel Map Click" : "🎯 Pick on Map";
          pickBtn.style.cssText =
            "padding:2px 8px;border-radius:6px;font-size:11px;font-weight:500;cursor:pointer;border:1px solid " +
            (isArmed
              ? "#06b6d4;background:#06b6d4;color:#0f172a;"
              : "hsl(var(--border));background:hsl(var(--muted)/0.4);color:hsl(var(--foreground));");
          pickBtn.addEventListener("click", () => armMapPicker(opts.pickTarget));

          headerRow.append(lbl, pickBtn);
          wrap.appendChild(headerRow);

          if (opts.selectedText) {
            const pill = document.createElement("div");
            pill.style.cssText =
              "display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 9px;border-radius:7px;border:1px solid hsl(var(--primary)/0.45);background:hsl(var(--primary)/0.08);font-size:12px;";
            const left = document.createElement("div");
            left.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0;";
            const nameSpan = document.createElement("div");
            nameSpan.textContent = opts.selectedText;
            nameSpan.style.cssText = "font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
            left.appendChild(nameSpan);

            if (opts.selectedBadge) {
              const badge = document.createElement("span");
              badge.textContent = opts.selectedBadge.text;
              const badgeColor =
                opts.selectedBadge.tone === "ok"
                  ? "#10b981"
                  : opts.selectedBadge.tone === "warn"
                    ? "#f59e0b"
                    : "hsl(var(--muted-foreground))";
              badge.style.cssText = `font-size:10.5px;color:${badgeColor};font-weight:500;`;
              left.appendChild(badge);
            }

            const clearBtn = document.createElement("button");
            clearBtn.type = "button";
            clearBtn.textContent = "✕";
            clearBtn.title = "Clear selection";
            clearBtn.style.cssText =
              "border:none;background:transparent;color:hsl(var(--muted-foreground));cursor:pointer;font-size:12px;padding:2px 4px;";
            clearBtn.addEventListener("click", () => {
              opts.onClear();
              rerenderPanel?.();
            });
            pill.append(left, clearBtn);
            wrap.appendChild(pill);
            return wrap;
          }

          const input = document.createElement("input");
          input.type = "text";
          input.placeholder = opts.placeholder;
          input.style.cssText =
            "width:100%;box-sizing:border-box;padding:7px 9px;border-radius:7px;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));font-size:12px;outline:none;";

          const dropdown = document.createElement("div");
          dropdown.style.cssText =
            "display:none;flex-direction:column;max-height:190px;overflow-y:auto;border:1px solid hsl(var(--border));border-radius:7px;background:hsl(var(--popover, var(--background)));box-shadow:0 8px 20px rgba(0,0,0,0.28);z-index:30;";

          let debounceTimer: ReturnType<typeof setTimeout> | null = null;
          const triggerSearch = (q: string) => {
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(async () => {
              dropdown.style.display = "flex";
              dropdown.innerHTML = `<div style="padding:8px 10px;font-size:11.5px;color:hsl(var(--muted-foreground));">Searching DuckDB…</div>`;
              try {
                const items = await opts.onSearch(q);
                dropdown.replaceChildren();
                if (items.length === 0) {
                  dropdown.innerHTML = `<div style="padding:8px 10px;font-size:11.5px;color:hsl(var(--muted-foreground));">No matching records.</div>`;
                  return;
                }
                for (const item of items) {
                  const formatted = opts.formatItem(item);
                  const row = document.createElement("button");
                  row.type = "button";
                  row.style.cssText =
                    "display:flex;flex-direction:column;align-items:flex-start;gap:1px;padding:6px 10px;border:none;border-bottom:1px solid hsl(var(--border)/0.5);background:transparent;color:hsl(var(--foreground));text-align:left;cursor:pointer;width:100%;";
                  const tEl = document.createElement("div");
                  tEl.textContent = formatted.title;
                  tEl.style.cssText = "font-size:12px;font-weight:600;";
                  const sEl = document.createElement("div");
                  sEl.textContent = formatted.subtitle;
                  sEl.style.cssText = "font-size:10.5px;color:hsl(var(--muted-foreground));";
                  row.append(tEl, sEl);
                  row.addEventListener("mousedown", (e) => {
                    e.preventDefault();
                    opts.onSelect(item);
                    rerenderPanel?.();
                  });
                  dropdown.appendChild(row);
                }
              } catch (err) {
                dropdown.innerHTML = `<div style="padding:8px 10px;font-size:11.5px;color:#ef4444;">${err instanceof Error ? err.message : String(err)}</div>`;
              }
            }, 180);
          };

          input.addEventListener("focus", () => triggerSearch(input.value));
          input.addEventListener("input", () => triggerSearch(input.value));
          input.addEventListener("blur", () => {
            setTimeout(() => {
              dropdown.style.display = "none";
            }, 160);
          });

          wrap.append(input, dropdown);
          return wrap;
        };

        const render = () => {
          container.replaceChildren();

          // Top Mode Tabs
          const tabsBar = document.createElement("div");
          tabsBar.style.cssText =
            "display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:10px 12px 8px;border-bottom:1px solid hsl(var(--border));background:hsl(var(--muted)/0.2);";

          const modes: Array<{ id: RoutingMode; label: string }> = [
            { id: "plant-dc", label: "⚡ Plant ↔ DC" },
            { id: "find-plants", label: "🔍 Find Plants" },
            { id: "sub-sub", label: "🔌 Sub ↔ Sub" },
          ];
          for (const mTab of modes) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.textContent = mTab.label;
            const active = mode === mTab.id;
            btn.style.cssText =
              "padding:6px 4px;border-radius:6px;font-size:11.5px;font-weight:600;cursor:pointer;transition:all 0.12s;border:1px solid " +
              (active
                ? "hsl(var(--primary));background:hsl(var(--primary));color:hsl(var(--primary-foreground));"
                : "transparent;background:transparent;color:hsl(var(--muted-foreground));");
            btn.addEventListener("click", () => {
              disarmMapPicker();
              mode = mTab.id;
              errorMessage = null;
              render();
            });
            tabsBar.appendChild(btn);
          }
          container.appendChild(tabsBar);

          // Scrollable Body
          const body = document.createElement("div");
          body.style.cssText =
            "flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:12px;";

          if (activePickTarget) {
            const banner = document.createElement("div");
            banner.style.cssText =
              "padding:8px 10px;border-radius:7px;background:rgba(6,182,212,0.14);border:1px solid #06b6d4;font-size:11.5px;font-weight:500;color:#22d3ee;";
            const targetName =
              activePickTarget === "plant"
                ? "Power Plant"
                : activePickTarget === "dc"
                  ? "Data Center"
                  : "Substation";
            banner.textContent = `🎯 Click anywhere near a ${targetName} on the map…`;
            body.appendChild(banner);
          }

          // Endpoint Inputs by Mode
          if (mode === "plant-dc") {
            body.appendChild(
              buildSearchBox<PlantSearchItem>({
                label: "Origin Power Plant",
                placeholder: "Search plant name, ID, or state (e.g. Tenaska)…",
                selectedText: selectedPlant
                  ? `${selectedPlant.plantName} (${selectedPlant.state || "US"} · ${Math.round(selectedPlant.operatingMw || selectedPlant.plannedMw)} MW)`
                  : null,
                selectedBadge: selectedPlant
                  ? { text: `POI: ${selectedPlant.substationName}`, tone: "muted" }
                  : null,
                pickTarget: "plant",
                onSearch: (q) => searchPowerPlants(q, 20),
                formatItem: (p) => ({
                  title: `${p.plantName} (${p.state || "US"})`,
                  subtitle: `${Math.round(p.operatingMw)} MW op${p.plannedMw > 0 ? ` + ${Math.round(p.plannedMw)} MW planned` : ""} · POI: ${p.substationName}`,
                }),
                onSelect: (p) => {
                  selectedPlant = p;
                },
                onClear: () => {
                  selectedPlant = null;
                },
              }),
            );

            body.appendChild(
              buildSearchBox<DatacenterSearchItem>({
                label: "Destination Data Center",
                placeholder: "Search campus, operator, city, or ID…",
                selectedText: selectedDc
                  ? `${selectedDc.datacenterName} (${selectedDc.state || "US"}${selectedDc.demandMw > 0 ? ` · ${Math.round(selectedDc.demandMw)} MW` : ""})`
                  : null,
                selectedBadge: selectedDc
                  ? selectedDc.verifiedSubNodeId != null
                    ? {
                        text: `✓ Verified Link: ${selectedDc.verifiedSubstationName || "Substation"}`,
                        tone: "ok",
                      }
                    : {
                        text: `⚡ Unverified — will snap within ${fallbackDcMiles} mi`,
                        tone: "warn",
                      }
                  : null,
                pickTarget: "dc",
                onSearch: (q) => searchDatacenters(q, 20),
                formatItem: (d) => ({
                  title: `${d.datacenterName}${d.verifiedSubNodeId != null ? " ✓" : ""}`,
                  subtitle: `${d.operator || "Unknown Op"} · ${d.city ? `${d.city}, ` : ""}${d.state} · ${d.status}${d.demandMw > 0 ? ` · ${Math.round(d.demandMw)} MW` : ""}`,
                }),
                onSelect: (d) => {
                  selectedDc = d;
                },
                onClear: () => {
                  selectedDc = null;
                },
              }),
            );
          } else if (mode === "find-plants") {
            body.appendChild(
              buildSearchBox<DatacenterSearchItem>({
                label: "Target Data Center",
                placeholder: "Search data center name, operator, or city…",
                selectedText: selectedDc
                  ? `${selectedDc.datacenterName} (${selectedDc.state || "US"}${selectedDc.demandMw > 0 ? ` · ${Math.round(selectedDc.demandMw)} MW` : ""})`
                  : null,
                selectedBadge: selectedDc
                  ? selectedDc.verifiedSubNodeId != null
                    ? {
                        text: `✓ Verified Link: ${selectedDc.verifiedSubstationName || "Substation"}`,
                        tone: "ok",
                      }
                    : {
                        text: `⚡ Unverified — will snap within ${fallbackDcMiles} mi`,
                        tone: "warn",
                      }
                  : null,
                pickTarget: "dc",
                onSearch: (q) => searchDatacenters(q, 20),
                formatItem: (d) => ({
                  title: `${d.datacenterName}${d.verifiedSubNodeId != null ? " ✓" : ""}`,
                  subtitle: `${d.operator || "Unknown Op"} · ${d.city ? `${d.city}, ` : ""}${d.state} · ${d.demandMw > 0 ? `${Math.round(d.demandMw)} MW` : d.status}`,
                }),
                onSelect: (d) => {
                  selectedDc = d;
                },
                onClear: () => {
                  selectedDc = null;
                },
              }),
            );
          } else {
            body.appendChild(
              buildSearchBox<SubstationSearchItem>({
                label: "Origin Substation",
                placeholder: "Search substation name, owner, state, or ID…",
                selectedText: selectedStartSub
                  ? `${selectedStartSub.name} (${selectedStartSub.state || "US"} · ${selectedStartSub.maxVoltageKv} kV)`
                  : null,
                selectedBadge: selectedStartSub
                  ? { text: selectedStartSub.owner || `Node #${selectedStartSub.subNodeId}`, tone: "muted" }
                  : null,
                pickTarget: "start-sub",
                onSearch: (q) => searchSubstations(q, 20),
                formatItem: (s) => ({
                  title: `${s.name} (${s.state || "US"} · ${s.maxVoltageKv} kV)`,
                  subtitle: `${s.owner || "Utility"} · ID ${s.substationId ?? s.subNodeId}`,
                }),
                onSelect: (s) => {
                  selectedStartSub = s;
                },
                onClear: () => {
                  selectedStartSub = null;
                },
              }),
            );

            body.appendChild(
              buildSearchBox<SubstationSearchItem>({
                label: "Destination Substation",
                placeholder: "Search substation name, owner, state, or ID…",
                selectedText: selectedEndSub
                  ? `${selectedEndSub.name} (${selectedEndSub.state || "US"} · ${selectedEndSub.maxVoltageKv} kV)`
                  : null,
                selectedBadge: selectedEndSub
                  ? { text: selectedEndSub.owner || `Node #${selectedEndSub.subNodeId}`, tone: "muted" }
                  : null,
                pickTarget: "end-sub",
                onSearch: (q) => searchSubstations(q, 20),
                formatItem: (s) => ({
                  title: `${s.name} (${s.state || "US"} · ${s.maxVoltageKv} kV)`,
                  subtitle: `${s.owner || "Utility"} · ID ${s.substationId ?? s.subNodeId}`,
                }),
                onSelect: (s) => {
                  selectedEndSub = s;
                },
                onClear: () => {
                  selectedEndSub = null;
                },
              }),
            );
          }

          // Parameters Grid
          const paramsGrid = document.createElement("div");
          paramsGrid.style.cssText =
            "display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px;border-radius:8px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.2);";

          const makeSelect = (
            labelText: string,
            options: Array<{ value: number; label: string }>,
            current: number,
            onChange: (val: number) => void,
          ) => {
            const cell = document.createElement("div");
            cell.style.cssText = "display:flex;flex-direction:column;gap:4px;";
            const l = document.createElement("label");
            l.textContent = labelText;
            l.style.cssText = "font-size:10.5px;font-weight:600;color:hsl(var(--muted-foreground));";
            const sel = document.createElement("select");
            sel.style.cssText =
              "padding:5px 6px;border-radius:6px;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));font-size:11.5px;";
            for (const opt of options) {
              const o = document.createElement("option");
              o.value = String(opt.value);
              o.textContent = opt.label;
              if (opt.value === current) o.selected = true;
              sel.appendChild(o);
            }
            sel.addEventListener("change", () => {
              onChange(Number(sel.value));
              render();
            });
            cell.append(l, sel);
            return cell;
          };

          if (mode === "find-plants") {
            paramsGrid.appendChild(
              makeSelect(
                "Max Grid Distance",
                [
                  { value: 25, label: "25 miles" },
                  { value: 50, label: "50 miles" },
                  { value: 75, label: "75 miles" },
                  { value: 125, label: "125 miles" },
                  { value: 200, label: "200 miles" },
                ],
                maxSearchMiles,
                (v) => {
                  maxSearchMiles = v;
                },
              ),
            );
            paramsGrid.appendChild(
              makeSelect(
                "Min Plant Size",
                [
                  { value: 10, label: "10+ MW" },
                  { value: 50, label: "50+ MW" },
                  { value: 100, label: "100+ MW" },
                  { value: 250, label: "250+ MW" },
                  { value: 500, label: "500+ MW" },
                ],
                minPlantMw,
                (v) => {
                  minPlantMw = v;
                },
              ),
            );
          } else {
            paramsGrid.appendChild(
              makeSelect(
                "Alternate Corridors",
                [
                  { value: 1, label: "1 (Primary only)" },
                  { value: 2, label: "2 (+1 Backup)" },
                  { value: 3, label: "3 (+2 Backups)" },
                ],
                kRoutes,
                (v) => {
                  kRoutes = v;
                },
              ),
            );
          }

          paramsGrid.appendChild(
            makeSelect(
              "Minimum Voltage",
              [
                { value: 0, label: "Any voltage" },
                { value: 69, label: "69+ kV" },
                { value: 115, label: "115+ kV" },
                { value: 230, label: "230+ kV" },
                { value: 345, label: "345+ kV" },
                { value: 500, label: "500+ kV" },
              ],
              minKv,
              (v) => {
                minKv = v;
              },
            ),
          );

          if (mode !== "sub-sub") {
            paramsGrid.appendChild(
              makeSelect(
                "DC Fallback Snap",
                [
                  { value: 5, label: "5 miles" },
                  { value: 10, label: "10 miles" },
                  { value: 25, label: "25 miles" },
                  { value: 50, label: "50 miles" },
                ],
                fallbackDcMiles,
                (v) => {
                  fallbackDcMiles = v;
                },
              ),
            );
          }
          body.appendChild(paramsGrid);

          // Checkboxes
          const togglesWrap = document.createElement("div");
          togglesWrap.style.cssText = "display:flex;flex-direction:column;gap:6px;font-size:11.5px;";

          const makeToggle = (labelTxt: string, checked: boolean, onChange: (c: boolean) => void) => {
            const row = document.createElement("label");
            row.style.cssText = "display:flex;align-items:center;gap:7px;cursor:pointer;";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = checked;
            cb.addEventListener("change", () => onChange(cb.checked));
            const span = document.createElement("span");
            span.textContent = labelTxt;
            row.append(cb, span);
            return row;
          };

          togglesWrap.append(
            makeToggle("Include proposed / under-construction grid assets", includeProposed, (c) => {
              includeProposed = c;
            }),
            makeToggle("Replace previous routing layers on map", replacePrevious, (c) => {
              replacePrevious = c;
            }),
          );
          body.appendChild(togglesWrap);

          // Primary Run Button + Clear Button
          const actionsRow = document.createElement("div");
          actionsRow.style.cssText = "display:flex;gap:8px;";

          const runBtn = document.createElement("button");
          runBtn.type = "button";
          runBtn.disabled = Boolean(busyMessage);
          runBtn.textContent = busyMessage
            ? "Running duckrouting…"
            : mode === "find-plants"
              ? "🔍 Find Reachable Power Plants"
              : "⚡ Compute Transmission Route";
          runBtn.style.cssText =
            "flex:1;padding:9px 12px;border-radius:7px;border:none;font-size:12.5px;font-weight:600;cursor:pointer;background:hsl(var(--primary));color:hsl(var(--primary-foreground));opacity:" +
            (busyMessage ? "0.65" : "1");
          runBtn.addEventListener("click", () => void runAction());
          actionsRow.appendChild(runBtn);

          const clearLayersBtn = document.createElement("button");
          clearLayersBtn.type = "button";
          clearLayersBtn.textContent = "Clear";
          clearLayersBtn.title = "Remove generated routing layers from the map";
          clearLayersBtn.style.cssText =
            "padding:9px 11px;border-radius:7px;border:1px solid hsl(var(--border));background:transparent;color:hsl(var(--muted-foreground));font-size:12px;cursor:pointer;";
          clearLayersBtn.addEventListener("click", () => {
            clearHitachiRoutingLayers();
            lastRouteResult = null;
            lastReachableResult = null;
            errorMessage = null;
            render();
          });
          actionsRow.appendChild(clearLayersBtn);
          body.appendChild(actionsRow);

          if (busyMessage) {
            const statusEl = document.createElement("div");
            statusEl.style.cssText =
              "padding:8px 10px;border-radius:7px;background:hsl(var(--muted)/0.45);font-size:11.5px;color:hsl(var(--muted-foreground));";
            statusEl.textContent = `⏳ ${busyMessage}`;
            body.appendChild(statusEl);
          }

          if (errorMessage) {
            const errEl = document.createElement("div");
            errEl.style.cssText =
              "padding:9px 10px;border-radius:7px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.45);font-size:11.5px;color:#ef4444;";
            errEl.textContent = errorMessage;
            body.appendChild(errEl);
          }

          // Render Route Summary Card
          if (lastRouteResult && lastRouteResult.routes.length > 0) {
            const card = document.createElement("div");
            card.style.cssText =
              "display:flex;flex-direction:column;gap:9px;padding:10px;border-radius:8px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.18);";

            if (lastRouteResult.dcLinkMethod) {
              const linkBadge = document.createElement("div");
              const isVerified = lastRouteResult.dcLinkMethod === "VERIFIED_SUB_LINK";
              linkBadge.textContent = isVerified
                ? `✓ Analyst-Verified DC Substation Tie (${lastRouteResult.dcTieMiles ?? 0} mi)`
                : `⚡ Spatial Fallback DC Substation Snap (${lastRouteResult.dcTieMiles ?? 0} mi)`;
              linkBadge.style.cssText =
                "padding:4px 8px;border-radius:5px;font-size:11px;font-weight:600;" +
                (isVerified
                  ? "background:rgba(16,185,129,0.15);color:#10b981;"
                  : "background:rgba(245,158,11,0.15);color:#f59e0b;");
              card.appendChild(linkBadge);
            }

            if (lastRouteResult.routes.length > 1) {
              const activeMapFilterRank = getActiveRouteFilterRank();
              const headerRow = document.createElement("div");
              headerRow.style.cssText =
                "display:flex;align-items:center;justify-content:space-between;gap:6px;";
              const filterTitle = document.createElement("span");
              filterTitle.style.cssText = "font-size:11px;font-weight:600;color:hsl(var(--muted-foreground));";
              filterTitle.textContent =
                activeMapFilterRank === null
                  ? `Map showing all ${lastRouteResult.routes.length} routes (click to isolate)`
                  : `Map filtered to Route #${activeMapFilterRank}`;
              const zoomRouteBtn = document.createElement("button");
              zoomRouteBtn.type = "button";
              zoomRouteBtn.textContent = "⤢ Fit";
              zoomRouteBtn.title = "Zoom map to active route";
              zoomRouteBtn.style.cssText =
                "padding:2px 7px;border-radius:5px;border:1px solid hsl(var(--border));background:hsl(var(--background));color:hsl(var(--foreground));font-size:10.5px;font-weight:600;cursor:pointer;";
              zoomRouteBtn.addEventListener("click", () => {
                applyRouteRankFilter(activeMapFilterRank, { api, fitBounds: true });
              });
              headerRow.append(filterTitle, zoomRouteBtn);
              card.appendChild(headerRow);

              const rankTabs = document.createElement("div");
              rankTabs.style.cssText = "display:flex;gap:5px;flex-wrap:wrap;";

              const allPill = document.createElement("button");
              allPill.type = "button";
              const isAllActive = activeMapFilterRank === null;
              allPill.textContent = `All (${lastRouteResult.routes.length})`;
              allPill.style.cssText =
                "padding:4px 9px;border-radius:12px;font-size:11px;font-weight:600;cursor:pointer;border:1.5px solid hsl(var(--primary));" +
                (isAllActive
                  ? "background:hsl(var(--primary));color:hsl(var(--primary-foreground));"
                  : "background:transparent;color:hsl(var(--foreground));");
              allPill.addEventListener("click", () => {
                applyRouteRankFilter(null, { api });
                render();
              });
              rankTabs.appendChild(allPill);

              for (const r of lastRouteResult.routes) {
                const pill = document.createElement("button");
                pill.type = "button";
                const st = getRouteStyleForRank(r.routeRank);
                const isMapFilteredToThis = activeMapFilterRank === r.routeRank;
                const isCardInspecting =
                  activeMapFilterRank === null && r.routeRank === selectedRouteRank;
                pill.textContent = `#${r.routeRank} · ${r.totalMiles} mi`;
                pill.title = isMapFilteredToThis
                  ? `Showing only Route #${r.routeRank} on map — click again to show all routes`
                  : `Click to filter map & substations to Route #${r.routeRank}`;
                pill.style.cssText =
                  `padding:4px 9px;border-radius:12px;font-size:11px;font-weight:600;cursor:pointer;border:1.5px solid ${st.color};` +
                  (isMapFilteredToThis
                    ? `background:${st.color};color:${st.textOnColor};`
                    : isCardInspecting
                      ? `background:${st.color}22;color:hsl(var(--foreground));`
                      : "background:transparent;color:hsl(var(--foreground));");
                pill.addEventListener("click", () => {
                  selectedRouteRank = r.routeRank;
                  const nextFilter = isMapFilteredToThis ? null : r.routeRank;
                  applyRouteRankFilter(nextFilter, { api });
                  render();
                });
                rankTabs.appendChild(pill);
              }
              card.appendChild(rankTabs);
            }

            const effectiveInspectRank = getActiveRouteFilterRank() ?? selectedRouteRank;
            const activeRoute =
              lastRouteResult.routes.find((r) => r.routeRank === effectiveInspectRank) ??
              lastRouteResult.routes[0]!;

            const kpiRow = document.createElement("div");
            kpiRow.style.cssText = "display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center;";
            const kpis = [
              { k: "Line Miles", v: `${activeRoute.totalMiles}` },
              { k: "Substations", v: `${activeRoute.substationCount}` },
              { k: "kV Steps", v: `${activeRoute.voltageStepCount}` },
            ];
            for (const item of kpis) {
              const box = document.createElement("div");
              box.style.cssText =
                "padding:6px 4px;border-radius:6px;background:hsl(var(--background));border:1px solid hsl(var(--border)/0.7);";
              box.innerHTML = `<div style="font-size:14px;font-weight:700;">${item.v}</div><div style="font-size:10px;color:hsl(var(--muted-foreground));">${item.k}</div>`;
              kpiRow.appendChild(box);
            }
            card.appendChild(kpiRow);

            if (activeRoute.voltagesKv.length > 0) {
              const kvLine = document.createElement("div");
              kvLine.style.cssText = "font-size:11px;color:hsl(var(--muted-foreground));";
              kvLine.textContent = `Voltages traversed: ${activeRoute.voltagesKv.map((v) => `${v} kV`).join(", ")}`;
              card.appendChild(kvLine);
            }

            const hopsHeader = document.createElement("div");
            hopsHeader.textContent = `Ordered Substation Path (${activeRoute.hops.length} hops — click to zoom)`;
            hopsHeader.style.cssText = "font-size:11px;font-weight:600;margin-top:2px;";
            card.appendChild(hopsHeader);

            const hopsList = document.createElement("div");
            hopsList.style.cssText =
              "display:flex;flex-direction:column;gap:3px;max-height:220px;overflow-y:auto;";
            for (const hop of activeRoute.hops) {
              const hopBtn = document.createElement("button");
              hopBtn.type = "button";
              hopBtn.style.cssText =
                "display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 7px;border-radius:5px;border:1px solid hsl(var(--border)/0.6);background:hsl(var(--background));color:hsl(var(--foreground));font-size:11px;text-align:left;cursor:pointer;";
              const leftSpan = document.createElement("span");
              const stepTag = hop.voltageStepped
                ? ` [${hop.incomingKv}→${hop.outgoingKv} kV]`
                : hop.outgoingKv
                  ? ` · ${hop.outgoingKv} kV`
                  : "";
              leftSpan.textContent = `#${hop.hopOrder} ${hop.substationName}${stepTag}`;
              leftSpan.style.cssText =
                "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" +
                (hop.voltageStepped ? "font-weight:600;color:#f59e0b;" : "");
              const miSpan = document.createElement("span");
              miSpan.textContent = `${hop.cumulativeMiles.toFixed(1)} mi`;
              miSpan.style.cssText = "font-size:10.5px;color:hsl(var(--muted-foreground));flex-shrink:0;";
              hopBtn.append(leftSpan, miSpan);
              hopBtn.addEventListener("click", () => {
                const m = api.getMap?.() as any;
                m?.flyTo?.({ center: [hop.lon, hop.lat], zoom: 13, duration: 1000 });
              });
              hopsList.appendChild(hopBtn);
            }
            card.appendChild(hopsList);
            body.appendChild(card);
          }

          // Render Reachable Plants Discovery List
          if (lastReachableResult) {
            const card = document.createElement("div");
            card.style.cssText =
              "display:flex;flex-direction:column;gap:7px;padding:10px;border-radius:8px;border:1px solid hsl(var(--border));background:hsl(var(--muted)/0.18);";

            const title = document.createElement("div");
            title.style.cssText = "font-size:12px;font-weight:600;";
            title.textContent = `${lastReachableResult.plants.length} Reachable Plants for ${lastReachableResult.datacenterName}`;
            card.appendChild(title);

            const subNote = document.createElement("div");
            subNote.style.cssText = "font-size:11px;color:hsl(var(--muted-foreground));";
            subNote.textContent = `Grid entry: ${lastReachableResult.dcSubName} (${lastReachableResult.dcLinkMethod === "VERIFIED_SUB_LINK" ? "Verified" : `${lastReachableResult.dcTieMiles} mi snap`})`;
            card.appendChild(subNote);

            const list = document.createElement("div");
            list.style.cssText = "display:flex;flex-direction:column;gap:5px;max-height:270px;overflow-y:auto;";
            for (const p of lastReachableResult.plants) {
              const row = document.createElement("div");
              row.style.cssText =
                "display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:6px;border:1px solid hsl(var(--border)/0.7);background:hsl(var(--background));";
              const info = document.createElement("div");
              info.style.cssText = "min-width:0;display:flex;flex-direction:column;gap:1px;";
              const nm = document.createElement("div");
              nm.textContent = `#${p.rank} ${p.plantName} (${p.plantState})`;
              nm.style.cssText = "font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
              const meta = document.createElement("div");
              meta.textContent = `${Math.round(p.operatingMw || p.plannedMw)} MW · ${p.crowFliesMiles} mi direct · Grid Score ${p.gridWeightedCost}`;
              meta.title =
                "Grid Score = impedance-weighted grid distance (line miles × voltage/circuit factor + transformer step penalties; lower is electrically closer)";
              meta.style.cssText = "font-size:10.5px;color:hsl(var(--muted-foreground));";
              info.append(nm, meta);

              const routeBtn = document.createElement("button");
              routeBtn.type = "button";
              routeBtn.textContent = "Route →";
              routeBtn.style.cssText =
                "padding:4px 8px;border-radius:5px;border:1px solid #06b6d4;background:rgba(6,182,212,0.14);color:#22d3ee;font-size:11px;font-weight:600;cursor:pointer;flex-shrink:0;";
              routeBtn.addEventListener("click", () => {
                selectedPlant = {
                  plantId: p.plantId,
                  plantName: p.plantName,
                  state: p.plantState,
                  operatingMw: p.operatingMw,
                  plannedMw: p.plannedMw,
                  plantStatus: p.plantStatus,
                  subNodeId: p.plantSubNodeId,
                  substationName: p.plantSubName,
                  lon: p.lon,
                  lat: p.lat,
                };
                mode = "plant-dc";
                void runAction();
              });
              row.append(info, routeBtn);
              list.appendChild(row);
            }
            card.appendChild(list);
            body.appendChild(card);
          }

          container.appendChild(body);
        };

        rerenderPanel = render;
        let lastObservedFilterRank = getActiveRouteFilterRank();
        const unsubStoreSync = useAppStore.subscribe(() => {
          const nextFilterRank = getActiveRouteFilterRank();
          if (nextFilterRank !== lastObservedFilterRank) {
            lastObservedFilterRank = nextFilterRank;
            if (nextFilterRank !== null) {
              selectedRouteRank = nextFilterRank;
            }
            render();
          }
        });
        render();
        return () => {
          unsubStoreSync();
          disarmMapPicker();
          rerenderPanel = null;
        };
      },
      });
    }
    api.openRightPanel?.(HITACHI_ROUTING_PLUGIN_ID);
  },

  deactivate(api: GeoLibreAppAPI) {
    api.closeRightPanel?.(HITACHI_ROUTING_PLUGIN_ID);
    if (unregisterRoutingPanel) {
      unregisterRoutingPanel();
      unregisterRoutingPanel = null;
    }
    // Keep AI Assistant routing tools registered so chat routing works even when the panel is closed!
  },
};

if (typeof window !== "undefined") {
  queueMicrotask(() => {
    if (!unregisterRoutingAssistantTools) {
      unregisterRoutingAssistantTools = registerHitachiRoutingAssistantTools({
        getMap: () => null,
      } as unknown as GeoLibreAppAPI);
    }
  });
}
