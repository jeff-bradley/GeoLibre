import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import {
  isCredentialedS3Url,
  parseS3Url,
  projectFromStore,
  redactCredentials,
  resolveReadableUrl,
  s3ObjectHttpsUrl,
  useAppStore,
} from "@geolibre/core";
import { createPMTilesStoreLayer } from "../packages/map/src/pmtiles-layer";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import {
  listAssistantTools,
} from "../packages/plugins/src/assistant-tool-registry";
import {
  getHitachiSidecarBases,
  installHitachiCloudSigner,
  toHitachiCloudUri,
} from "../packages/plugins/src/plugins/gcs-protocol";
import {
  addCatalogDatasetFormatToMap,
  maplibreHitachiEnergyPlugin,
  parseMaplibreStyleJsonToGeoLibreStyle,
  seedHitachiStyleLibraryPresets,
  selectCatalogDatasetStyle,
} from "../packages/plugins/src/plugins/maplibreHitachiEnergyPlugin";
import {
  __setHitachiRoutingSqlRunnerForTests,
  findReachablePlantsForDatacenter,
  routePlantToDatacenter,
} from "../packages/plugins/src/plugins/hitachi-routing-engine";
import {
  HITACHI_ROUTING_PLUGIN_ID,
  HITACHI_ROUTING_SOURCE_KIND,
  applyRouteRankFilter,
  getActiveRouteFilterRank,
  maplibreHitachiRoutingPlugin,
  publishReachablePlantsToMap,
  publishRoutingLayersToMap,
} from "../packages/plugins/src/plugins/maplibreHitachiRoutingPlugin";
import {
  adoptedVectorLayerPatch,
  createVectorStoreLayer,
} from "../packages/plugins/src/plugins/vector-layer-sync";
import {
  __resetRightPanelRegistryForTests,
  getRightPanel,
  getRightPanelSnapshot,
  listRightPanels,
  openRightPanel,
  registerRightPanel,
  closeRightPanel,
  collapseRightPanel,
} from "../packages/plugins/src/right-panel-registry";
import type { GeoLibreAppAPI, GeoLibreRightPanelRegistration } from "../packages/plugins/src/types";

function createMockApp(): GeoLibreAppAPI {
  return {
    registerRightPanel: (panel: GeoLibreRightPanelRegistration) => registerRightPanel(panel),
    openRightPanel: (id: string) => openRightPanel(id),
    closeRightPanel: (id: string) => closeRightPanel(id),
    collapseRightPanel: (id: string) => collapseRightPanel(id),
    getMap: () =>
      ({
        getStyle: () => ({ layers: [] }),
        getLayer: () => undefined,
        getSource: () => undefined,
        on: () => {},
        once: () => {},
        off: () => {},
      }) as any,
    registerSqlTable: () => undefined,
  } as unknown as GeoLibreAppAPI;
}

afterEach(() => {
  __resetRightPanelRegistryForTests();
});

