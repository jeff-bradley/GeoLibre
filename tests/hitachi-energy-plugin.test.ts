import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import { maplibreHitachiEnergyPlugin } from "../packages/plugins/src/plugins/maplibreHitachiEnergyPlugin";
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
    getMap: () => ({} as any),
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
});
