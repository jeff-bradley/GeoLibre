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
} from "../packages/plugins/src/plugins/maplibreHitachiEnergyPlugin";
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
});