describe("maplibreHitachiEnergyPlugin", () => {
  it("exports correct metadata and collapse restore behavior", () => {
    assert.equal(maplibreHitachiEnergyPlugin.id, "hitachi-energy-layers");
    assert.equal(maplibreHitachiEnergyPlugin.name, "Hitachi Energy Layers");
    assert.equal(maplibreHitachiEnergyPlugin.restoresPanelCollapseState, true);
    assert.equal(maplibreHitachiEnergyPlugin.activeByDefault, undefined);
  });

  it("activates on startup via markDefaultActive and restoreProjectState", () => {
    const manager = new PluginManager();
    const app = createMockApp();

    manager.register(maplibreHitachiEnergyPlugin);
    manager.markDefaultActive(maplibreHitachiEnergyPlugin.id);

    // Prior to restore, manager does not prematurely mark it active
    assert.equal(manager.isActive("hitachi-energy-layers"), false);
    assert.equal(listRightPanels().length, 0);

    // Initial launch / default project restore
    manager.restoreProjectState(null, app);

    // Plugin is now active and right panel is registered and expanded
    assert.equal(manager.isActive("hitachi-energy-layers"), true);
    assert.equal(listRightPanels().length, 1);

    const panel = getRightPanel("hitachi-energy-layers");
    assert.ok(panel);
    assert.equal(panel.title, "Hitachi Energy");
    assert.equal(panel.dock, "replace-style");
    assert.equal(panel.defaultWidth, 380);
    assert.equal(panel.deactivatePluginOnClose, true);

    const snapshot = getRightPanelSnapshot();
    assert.equal(snapshot.activeId, "hitachi-energy-layers");
    assert.equal(snapshot.collapsed, false);
    assert.equal(snapshot.dock, "replace-style");
    assert.ok(snapshot.visibleIds.includes("hitachi-energy-layers"));
  });

  it("deactivates cleanly and tears down right panel registration", () => {
    const manager = new PluginManager();
    const app = createMockApp();

    manager.register(maplibreHitachiEnergyPlugin);
    manager.markDefaultActive(maplibreHitachiEnergyPlugin.id);
    manager.restoreProjectState(null, app);

    assert.equal(manager.isActive("hitachi-energy-layers"), true);
    assert.equal(listRightPanels().length, 1);

    manager.deactivate("hitachi-energy-layers", app);

    assert.equal(manager.isActive("hitachi-energy-layers"), false);
    assert.equal(listRightPanels().length, 0);
    assert.equal(getRightPanel("hitachi-energy-layers"), undefined);
  });

  it("respects saved project state when hitachi plugin is excluded", () => {
    const manager = new PluginManager();
    const app = createMockApp();

    manager.register(maplibreHitachiEnergyPlugin);
    manager.markDefaultActive(maplibreHitachiEnergyPlugin.id);

    // Restoring a project where user explicitly had no active plugins
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: {},
      },
      app,
    );

    assert.equal(manager.isActive("hitachi-energy-layers"), false);
    assert.equal(listRightPanels().length, 0);
  });

  it("keeps Hitachi catalog AI Assistant tools available even when the right panel closes", () => {
    const manager = new PluginManager();
    const app = createMockApp();

    manager.register(maplibreHitachiEnergyPlugin);
    manager.activate("hitachi-energy-layers", app);

    const activeToolNames = listAssistantTools().map((t) => t.name);
    assert.ok(activeToolNames.some((n) => n.includes("describe_catalog_layer")));
    assert.ok(activeToolNames.some((n) => n.includes("add_catalog_layer")));

    manager.deactivate("hitachi-energy-layers", app);
    const afterToolNames = listAssistantTools().map((t) => t.name);
    assert.ok(afterToolNames.some((n) => n.includes("describe_catalog_layer")));
    assert.ok(afterToolNames.some((n) => n.includes("add_catalog_layer")));
  });

  it("uses strictly same-origin /api endpoints outside localhost and normalizes GCS URIs", () => {
    assert.deepEqual(getHitachiSidecarBases(), [""]);
    assert.equal(
      toHitachiCloudUri("gcs://catalog/infrastructure/e_transln/e_transln.parquet"),
      "s3://he-dev-emi-shlmp-01-gis/catalog/infrastructure/e_transln/e_transln.parquet",
    );
  });

  it("preserves overzoom maxZoom 24 when parsing Portolan MapLibre style JSON", () => {
    const { style, customLayerType } = parseMaplibreStyleJsonToGeoLibreStyle({
      version: 8,
      sources: { data: { type: "vector", minzoom: 0, maxzoom: 12 } },
      layers: [
        {
          id: "e_transln-line",
          type: "line",
          minzoom: 0,
          maxzoom: 24,
          paint: { "line-color": "#e03d06", "line-width": 2.2 },
        },
      ],
    });
    assert.equal(customLayerType, "line");
    assert.equal(style.minZoom, 0);
    assert.equal(style.maxZoom, 24);
    assert.equal(style.lineColor, "#e03d06");
  });

  it("signs GeoParquet https object URLs via /api/sign and strips embedded GeoJSON on save", async () => {
    const realFetch = globalThis.fetch;
    const signCalls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      signCalls.push(href);
      return new Response(
        JSON.stringify({
          path: "catalog/reference/vs_data_cntrs/vs_data_cntrs.parquet",
          signedUrl:
            "https://storage.googleapis.com/he-dev-emi-shlmp-01-gis/catalog/reference/vs_data_cntrs/vs_data_cntrs.parquet?X-Goog-Signature=mock123",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      installHitachiCloudSigner();
      const cloudUri = toHitachiCloudUri("gcs://catalog/reference/vs_data_cntrs/vs_data_cntrs.parquet");
      const loc = parseS3Url(cloudUri);
      assert.ok(loc);
      const vectorSourceUrl = s3ObjectHttpsUrl(loc);

      // 1. Must start with https:// so VectorControl.addData calls urlLoader (app.fetchVectorUrl)
      assert.match(vectorSourceUrl, /^https:\/\//i);
      // 2. Must be recognized as credentialed so app.fetchVectorUrl calls resolveReadableUrl -> /api/sign
      assert.equal(isCredentialedS3Url(vectorSourceUrl), true);
      const signedHref = await resolveReadableUrl(vectorSourceUrl);
      assert.ok(signCalls.some((c) => c.includes("/api/sign?path=catalog%2Freference%2Fvs_data_cntrs%2Fvs_data_cntrs.parquet")));
      assert.ok(signedHref.startsWith("https://storage.googleapis.com/he-dev-emi-shlmp-01-gis/"));

      // 3. Simulate VectorControl creating & GeoLibre adopting the 4,348-feature layer, then saving the map
      const fakeInfo: any = {
        id: "vector-dc-1",
        name: "HE Data Centers",
        source: { kind: "url", url: vectorSourceUrl },
        format: "geoparquet",
        geometryType: "Point",
        featureCount: 2,
        bounds: [-100, 30, -90, 40],
        visible: true,
        opacity: 1,
        renderMode: "geojson",
        ingestMode: "table",
        picker: false,
        layerIds: ["vector-dc-1-circle"],
        sourceId: "vector-dc-1-src",
        style: { circleColor: "#e03d06", circleRadius: 4.5 },
      };
      const storeLayer = createVectorStoreLayer(fakeInfo);
      const adopted = {
        ...storeLayer,
        ...adoptedVectorLayerPatch(storeLayer, fakeInfo, {
          type: "FeatureCollection",
          features: [
            { type: "Feature", geometry: { type: "Point", coordinates: [-97, 32] }, properties: { status: "OP" } },
          ],
        }),
      };
      assert.ok(adopted.geojson, "adopted layer holds features in memory while editing/styling");

      useAppStore.setState({ layers: [adopted] });
      const saved = redactCredentials(projectFromStore(useAppStore.getState() as any));
      const savedDc = saved.layers[0]!;
      assert.equal(savedDc.geojson, undefined, "saved map strips embedded GeoJSON features");
      assert.equal(savedDc.source.url, vectorSourceUrl, "saved map keeps unsigned reloadable URL");
    } finally {
      globalThis.fetch = realFetch;
      useAppStore.setState({ layers: [] });
    }
  });

  it("adds PMTiles with unique UUIDs without colliding with saved pmtiles-source-N layers", async () => {
    const miniBytes = new Uint8Array(
      readFileSync(fileURLToPath(new URL("./fixtures/mini.pmtiles", import.meta.url))),
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/api/sign")) {
        return new Response(
          JSON.stringify({ signedUrl: "https://storage.googleapis.com/he-dev-emi-shlmp-01-gis/catalog/boundaries/counties/counties.pmtiles?X-Goog-Signature=1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const range = /bytes=(\d+)-(\d+)/.exec(String(new Headers(init?.headers).get("range") ?? ""));
      const start = range ? Number(range[1]) : 0;
      const end = range ? Math.min(Number(range[2]), miniBytes.length - 1) : miniBytes.length - 1;
      return new Response(miniBytes.slice(start, end + 1) as unknown as BodyInit, {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${miniBytes.length}` },
      });
    }) as typeof fetch;

    try {
      // Seed the store with restored saved-map layers occupying pmtiles-source-0 and pmtiles-source-2
      useAppStore.setState({
        layers: [
          createPMTilesStoreLayer({
            id: "pmtiles-source-0",
            name: "States",
            url: "s3://he-dev-emi-shlmp-01-gis/catalog/boundaries/states/states.pmtiles",
            tileType: "vector",
            sourceLayers: ["states"],
          }),
          createPMTilesStoreLayer({
            id: "pmtiles-source-2",
            name: "Counties",
            url: "s3://he-dev-emi-shlmp-01-gis/catalog/boundaries/counties/counties.pmtiles",
            tileType: "vector",
            sourceLayers: ["counties"],
          }),
        ],
      });

      const app = createMockApp();
      await addCatalogDatasetFormatToMap(
        app,
        { id: "flowgates", title: "Flowgates", formats: [] },
        {
          label: "Vector Tiles",
          layer: {
            id: "flowgates-tiles",
            type: "pmtiles",
            url: "gcs://catalog/infrastructure/flowgates/flowgates.pmtiles",
            style: { strokeColor: "#2563eb" },
            metadata: {},
          },
        },
      );

      const layers = useAppStore.getState().layers;
      assert.equal(layers.length, 3);
      const added = layers.find((l) => l.name === "Flowgates");
      assert.ok(added);
      assert.ok(!added.id.startsWith("pmtiles-source-"), `expected UUID id, got ${added.id}`);
      assert.equal(
        added.source.url,
        "pmtiles://s3://he-dev-emi-shlmp-01-gis/catalog/infrastructure/flowgates/flowgates.pmtiles",
      );
    } finally {
      globalThis.fetch = realFetch;
      useAppStore.setState({ layers: [] });
    }
  });

  it("parses step/zoom circle styles, switches Portolan style variants, and seeds Style Manager presets", () => {
    const parsed = parseMaplibreStyleJsonToGeoLibreStyle({
      version: 8,
      layers: [
        {
          id: "e_substn-circle",
          type: "circle",
          paint: {
            "circle-color": [
              "step",
              ["coalesce", ["to-number", ["get", "max_voltage_kv"]], 0],
              "#c4b5fd",
              69,
              "#8b5cf6",
              345,
              "#4c1d95",
            ],
            "circle-radius": ["interpolate", ["linear"], ["zoom"], 3, 1.2, 12, 4.5],
            "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 4, 0, 11, 1],
          },
        },
      ],
    });
    assert.equal(parsed.style.vectorStyleMode, "graduated");
    assert.equal(parsed.style.vectorStyleProperty, "max_voltage_kv");
    assert.equal(parsed.style.vectorStyleStops.length, 3);
    assert.equal(typeof parsed.style.circleRadius, "number");
    assert.ok(Array.isArray(parsed.style.circleRadiusExpression));
    assert.ok(Array.isArray(parsed.style.circleStrokeWidthExpression));

    const mockDataset: any = {
      id: "e_substn",
      title: "Electric Substations",
      activeStyleId: "default",
      styles: [
        { id: "default", title: "By Voltage", style: { fillColor: "#8b5cf6", circleRadius: 3.5 } },
        { id: "by-status", title: "By Status", style: { fillColor: "#7c3aed", circleRadius: 4 } },
      ],
      formats: [
        {
          label: "Vector Tiles",
          layer: { id: "stac_e_substn_pmtiles", style: { fillColor: "#8b5cf6" }, metadata: {} },
        },
      ],
    };
    assert.equal(selectCatalogDatasetStyle(null, mockDataset, "by-status"), true);
    assert.equal(mockDataset.activeStyleId, "by-status");
    assert.equal(mockDataset.formats[0].layer.style.fillColor, "#7c3aed");

    useAppStore.getState().setStyleLibrary([]);
    seedHitachiStyleLibraryPresets();
    const seededIds = useAppStore.getState().styleLibrary.map((e) => e.id);
    assert.ok(seededIds.includes("hitachi-preset-substation-dots"));
    assert.ok(seededIds.includes("hitachi-preset-plant-dots"));
    assert.ok(seededIds.includes("hitachi-preset-ramp-lmp-inferno"));
  });
});

describe("maplibreHitachiRoutingPlugin", () => {
  afterEach(() => {
    __setHitachiRoutingSqlRunnerForTests(null);
    useAppStore.setState({ layers: [], layerGroups: [] });
  });

  it("is NOT active by default and opens/closes its right panel cleanly on demand", () => {
    assert.equal(maplibreHitachiRoutingPlugin.id, HITACHI_ROUTING_PLUGIN_ID);
    assert.equal(maplibreHitachiRoutingPlugin.activeByDefault, undefined);

    const manager = new PluginManager();
    const app = createMockApp();
    manager.register(maplibreHitachiRoutingPlugin);
    manager.restoreProjectState(null, app);

    // Not active on startup until user opens it from Plugins menu
    assert.equal(manager.isActive(HITACHI_ROUTING_PLUGIN_ID), false);

    manager.activate(HITACHI_ROUTING_PLUGIN_ID, app);
    assert.equal(manager.isActive(HITACHI_ROUTING_PLUGIN_ID), true);
    const panel = getRightPanel(HITACHI_ROUTING_PLUGIN_ID);
    assert.ok(panel);
    assert.equal(panel.title, "Grid Routing");

    // AI routing tools are scoped to hitachi-grid-routing so activate_plugin returns & loads them in the same turn
    const tools = listAssistantTools().map((t) => t.name);
    assert.ok(tools.some((n) => n.includes("hitachi-grid-routing_route_plant_to_datacenter")));
    assert.ok(tools.some((n) => n.includes("hitachi-grid-routing_find_plants_for_datacenter")));
    assert.ok(tools.some((n) => n.includes("hitachi-grid-routing_route_substations")));

    manager.deactivate(HITACHI_ROUTING_PLUGIN_ID, app);
    assert.equal(manager.isActive(HITACHI_ROUTING_PLUGIN_ID), false);
    assert.equal(getRightPanel(HITACHI_ROUTING_PLUGIN_ID), undefined);
    const afterTools = listAssistantTools().map((t) => t.name);
    assert.ok(!afterTools.some((n) => n.includes("hitachi-grid-routing_route_plant_to_datacenter")));
  });

  it("routes Plant -> Data Center with fallback snap and publishes Corridor, Tie, and Hop layers", async () => {
    const executedQueries: string[] = [];
    __setHitachiRoutingSqlRunnerForTests(async (_views, sql) => {
      executedQueries.push(sql);
      if (sql.includes("FROM __hr_plants pm")) {
        return [
          {
            plant_id: 2107,
            plant_name: "Tenaska Frontier",
            sub_node_id: 1193040,
            substation_name: "Singleton 345kV",
            link_method: "ENTITY_RELATION_UNIT_SUB",
            distance_miles: 0.4,
            lon: -95.95,
            lat: 30.65,
            asset_status: "IN_SERVICE",
            max_voltage_kv: 345,
          },
        ];
      }
      if (sql.includes("FROM __hr_dcs dc")) {
        return [
          {
            datacenterid: 3274896,
            datacenter_name: "Delta Forge 1",
            lon: -102.38,
            lat: 31.82,
            verified_sub_node_id: null,
            verified_substation_name: null,
            verified_distance_miles: null,
            v_sub_lon: null,
            v_sub_lat: null,
            v_sub_name: null,
          },
        ];
      }
      if (sql.includes("AS dist_mi")) {
        return [
          {
            sub_node_id: 1185810,
            name: "Odessa Ector",
            lon: -102.35,
            lat: 31.85,
            dist_mi: 2.6,
          },
        ];
      }
      if (sql.includes("WHERE sub_node_id IN")) {
        return [
          {
            sub_node_id: 1193040,
            substation_id: 1193040,
            name: "Singleton 345kV",
            node_kind: "SUBSTATION",
            is_tap: false,
            state: "TX",
            owner: "CenterPoint",
            max_voltage_kv: 345,
            lon: -95.94,
            lat: 30.66,
          },
          {
            sub_node_id: 1185810,
            substation_id: 1185810,
            name: "Odessa Ector",
            node_kind: "SUBSTATION",
            is_tap: false,
            state: "TX",
            owner: "Oncor",
            max_voltage_kv: 345,
            lon: -102.35,
            lat: 31.85,
          },
        ];
      }
      if (sql.includes("duckrouting_dijkstra")) {
        const isPenalizedPass = sql.includes("THEN 5.0");
        if (!isPenalizedPass) {
          return [
            {
              route_rank: 1,
              step_seq: 1,
              step_type: "LINE",
              from_sub_node_id: 1193040,
              from_sub_id: 1193040,
              from_sub_name: "Singleton 345kV",
              from_node_kind: "SUBSTATION",
              from_is_tap: false,
              from_state: "TX",
              from_owner: "CenterPoint",
              from_lon: -95.94,
              from_lat: 30.66,
              to_sub_node_id: 1185810,
              to_sub_id: 1185810,
              to_sub_name: "Odessa Ector",
              to_node_kind: "SUBSTATION",
              to_is_tap: false,
              to_state: "TX",
              to_owner: "Oncor",
              to_lon: -102.35,
              to_lat: 31.85,
              voltage_kv: 345,
              to_voltage_kv: 345,
              ac_dc_type: "AC",
              asset_status: "IN_SERVICE",
              line_or_step_name: "Singleton to Odessa 345 kV",
              owner: "Oncor",
              total_circuits: 2,
              segment_miles: 412.5,
              cumulative_miles: 412.5,
              step_cost: 350.6,
              geom_json: JSON.stringify({
                type: "LineString",
                coordinates: [
                  [-95.94, 30.66],
                  [-102.35, 31.85],
                ],
              }),
            },
          ];
        }
        return [
          {
            route_rank: 1,
            step_seq: 1,
            step_type: "LINE",
            from_sub_node_id: 1193040,
            from_sub_id: 1193040,
            from_sub_name: "Singleton 345kV",
            from_node_kind: "SUBSTATION",
            from_is_tap: false,
            from_state: "TX",
            from_owner: "CenterPoint",
            from_lon: -95.94,
            from_lat: 30.66,
            to_sub_node_id: 1185999,
            to_sub_id: 1185999,
            to_sub_name: "Sweetwater 345kV",
            to_node_kind: "SUBSTATION",
            to_is_tap: false,
            to_state: "TX",
            to_owner: "Oncor",
            to_lon: -100.41,
            to_lat: 32.47,
            voltage_kv: 345,
            to_voltage_kv: 345,
            ac_dc_type: "AC",
            asset_status: "IN_SERVICE",
            line_or_step_name: "Singleton to Sweetwater 345 kV",
            owner: "Oncor",
            total_circuits: 1,
            segment_miles: 455.0,
            cumulative_miles: 455.0,
            step_cost: 392.0,
            geom_json: JSON.stringify({
              type: "LineString",
              coordinates: [
                [-95.94, 30.66],
                [-100.41, 32.47],
              ],
            }),
          },
        ];
      }
      return [];
    });

    const result = await routePlantToDatacenter({
      plantId: 2107,
      datacenterId: 3274896,
      k: 2,
      minKv: 230,
      includeProposed: false,
      fallbackDcMiles: 10,
    });

    assert.equal(result.dcLinkMethod, "NEAREST_SUB_FALLBACK");
    assert.equal(result.dcTieMiles, 2.6);
    assert.equal(result.routes.length, 2);
    assert.equal(result.routes[0]!.totalMiles, 412.5);
    assert.equal(result.routes[0]!.hops.length, 2);
    assert.equal(result.routes[1]!.hops.length, 2);
    // Both Route #1 and Route #2 substations are emitted in hopFeatures
    assert.equal(result.hopFeatures.features.length, 4);
    assert.ok(
      result.hopFeatures.features.some((f) => f.properties?.route_rank === 2 && f.properties?.substation_name === "Sweetwater 345kV"),
    );
    assert.ok(executedQueries.some((q) => q.includes("THEN 5.0")));

    const app = createMockApp();
    const createdIds = publishRoutingLayersToMap(app, result, true);
    assert.equal(createdIds.length, 3);
    const storeState = useAppStore.getState();
    const storeLayers = storeState.layers;
    assert.equal(storeLayers.length, 3);
    assert.ok(storeLayers.every((l) => l.metadata?.sourceKind === HITACHI_ROUTING_SOURCE_KIND));
    assert.equal(storeState.layerGroups.length, 1);
    const routingGroupId = storeState.layerGroups[0]!.id;
    assert.ok(storeLayers.every((l) => l.groupId === routingGroupId));

    // Corridor and Hops layers use rule-based styling with distinct colors & widths
    const corridorLayer = storeLayers.find((l) => l.metadata?.routingLayerRole === "corridor")!;
    const hopsLayer = storeLayers.find((l) => l.metadata?.routingLayerRole === "hops")!;
    assert.equal(corridorLayer.style.vectorStyleMode, "rule-based");
    assert.equal(hopsLayer.style.vectorStyleMode, "rule-based");
    assert.equal(getActiveRouteFilterRank(), null);

    // Filtering to Route #2 filters BOTH Corridor and Substation Hops layers
    applyRouteRankFilter(2, { api: app });
    assert.equal(getActiveRouteFilterRank(), 2);
    const filteredLayers = useAppStore.getState().layers;
    const filteredCorridor = filteredLayers.find((l) => l.id === corridorLayer.id)!;
    const filteredHops = filteredLayers.find((l) => l.id === hopsLayer.id)!;
    assert.deepEqual(filteredCorridor.filterExpression, ["==", ["to-number", ["get", "route_rank"]], 2]);
    assert.deepEqual(filteredHops.filterExpression, ["==", ["to-number", ["get", "route_rank"]], 2]);

    // Resetting to All clears both filters
    applyRouteRankFilter(null, { api: app });
    assert.equal(getActiveRouteFilterRank(), null);
    assert.equal(useAppStore.getState().layers.find((l) => l.id === corridorLayer.id)!.filterExpression, undefined);
    assert.equal(useAppStore.getState().layers.find((l) => l.id === hopsLayer.id)!.filterExpression, undefined);
  });

  it("discovers reachable plants via duckrouting_driving_distance", async () => {
    __setHitachiRoutingSqlRunnerForTests(async (_views, sql) => {
      if (sql.includes("FROM __hr_dcs dc")) {
        return [
          {
            datacenterid: 3137877,
            datacenter_name: "Project Dorothy",
            lon: -101.2,
            lat: 34.5,
            verified_sub_node_id: 888001,
            verified_substation_name: "Tule Canyon 345kV",
            verified_distance_miles: 0.8,
            v_sub_lon: -101.21,
            v_sub_lat: 34.51,
            v_sub_name: "Tule Canyon 345kV",
          },
        ];
      }
      if (sql.includes("duckrouting_driving_distance")) {
        return [
          {
            plant_id: 916432,
            plant_name: "Briscoe County Wind",
            plant_state: "TX",
            operating_mw: 150,
            planned_mw: 0,
            plant_status: "IN_SERVICE",
            plant_sub_id: 888002,
            plant_sub_name: "Silverton 345kV",
            best_cost: 18.4,
            lon: -101.35,
            lat: 34.48,
            crow_flies_miles: 14.2,
          },
        ];
      }
      return [];
    });

    const reachable = await findReachablePlantsForDatacenter({
      datacenterId: 3137877,
      maxMiles: 75,
      minPlantMw: 50,
      minKv: 115,
    });
    assert.equal(reachable.dcLinkMethod, "VERIFIED_SUB_LINK");
    assert.equal(reachable.plants.length, 1);
    assert.equal(reachable.plants[0]!.plantName, "Briscoe County Wind");
    assert.equal(reachable.plantFeatures.features.length, 1);

    const app = createMockApp();
    const plantLayerId = publishReachablePlantsToMap(app, reachable, true);
    assert.ok(plantLayerId);
    const state = useAppStore.getState();
    assert.equal(state.layers.length, 3);
    assert.ok(state.layers.some((l) => l.metadata?.routingLayerRole === "spider"));
    assert.ok(state.layers.some((l) => l.metadata?.routingLayerRole === "reachable-plants"));
    assert.ok(state.layers.some((l) => l.metadata?.routingLayerRole === "target-dc"));
    assert.equal(state.layerGroups.length, 1);
    assert.ok(state.layers.every((l) => l.groupId === state.layerGroups[0]!.id));
  });
});
