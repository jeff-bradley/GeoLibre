import type { Feature, FeatureCollection, Geometry, LineString, Point } from "geojson";
import { installHitachiCloudSigner, resolveGcsSignedUrl } from "./gcs-protocol";

export type HitachiRoutingSqlRunner = (
  parquetViews: Record<string, string>,
  sql: string,
) => Promise<Record<string, unknown>[]>;

const ROUTING_BLOBS: Record<string, string> = {
  __hr_edges: "routing/routing_edges.parquet",
  __hr_nodes: "routing/network_nodes.parquet",
  __hr_buses: "routing/substation_voltage_vertices.parquet",
  __hr_plants: "routing/plant_substation_map.parquet",
  __hr_dcs: "routing/dc_lookup.parquet",
};

let customSqlRunnerForTests: HitachiRoutingSqlRunner | null = null;
let routingEngineWarmed = false;
let warmupInFlight: Promise<void> | null = null;

export function isRoutingEngineReady(): boolean {
  return routingEngineWarmed;
}

/**
 * Eagerly boots DuckDB-WASM, `spatial`, `duckrouting`, and signs the routing
 * Parquet views in the background when the Hitachi Grid Routing plugin opens.
 */
export function warmupRoutingEngine(): Promise<void> {
  if (routingEngineWarmed) return Promise.resolve();
  if (warmupInFlight) return warmupInFlight;
  const g = globalThis as unknown as { __hitachiRunRoutingSql?: HitachiRoutingSqlRunner };
  if (!customSqlRunnerForTests && typeof g.__hitachiRunRoutingSql !== "function") {
    return Promise.resolve();
  }
  warmupInFlight = execRoutingSql("SELECT 1 AS ready")
    .then(() => undefined)
    .catch((err) => {
      console.warn("[Hitachi Grid Routing] Background WASM warmup failed:", err);
    })
    .finally(() => {
      warmupInFlight = null;
    });
  return warmupInFlight;
}

export function __setHitachiRoutingSqlRunnerForTests(runner: HitachiRoutingSqlRunner | null): void {
  customSqlRunnerForTests = runner;
  if (runner === null) {
    routingEngineWarmed = false;
  }
}

function getSqlRunner(): HitachiRoutingSqlRunner {
  if (customSqlRunnerForTests) return customSqlRunnerForTests;
  const g = globalThis as unknown as {
    __hitachiRunRoutingSql?: HitachiRoutingSqlRunner;
  };
  if (typeof g.__hitachiRunRoutingSql !== "function") {
    throw new Error("Hitachi DuckDB routing bridge is not initialized yet.");
  }
  return g.__hitachiRunRoutingSql;
}

async function resolveRoutingParquetViews(): Promise<Record<string, string>> {
  installHitachiCloudSigner();
  const entries = await Promise.all(
    Object.entries(ROUTING_BLOBS).map(async ([viewName, blobPath]) => {
      const signedUrl = await resolveGcsSignedUrl(blobPath);
      return [viewName, signedUrl] as const;
    }),
  );
  return Object.fromEntries(entries);
}

export async function execRoutingSql(sql: string): Promise<Record<string, unknown>[]> {
  const runner = getSqlRunner();
  const views = customSqlRunnerForTests ? {} : await resolveRoutingParquetViews();
  const rows = await runner(views, sql);
  routingEngineWarmed = true;
  return rows;
}

function sqlLiteral(val: string): string {
  return `'${val.replaceAll("'", "''")}'`;
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v === "bigint") return Number(v);
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toInt(v: unknown, fallback = 0): number {
  return Math.trunc(toNum(v, fallback));
}

function toStr(v: unknown, fallback = ""): string {
  return v === null || v === undefined ? fallback : String(v);
}

export interface PlantSearchItem {
  plantId: number;
  plantName: string;
  state: string;
  operatingMw: number;
  plannedMw: number;
  plantStatus: string;
  subNodeId: number;
  substationName: string;
  lon: number;
  lat: number;
}

export interface DatacenterSearchItem {
  datacenterId: number;
  datacenterName: string;
  operator: string;
  city: string;
  state: string;
  status: string;
  demandMw: number;
  verifiedSubNodeId: number | null;
  verifiedSubstationName: string | null;
  lon: number;
  lat: number;
}

export interface SubstationSearchItem {
  subNodeId: number;
  substationId: number | null;
  name: string;
  state: string;
  county: string;
  owner: string;
  maxVoltageKv: number;
  assetStatus: string;
  isTap: boolean;
  lon: number;
  lat: number;
}

export interface RouteSubstationHop {
  routeRank: number;
  hopOrder: number;
  subNodeId: number;
  substationId: number | null;
  substationName: string;
  nodeKind: string;
  isTap: boolean;
  state: string;
  owner: string;
  incomingKv: number | null;
  outgoingKv: number | null;
  voltageStepped: boolean;
  cumulativeMiles: number;
  lon: number;
  lat: number;
}

export interface RouteCorridorSummary {
  routeRank: number;
  routeMode: "GRID_ROUTED" | "CO_LOCATED_SUBSTATION";
  startSubNodeId: number;
  startSubName: string;
  endSubNodeId: number;
  endSubName: string;
  totalMiles: number;
  weightedCost: number;
  lineSegmentCount: number;
  substationCount: number;
  voltageStepCount: number;
  voltagesKv: number[];
  routeSummary: string;
  hops: RouteSubstationHop[];
  bounds: [number, number, number, number] | null;
}

export type DcLinkMethod = "VERIFIED_SUB_LINK" | "NEAREST_SUB_FALLBACK" | "USER_SELECTED_SUB";

export interface NearbySubstationCandidate {
  subNodeId: number;
  name: string;
  maxVoltageKv: number;
  owner: string;
  assetStatus: string;
  distanceMiles: number;
  lon: number;
  lat: number;
}

export interface GridRoutingResult {
  originLabel: string;
  destinationLabel: string;
  dcLinkMethod?: DcLinkMethod;
  dcTieMiles?: number;
  plantLinkMethod?: string;
  plantTieMiles?: number;
  routes: RouteCorridorSummary[];
  corridorFeatures: FeatureCollection;
  hopFeatures: FeatureCollection;
  tieFeatures: FeatureCollection;
  bounds: [number, number, number, number] | null;
}

export interface ReachablePlantItem {
  rank: number;
  plantId: number;
  plantName: string;
  plantState: string;
  operatingMw: number;
  plannedMw: number;
  plantStatus: string;
  plantSubNodeId: number;
  plantSubName: string;
  gridWeightedCost: number;
  crowFliesMiles: number;
  lon: number;
  lat: number;
}

export interface ReachablePlantsResult {
  datacenterId: number;
  datacenterName: string;
  dcSubNodeId: number;
  dcSubName: string;
  dcLinkMethod: DcLinkMethod;
  dcTieMiles: number;
  dcLon: number;
  dcLat: number;
  plants: ReachablePlantItem[];
  plantFeatures: FeatureCollection;
}

export async function searchPowerPlants(query: string, limit = 20): Promise<PlantSearchItem[]> {
  const q = query.trim();
  const safeLimit = Math.max(1, Math.min(50, limit));
  const whereClause = q
    ? /^\d+$/.test(q)
      ? `WHERE CAST(plant_id AS VARCHAR) LIKE ${sqlLiteral(`${q}%`)} OR LOWER(plant_name) LIKE LOWER(${sqlLiteral(`%${q}%`)})`
      : `WHERE LOWER(plant_name) LIKE LOWER(${sqlLiteral(`%${q}%`)}) OR LOWER(COALESCE(state, '')) = LOWER(${sqlLiteral(q)})`
    : "";

  const rows = await execRoutingSql(`
    WITH dedup AS (
      SELECT
        plant_id,
        ANY_VALUE(plant_name) AS plant_name,
        ANY_VALUE(state) AS state,
        MAX(operating_mw) AS operating_mw,
        MAX(planned_mw) AS planned_mw,
        ANY_VALUE(plant_status) AS plant_status,
        ARG_MIN(sub_node_id, CASE WHEN link_method = 'ENTITY_RELATION_UNIT_SUB' THEN 0 ELSE 1 END * 1000 + COALESCE(distance_miles, 999)) AS sub_node_id,
        ARG_MIN(substation_name, CASE WHEN link_method = 'ENTITY_RELATION_UNIT_SUB' THEN 0 ELSE 1 END * 1000 + COALESCE(distance_miles, 999)) AS substation_name,
        ANY_VALUE(lon) AS lon,
        ANY_VALUE(lat) AS lat
      FROM __hr_plants
      ${whereClause}
      GROUP BY plant_id
    )
    SELECT *
    FROM dedup
    ORDER BY
      ${q ? `CASE WHEN LOWER(plant_name) LIKE LOWER(${sqlLiteral(`${q}%`)}) THEN 0 ELSE 1 END,` : ""}
      (COALESCE(operating_mw, 0) + COALESCE(planned_mw, 0)) DESC
    LIMIT ${safeLimit}
  `);

  return rows.map((r) => ({
    plantId: toInt(r.plant_id),
    plantName: toStr(r.plant_name, `Plant ${r.plant_id}`),
    state: toStr(r.state),
    operatingMw: toNum(r.operating_mw),
    plannedMw: toNum(r.planned_mw),
    plantStatus: toStr(r.plant_status),
    subNodeId: toNum(r.sub_node_id),
    substationName: toStr(r.substation_name),
    lon: toNum(r.lon),
    lat: toNum(r.lat),
  }));
}

export async function searchDatacenters(query: string, limit = 20): Promise<DatacenterSearchItem[]> {
  const q = query.trim();
  const safeLimit = Math.max(1, Math.min(50, limit));
  const whereClause = q
    ? /^\d+$/.test(q)
      ? `WHERE CAST(datacenterid AS VARCHAR) LIKE ${sqlLiteral(`${q}%`)} OR LOWER(datacenter_name) LIKE LOWER(${sqlLiteral(`%${q}%`)})`
      : `WHERE LOWER(datacenter_name) LIKE LOWER(${sqlLiteral(`%${q}%`)})
         OR LOWER(COALESCE(operator, '')) LIKE LOWER(${sqlLiteral(`%${q}%`)})
         OR LOWER(COALESCE(city, '')) LIKE LOWER(${sqlLiteral(`%${q}%`)})
         OR LOWER(COALESCE(state, '')) = LOWER(${sqlLiteral(q)})`
    : "";

  const rows = await execRoutingSql(`
    SELECT
      datacenterid,
      datacenter_name,
      operator,
      city,
      state,
      statusshortdesc,
      demand_mw,
      verified_sub_node_id,
      verified_substation_name,
      lon,
      lat
    FROM __hr_dcs
    ${whereClause}
    ORDER BY
      ${q ? `CASE WHEN LOWER(datacenter_name) LIKE LOWER(${sqlLiteral(`${q}%`)}) THEN 0 ELSE 1 END,` : ""}
      (verified_sub_node_id IS NOT NULL) DESC,
      COALESCE(demand_mw, 0) DESC
    LIMIT ${safeLimit}
  `);

  return rows.map((r) => ({
    datacenterId: toInt(r.datacenterid),
    datacenterName: toStr(r.datacenter_name, `DC ${r.datacenterid}`),
    operator: toStr(r.operator),
    city: toStr(r.city),
    state: toStr(r.state),
    status: toStr(r.statusshortdesc),
    demandMw: toNum(r.demand_mw),
    verifiedSubNodeId: r.verified_sub_node_id != null ? toNum(r.verified_sub_node_id) : null,
    verifiedSubstationName: r.verified_substation_name ? toStr(r.verified_substation_name) : null,
    lon: toNum(r.lon),
    lat: toNum(r.lat),
  }));
}

export async function searchSubstations(query: string, limit = 20): Promise<SubstationSearchItem[]> {
  const q = query.trim();
  const safeLimit = Math.max(1, Math.min(50, limit));
  const whereClause = q
    ? /^\d+$/.test(q)
      ? `WHERE (CAST(sub_node_id AS VARCHAR) LIKE ${sqlLiteral(`${q}%`)} OR CAST(COALESCE(substation_id, 0) AS VARCHAR) LIKE ${sqlLiteral(`${q}%`)})`
      : `WHERE is_tap = FALSE AND (
           LOWER(name) LIKE LOWER(${sqlLiteral(`%${q}%`)})
           OR LOWER(COALESCE(owner, '')) LIKE LOWER(${sqlLiteral(`%${q}%`)})
           OR LOWER(COALESCE(county, '')) LIKE LOWER(${sqlLiteral(`%${q}%`)})
           OR LOWER(COALESCE(state, '')) = LOWER(${sqlLiteral(q)})
         )`
    : "WHERE is_tap = FALSE";

  const rows = await execRoutingSql(`
    SELECT
      sub_node_id,
      substation_id,
      name,
      state,
      county,
      owner,
      max_voltage_kv,
      asset_status,
      is_tap,
      lon,
      lat
    FROM __hr_nodes
    ${whereClause}
    ORDER BY
      ${q ? `CASE WHEN LOWER(name) LIKE LOWER(${sqlLiteral(`${q}%`)}) THEN 0 ELSE 1 END,` : ""}
      COALESCE(max_voltage_kv, 0) DESC
    LIMIT ${safeLimit}
  `);

  return rows.map((r) => ({
    subNodeId: toNum(r.sub_node_id),
    substationId: r.substation_id != null ? toInt(r.substation_id) : null,
    name: toStr(r.name, `Substation ${r.sub_node_id}`),
    state: toStr(r.state),
    county: toStr(r.county),
    owner: toStr(r.owner),
    maxVoltageKv: toInt(r.max_voltage_kv),
    assetStatus: toStr(r.asset_status),
    isTap: Boolean(r.is_tap),
    lon: toNum(r.lon),
    lat: toNum(r.lat),
  }));
}

export async function snapClickToNearestPlant(lon: number, lat: number, maxMiles = 20): Promise<PlantSearchItem | null> {
  const dLat = maxMiles / 68.0;
  const dLon = maxMiles / Math.max(15.0, 69.172 * Math.cos((lat * Math.PI) / 180));
  const rows = await execRoutingSql(`
    SELECT
      plant_id,
      ANY_VALUE(plant_name) AS plant_name,
      ANY_VALUE(state) AS state,
      MAX(operating_mw) AS operating_mw,
      MAX(planned_mw) AS planned_mw,
      ANY_VALUE(plant_status) AS plant_status,
      ANY_VALUE(sub_node_id) AS sub_node_id,
      ANY_VALUE(substation_name) AS substation_name,
      ANY_VALUE(lon) AS lon,
      ANY_VALUE(lat) AS lat,
      MIN(SQRT(POW((lon - ${lon}) * ${69.172 * Math.cos((lat * Math.PI) / 180)}, 2) + POW((lat - ${lat}) * 68.703, 2))) AS click_mi
    FROM __hr_plants
    WHERE lon BETWEEN ${lon - dLon} AND ${lon + dLon}
      AND lat BETWEEN ${lat - dLat} AND ${lat + dLat}
    GROUP BY plant_id
    HAVING MIN(SQRT(POW((lon - ${lon}) * ${69.172 * Math.cos((lat * Math.PI) / 180)}, 2) + POW((lat - ${lat}) * 68.703, 2))) <= ${maxMiles}
    ORDER BY click_mi ASC
    LIMIT 1
  `);
  if (rows.length === 0) return null;
  const r = rows[0]!;
  return {
    plantId: toInt(r.plant_id),
    plantName: toStr(r.plant_name),
    state: toStr(r.state),
    operatingMw: toNum(r.operating_mw),
    plannedMw: toNum(r.planned_mw),
    plantStatus: toStr(r.plant_status),
    subNodeId: toNum(r.sub_node_id),
    substationName: toStr(r.substation_name),
    lon: toNum(r.lon),
    lat: toNum(r.lat),
  };
}

export async function snapClickToNearestDatacenter(
  lon: number,
  lat: number,
  maxMiles = 20,
): Promise<DatacenterSearchItem | null> {
  const dLat = maxMiles / 68.0;
  const dLon = maxMiles / Math.max(15.0, 69.172 * Math.cos((lat * Math.PI) / 180));
  const rows = await execRoutingSql(`
    SELECT
      datacenterid,
      datacenter_name,
      operator,
      city,
      state,
      statusshortdesc,
      demand_mw,
      verified_sub_node_id,
      verified_substation_name,
      lon,
      lat,
      SQRT(POW((lon - ${lon}) * ${69.172 * Math.cos((lat * Math.PI) / 180)}, 2) + POW((lat - ${lat}) * 68.703, 2)) AS click_mi
    FROM __hr_dcs
    WHERE lon BETWEEN ${lon - dLon} AND ${lon + dLon}
      AND lat BETWEEN ${lat - dLat} AND ${lat + dLat}
    ORDER BY click_mi ASC
    LIMIT 1
  `);
  if (rows.length === 0 || toNum(rows[0]!.click_mi, 999) > maxMiles) return null;
  const r = rows[0]!;
  return {
    datacenterId: toInt(r.datacenterid),
    datacenterName: toStr(r.datacenter_name),
    operator: toStr(r.operator),
    city: toStr(r.city),
    state: toStr(r.state),
    status: toStr(r.statusshortdesc),
    demandMw: toNum(r.demand_mw),
    verifiedSubNodeId: r.verified_sub_node_id != null ? toNum(r.verified_sub_node_id) : null,
    verifiedSubstationName: r.verified_substation_name ? toStr(r.verified_substation_name) : null,
    lon: toNum(r.lon),
    lat: toNum(r.lat),
  };
}

export async function snapClickToNearestSubstation(
  lon: number,
  lat: number,
  maxMiles = 20,
): Promise<SubstationSearchItem | null> {
  const dLat = maxMiles / 68.0;
  const dLon = maxMiles / Math.max(15.0, 69.172 * Math.cos((lat * Math.PI) / 180));
  const rows = await execRoutingSql(`
    SELECT
      sub_node_id,
      substation_id,
      name,
      state,
      county,
      owner,
      max_voltage_kv,
      asset_status,
      is_tap,
      lon,
      lat,
      SQRT(POW((lon - ${lon}) * ${69.172 * Math.cos((lat * Math.PI) / 180)}, 2) + POW((lat - ${lat}) * 68.703, 2)) AS click_mi
    FROM __hr_nodes
    WHERE is_tap = FALSE
      AND lon BETWEEN ${lon - dLon} AND ${lon + dLon}
      AND lat BETWEEN ${lat - dLat} AND ${lat + dLat}
    ORDER BY click_mi ASC
    LIMIT 1
  `);
  if (rows.length === 0 || toNum(rows[0]!.click_mi, 999) > maxMiles) return null;
  const r = rows[0]!;
  return {
    subNodeId: toNum(r.sub_node_id),
    substationId: r.substation_id != null ? toInt(r.substation_id) : null,
    name: toStr(r.name),
    state: toStr(r.state),
    county: toStr(r.county),
    owner: toStr(r.owner),
    maxVoltageKv: toInt(r.max_voltage_kv),
    assetStatus: toStr(r.asset_status),
    isTap: Boolean(r.is_tap),
    lon: toNum(r.lon),
    lat: toNum(r.lat),
  };
}

interface ResolvedDcEndpoint {
  datacenterName: string;
  dcLon: number;
  dcLat: number;
  subNodeId: number;
  subName: string;
  subLon: number;
  subLat: number;
  linkMethod: DcLinkMethod;
  tieMiles: number;
}

/**
 * Lists nearby non-tap substations within `fallbackDcMiles` of a Data Center
 * matching `minKv` and `includeProposed`, ordered closest-first so users can
 * manually pick an entry substation for unverified data centers.
 */
export async function listNearbySubstationsForDatacenter(
  datacenterId: number,
  minKv = 0,
  includeProposed = false,
  fallbackDcMiles = 10,
  limit = 10,
): Promise<NearbySubstationCandidate[]> {
  const dcRows = await execRoutingSql(`
    SELECT lon, lat
    FROM __hr_dcs
    WHERE datacenterid = ${Math.trunc(datacenterId)}
    LIMIT 1
  `);
  if (dcRows.length === 0) return [];
  const dcLon = toNum(dcRows[0]!.lon);
  const dcLat = toNum(dcRows[0]!.lat);

  const radius = Math.max(1, fallbackDcMiles);
  const dLat = radius / 68.0;
  const cosLat = Math.max(0.2, Math.cos((dcLat * Math.PI) / 180));
  const dLon = radius / (69.172 * cosLat);
  const statusSql = includeProposed ? "" : "AND n.asset_status = 'IN_SERVICE'";
  const kvFloor = Math.max(0, Math.trunc(minKv));
  const safeLimit = Math.max(1, Math.min(25, Math.trunc(limit)));

  const subRows = await execRoutingSql(`
    SELECT
      n.sub_node_id,
      n.name,
      n.max_voltage_kv,
      n.owner,
      n.asset_status,
      n.lon,
      n.lat,
      ROUND(SQRT(POW((n.lon - ${dcLon}) * ${69.172 * cosLat}, 2) + POW((n.lat - ${dcLat}) * 68.703, 2)), 2) AS dist_mi
    FROM __hr_nodes n
    WHERE n.is_tap = FALSE
      ${statusSql}
      AND n.lon BETWEEN ${dcLon - dLon} AND ${dcLon + dLon}
      AND n.lat BETWEEN ${dcLat - dLat} AND ${dcLat + dLat}
      AND EXISTS (
        SELECT 1 FROM __hr_buses b
        WHERE b.sub_node_id = n.sub_node_id AND b.voltage_kv >= ${kvFloor}
      )
    ORDER BY dist_mi ASC, COALESCE(n.max_voltage_kv, 0) DESC
    LIMIT ${safeLimit}
  `);

  return subRows
    .map((s) => ({
      subNodeId: toNum(s.sub_node_id),
      name: toStr(s.name, `Substation ${s.sub_node_id}`),
      maxVoltageKv: toInt(s.max_voltage_kv),
      owner: toStr(s.owner),
      assetStatus: toStr(s.asset_status),
      distanceMiles: toNum(s.dist_mi),
      lon: toNum(s.lon),
      lat: toNum(s.lat),
    }))
    .filter((c) => c.distanceMiles <= radius);
}

async function resolveDcSubstationCandidates(
  datacenterId: number,
  minKv: number,
  includeProposed: boolean,
  fallbackDcMiles: number,
  overrideDcSubNodeId?: number | null,
): Promise<ResolvedDcEndpoint[]> {
  const dcRows = await execRoutingSql(`
    SELECT
      dc.datacenterid,
      dc.datacenter_name,
      dc.lon,
      dc.lat,
      dc.verified_sub_node_id,
      dc.verified_substation_name,
      dc.verified_distance_miles,
      vn.lon AS v_sub_lon,
      vn.lat AS v_sub_lat,
      vn.name AS v_sub_name
    FROM __hr_dcs dc
    LEFT JOIN __hr_nodes vn ON vn.sub_node_id = dc.verified_sub_node_id
    WHERE dc.datacenterid = ${Math.trunc(datacenterId)}
    LIMIT 1
  `);
  if (dcRows.length === 0) {
    throw new Error(`Data Center ID ${datacenterId} was not found in dc_lookup.`);
  }
  const dc = dcRows[0]!;
  const dcLon = toNum(dc.lon);
  const dcLat = toNum(dc.lat);
  const dcName = toStr(dc.datacenter_name, `Data Center ${datacenterId}`);
  const cosLat = Math.max(0.2, Math.cos((dcLat * Math.PI) / 180));

  if (overrideDcSubNodeId != null && Number.isFinite(overrideDcSubNodeId)) {
    const ovRows = await execRoutingSql(`
      SELECT
        sub_node_id,
        name,
        lon,
        lat,
        ROUND(SQRT(POW((lon - ${dcLon}) * ${69.172 * cosLat}, 2) + POW((lat - ${dcLat}) * 68.703, 2)), 2) AS dist_mi
      FROM __hr_nodes
      WHERE sub_node_id = ${Math.trunc(overrideDcSubNodeId)}
      LIMIT 1
    `);
    if (ovRows.length === 0) {
      throw new Error(`Selected override substation ${overrideDcSubNodeId} was not found.`);
    }
    const ov = ovRows[0]!;
    return [
      {
        datacenterName: dcName,
        dcLon,
        dcLat,
        subNodeId: toNum(ov.sub_node_id),
        subName: toStr(ov.name, `Substation ${ov.sub_node_id}`),
        subLon: toNum(ov.lon),
        subLat: toNum(ov.lat),
        linkMethod: "USER_SELECTED_SUB",
        tieMiles: toNum(ov.dist_mi),
      },
    ];
  }

  if (dc.verified_sub_node_id != null && dc.v_sub_lon != null) {
    return [
      {
        datacenterName: dcName,
        dcLon,
        dcLat,
        subNodeId: toNum(dc.verified_sub_node_id),
        subName: toStr(dc.v_sub_name || dc.verified_substation_name, "Verified Substation"),
        subLon: toNum(dc.v_sub_lon),
        subLat: toNum(dc.v_sub_lat),
        linkMethod: "VERIFIED_SUB_LINK",
        tieMiles: toNum(dc.verified_distance_miles),
      },
    ];
  }

  const radius = Math.max(1, fallbackDcMiles);
  const dLat = radius / 68.0;
  const dLon = radius / (69.172 * cosLat);
  const statusSql = includeProposed ? "" : "AND n.asset_status = 'IN_SERVICE'";
  const kvFloor = Math.max(0, Math.trunc(minKv));

  const subRows = await execRoutingSql(`
    SELECT
      n.sub_node_id,
      n.name,
      n.lon,
      n.lat,
      ROUND(SQRT(POW((n.lon - ${dcLon}) * ${69.172 * cosLat}, 2) + POW((n.lat - ${dcLat}) * 68.703, 2)), 2) AS dist_mi
    FROM __hr_nodes n
    WHERE n.is_tap = FALSE
      ${statusSql}
      AND n.lon BETWEEN ${dcLon - dLon} AND ${dcLon + dLon}
      AND n.lat BETWEEN ${dcLat - dLat} AND ${dcLat + dLat}
      AND EXISTS (
        SELECT 1 FROM __hr_buses b
        WHERE b.sub_node_id = n.sub_node_id AND b.voltage_kv >= ${kvFloor}
      )
    ORDER BY dist_mi ASC, COALESCE(n.max_voltage_kv, 0) DESC
    LIMIT 3
  `);

  const validCandidates = subRows.filter((s) => toNum(s.dist_mi, 9999) <= radius);
  if (validCandidates.length === 0) {
    throw new Error(
      `No substation (${kvFloor > 0 ? `>= ${kvFloor} kV` : "any voltage"}) found within ${radius} miles of "${dcName}". Try increasing the Fallback Radius or lowering Min Voltage.`,
    );
  }
  return validCandidates.map((s) => ({
    datacenterName: dcName,
    dcLon,
    dcLat,
    subNodeId: toNum(s.sub_node_id),
    subName: toStr(s.name, `Substation ${s.sub_node_id}`),
    subLon: toNum(s.lon),
    subLat: toNum(s.lat),
    linkMethod: "NEAREST_SUB_FALLBACK",
    tieMiles: toNum(s.dist_mi),
  }));
}

function updateBounds(
  bounds: [number, number, number, number] | null,
  lon: number,
  lat: number,
): [number, number, number, number] {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    return bounds ?? [-98, 30, -95, 33];
  }
  if (!bounds) return [lon, lat, lon, lat];
  return [
    Math.min(bounds[0], lon),
    Math.min(bounds[1], lat),
    Math.max(bounds[2], lon),
    Math.max(bounds[3], lat),
  ];
}

function expandBoundsFromGeometry(
  bounds: [number, number, number, number] | null,
  geom: Geometry,
): [number, number, number, number] | null {
  if (geom.type === "Point") {
    return updateBounds(bounds, geom.coordinates[0]!, geom.coordinates[1]!);
  }
  if (geom.type === "LineString") {
    for (const pt of geom.coordinates) {
      bounds = updateBounds(bounds, pt[0]!, pt[1]!);
    }
    return bounds;
  }
  if (geom.type === "MultiLineString") {
    for (const line of geom.coordinates) {
      for (const pt of line) {
        bounds = updateBounds(bounds, pt[0]!, pt[1]!);
      }
    }
    return bounds;
  }
  return bounds;
}

export interface RouteSubstationsOptions {
  startSubNodeId: number;
  endSubNodeId: number;
  k?: number;
  minKv?: number;
  includeProposed?: boolean;
  originMeta?: {
    label: string;
    lon: number;
    lat: number;
    kind: "PLANT" | "SUBSTATION";
    linkMethod?: string;
    tieMiles?: number;
  };
  destMeta?: {
    label: string;
    lon: number;
    lat: number;
    kind: "DATACENTER" | "SUBSTATION";
    linkMethod?: DcLinkMethod;
    tieMiles?: number;
  };
}

export async function routeBetweenSubstations(
  opts: RouteSubstationsOptions,
): Promise<GridRoutingResult> {
  const startSub = Math.trunc(opts.startSubNodeId);
  const endSub = Math.trunc(opts.endSubNodeId);
  const k = Math.max(1, Math.min(3, Math.trunc(opts.k ?? 1)));
  const minKv = Math.max(0, Math.trunc(opts.minKv ?? 0));
  const includeProposed = Boolean(opts.includeProposed);

  const endpointRows = await execRoutingSql(`
    SELECT sub_node_id, substation_id, name, node_kind, is_tap, state, owner, max_voltage_kv, lon, lat
    FROM __hr_nodes
    WHERE sub_node_id IN (${startSub}, ${endSub})
  `);
  const startNode = endpointRows.find((r) => toNum(r.sub_node_id) === startSub);
  const endNode = endpointRows.find((r) => toNum(r.sub_node_id) === endSub);
  if (!startNode || !endNode) {
    throw new Error("Start or destination substation was not found in network_nodes.");
  }

  const startLon = toNum(startNode.lon);
  const startLat = toNum(startNode.lat);
  const endLon = toNum(endNode.lon);
  const endLat = toNum(endNode.lat);
  const startSubName = toStr(startNode.name, `Substation ${startSub}`);
  const endSubName = toStr(endNode.name, `Substation ${endSub}`);

  let bounds: [number, number, number, number] | null = null;
  bounds = updateBounds(bounds, startLon, startLat);
  bounds = updateBounds(bounds, endLon, endLat);

  const tieFeaturesList: Feature[] = [];
  if (opts.originMeta) {
    bounds = updateBounds(bounds, opts.originMeta.lon, opts.originMeta.lat);
    tieFeaturesList.push({
      type: "Feature",
      properties: {
        role: "ORIGIN_TIE",
        endpoint: opts.originMeta.label,
        substation: startSubName,
        tie_miles: opts.originMeta.tieMiles ?? 0,
        link_method: opts.originMeta.linkMethod ?? "POI",
      },
      geometry: {
        type: "LineString",
        coordinates: [
          [opts.originMeta.lon, opts.originMeta.lat],
          [startLon, startLat],
        ],
      } satisfies LineString,
    });
    tieFeaturesList.push({
      type: "Feature",
      properties: {
        role: opts.originMeta.kind,
        label:
          opts.originMeta.kind === "PLANT"
            ? `PLANT: ${opts.originMeta.label}`
            : `ORIGIN: ${opts.originMeta.label}`,
        endpoint: opts.originMeta.label,
      },
      geometry: {
        type: "Point",
        coordinates: [opts.originMeta.lon, opts.originMeta.lat],
      } satisfies Point,
    });
  }

  if (opts.destMeta) {
    bounds = updateBounds(bounds, opts.destMeta.lon, opts.destMeta.lat);
    tieFeaturesList.push({
      type: "Feature",
      properties: {
        role: "DEST_TIE",
        endpoint: opts.destMeta.label,
        substation: endSubName,
        tie_miles: opts.destMeta.tieMiles ?? 0,
        link_method: opts.destMeta.linkMethod ?? "DIRECT",
      },
      geometry: {
        type: "LineString",
        coordinates: [
          [endLon, endLat],
          [opts.destMeta.lon, opts.destMeta.lat],
        ],
      } satisfies LineString,
    });
    tieFeaturesList.push({
      type: "Feature",
      properties: {
        role: opts.destMeta.kind,
        label:
          opts.destMeta.kind === "DATACENTER"
            ? `DC: ${opts.destMeta.label}`
            : `DEST: ${opts.destMeta.label}`,
        endpoint: opts.destMeta.label,
      },
      geometry: {
        type: "Point",
        coordinates: [opts.destMeta.lon, opts.destMeta.lat],
      } satisfies Point,
    });
  }

  // Handle co-located Plant & Data Center sharing the exact same POI substation
  if (startSub === endSub) {
    const hop: RouteSubstationHop = {
      routeRank: 1,
      hopOrder: 1,
      subNodeId: startSub,
      substationId: startNode.substation_id != null ? toInt(startNode.substation_id) : null,
      substationName: startSubName,
      nodeKind: toStr(startNode.node_kind, "SUBSTATION"),
      isTap: Boolean(startNode.is_tap),
      state: toStr(startNode.state),
      owner: toStr(startNode.owner),
      incomingKv: toInt(startNode.max_voltage_kv),
      outgoingKv: toInt(startNode.max_voltage_kv),
      voltageStepped: false,
      cumulativeMiles: 0,
      lon: startLon,
      lat: startLat,
    };
    return {
      originLabel: opts.originMeta?.label ?? startSubName,
      destinationLabel: opts.destMeta?.label ?? endSubName,
      dcLinkMethod: opts.destMeta?.linkMethod,
      dcTieMiles: opts.destMeta?.tieMiles,
      plantLinkMethod: opts.originMeta?.linkMethod,
      plantTieMiles: opts.originMeta?.tieMiles,
      routes: [
        {
          routeRank: 1,
          routeMode: "CO_LOCATED_SUBSTATION",
          startSubNodeId: startSub,
          startSubName,
          endSubNodeId: endSub,
          endSubName,
          totalMiles: 0,
          weightedCost: 0,
          lineSegmentCount: 0,
          substationCount: 1,
          voltageStepCount: 0,
          voltagesKv: [toInt(startNode.max_voltage_kv)].filter((v) => v > 0),
          routeSummary: `${startSubName} (Co-located POI)`,
          hops: [hop],
          bounds,
        },
      ],
      corridorFeatures: { type: "FeatureCollection", features: [] },
      hopFeatures: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {
              route_rank: 1,
              hop_order: 1,
              substation_name: startSubName,
              label: `#1 ${startSubName}`,
              voltage_stepped: false,
              cumulative_miles: 0,
            },
            geometry: { type: "Point", coordinates: [startLon, startLat] },
          },
        ],
      },
      tieFeatures: { type: "FeatureCollection", features: tieFeaturesList },
      bounds,
    };
  }

  // Try corridor bounding box first, expanding if needed; give k>1 extra room for wide alternate loops
  const degDist = Math.hypot(endLon - startLon, endLat - startLat);
  const kPadBoost = k > 1 ? 1.2 : 0.0;
  const paddings = [
    Math.max(2.2 + kPadBoost, degDist * (k > 1 ? 1.55 : 1.25)),
    Math.min(13.0, Math.max(6.0 + kPadBoost, degDist * 2.4)),
  ];
  const statusClause = includeProposed ? "" : "AND asset_status = 'IN_SERVICE'";

  const buildSpanCondition = (pairs: string[]): string =>
    pairs
      .map((key) => {
        const [a, b] = key.split(":");
        return `(u_sub_node_id = ${a} AND v_sub_node_id = ${b}) OR (u_sub_node_id = ${b} AND v_sub_node_id = ${a})`;
      })
      .join(" OR ");

  const runSingleCorridorPass = async (
    minLon: number,
    maxLon: number,
    minLat: number,
    maxLat: number,
    spanUseCounts: Map<string, number>,
  ): Promise<Record<string, unknown>[]> => {
    const usedOnce: string[] = [];
    const usedMulti: string[] = [];
    for (const [spanKey, count] of spanUseCounts.entries()) {
      if (count >= 2) usedMulti.push(spanKey);
      else if (count === 1) usedOnce.push(spanKey);
    }

    let multExpr = "1.0";
    if (usedMulti.length > 0 && usedOnce.length > 0) {
      multExpr = `CASE WHEN edge_kind = 'LINE' AND (${buildSpanCondition(usedMulti)}) THEN 25.0 WHEN edge_kind = 'LINE' AND (${buildSpanCondition(usedOnce)}) THEN 5.0 ELSE 1.0 END`;
    } else if (usedMulti.length > 0) {
      multExpr = `CASE WHEN edge_kind = 'LINE' AND (${buildSpanCondition(usedMulti)}) THEN 25.0 ELSE 1.0 END`;
    } else if (usedOnce.length > 0) {
      multExpr = `CASE WHEN edge_kind = 'LINE' AND (${buildSpanCondition(usedOnce)}) THEN 5.0 ELSE 1.0 END`;
    }

    const costExpr =
      multExpr === "1.0"
        ? "CAST(cost AS DOUBLE) AS cost, CAST(reverse_cost AS DOUBLE) AS reverse_cost"
        : `CAST(cost * (${multExpr}) AS DOUBLE) AS cost, CAST(reverse_cost * (${multExpr}) AS DOUBLE) AS reverse_cost`;

    const innerEdgesSql = [
      `SELECT CAST(edge_id AS BIGINT) AS id, CAST(source AS BIGINT) AS source, CAST(target AS BIGINT) AS target, ${costExpr}`,
      "FROM __hr_edges",
      `WHERE cx BETWEEN ${minLon.toFixed(4)} AND ${maxLon.toFixed(4)}`,
      `AND cy BETWEEN ${minLat.toFixed(4)} AND ${maxLat.toFixed(4)}`,
      statusClause,
      `AND ((edge_kind = 'TERMINAL' AND u_sub_node_id IN (${startSub}, ${endSub}) AND to_voltage_kv >= ${minKv})`,
      `OR (edge_kind = 'TRANSFORMER' AND LEAST(voltage_kv, to_voltage_kv) >= ${minKv})`,
      `OR (edge_kind = 'LINE' AND voltage_kv >= ${minKv}))`,
    ]
      .filter(Boolean)
      .join(" ");

    const routerCall = `SELECT seq, 1 AS path_id, path_seq, node, edge, cost FROM duckrouting_dijkstra(${sqlLiteral(innerEdgesSql)}, ${startSub}::BIGINT, ${endSub}::BIGINT, directed := FALSE)`;

    return execRoutingSql(`
      WITH raw_paths AS (
        ${routerCall}
      ),
      enriched AS (
        SELECT
          1 AS route_rank,
          CAST(r.path_seq AS INTEGER) AS path_seq,
          e.edge_kind,
          COALESCE(bv.sub_node_id, r.node) AS curr_sub_node_id,
          LEAD(COALESCE(bv.sub_node_id, r.node)) OVER (PARTITION BY r.path_id ORDER BY r.path_seq) AS next_sub_node_id,
          bv.voltage_kv AS curr_bus_kv,
          LEAD(bv.voltage_kv) OVER (PARTITION BY r.path_id ORDER BY r.path_seq) AS next_bus_kv,
          e.v_sub_node_id,
          e.voltage_kv,
          e.to_voltage_kv,
          e.ac_dc_type,
          e.asset_status,
          e.label,
          e.owner,
          e.total_circuits,
          COALESCE(e.length_mi, 0.0) AS length_mi,
          COALESCE(e.cost, 0.0) AS step_cost,
          e.geom AS raw_geom
        FROM raw_paths r
        LEFT JOIN __hr_edges e ON r.edge = e.edge_id
        LEFT JOIN __hr_buses bv ON r.node = bv.vertex_id
      ),
      meaningful_steps AS (
        SELECT
          en.route_rank,
          CAST(ROW_NUMBER() OVER (PARTITION BY en.route_rank ORDER BY en.path_seq) AS INTEGER) AS step_seq,
          en.edge_kind AS step_type,
          en.curr_sub_node_id AS from_node,
          en.next_sub_node_id AS to_node,
          CASE WHEN en.edge_kind = 'TRANSFORMER' THEN COALESCE(en.curr_bus_kv, en.voltage_kv) ELSE en.voltage_kv END AS v_kv,
          CASE WHEN en.edge_kind = 'TRANSFORMER' THEN COALESCE(en.next_bus_kv, en.to_voltage_kv) ELSE en.to_voltage_kv END AS to_v_kv,
          en.ac_dc_type,
          en.asset_status,
          en.label,
          en.owner,
          en.total_circuits,
          ROUND(en.length_mi, 2) AS segment_miles,
          ROUND(SUM(en.length_mi) OVER (PARTITION BY en.route_rank ORDER BY en.path_seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW), 2) AS cumulative_miles,
          ROUND(en.step_cost, 2) AS step_cost,
          CASE
            WHEN en.edge_kind = 'LINE' AND en.curr_sub_node_id = en.v_sub_node_id THEN ST_AsGeoJSON(ST_Reverse(en.raw_geom))
            WHEN en.edge_kind = 'LINE' THEN ST_AsGeoJSON(en.raw_geom)
            ELSE NULL
          END AS geom_json
        FROM enriched en
        WHERE en.edge_kind IN ('LINE', 'TRANSFORMER')
      )
      SELECT
        ms.route_rank,
        ms.step_seq,
        ms.step_type,
        n1.sub_node_id AS from_sub_node_id,
        n1.substation_id AS from_sub_id,
        n1.name AS from_sub_name,
        n1.node_kind AS from_node_kind,
        n1.is_tap AS from_is_tap,
        n1.state AS from_state,
        n1.owner AS from_owner,
        n1.lon AS from_lon,
        n1.lat AS from_lat,
        n2.sub_node_id AS to_sub_node_id,
        n2.substation_id AS to_sub_id,
        n2.name AS to_sub_name,
        n2.node_kind AS to_node_kind,
        n2.is_tap AS to_is_tap,
        n2.state AS to_state,
        n2.owner AS to_owner,
        n2.lon AS to_lon,
        n2.lat AS to_lat,
        ms.v_kv AS voltage_kv,
        ms.to_v_kv AS to_voltage_kv,
        ms.ac_dc_type,
        ms.asset_status,
        ms.label AS line_or_step_name,
        ms.owner,
        ms.total_circuits,
        ms.segment_miles,
        ms.cumulative_miles,
        ms.step_cost,
        ms.geom_json
      FROM meaningful_steps ms
      JOIN __hr_nodes n1 ON n1.sub_node_id = ms.from_node
      JOIN __hr_nodes n2 ON n2.sub_node_id = ms.to_node
      ORDER BY ms.step_seq ASC
    `);
  };

  let stepRows: Record<string, unknown>[] = [];
  for (const pad of paddings) {
    const minLon = Math.min(startLon, endLon) - pad;
    const maxLon = Math.max(startLon, endLon) + pad;
    const minLat = Math.min(startLat, endLat) - pad;
    const maxLat = Math.max(startLat, endLat) + pad;

    const spanUseCounts = new Map<string, number>();
    const seenCorridorSignatures = new Set<string>();
    const collectedRows: Record<string, unknown>[] = [];

    const firstPass = await runSingleCorridorPass(minLon, maxLon, minLat, maxLat, spanUseCounts);
    if (firstPass.length === 0) {
      continue;
    }

    const recordCorridorPass = (rows: Record<string, unknown>[]) => {
      const lineRows = rows.filter((r) => toStr(r.step_type) === "LINE");
      for (const r of lineRows) {
        const u = toNum(r.from_sub_node_id);
        const v = toNum(r.to_sub_node_id);
        const key = `${Math.min(u, v)}:${Math.max(u, v)}`;
        spanUseCounts.set(key, (spanUseCounts.get(key) ?? 0) + 1);
      }
      const sig = lineRows
        .map((r) => `${toNum(r.from_sub_node_id)}->${toNum(r.to_sub_node_id)}`)
        .join("|");
      if (!sig || seenCorridorSignatures.has(sig)) {
        return;
      }
      seenCorridorSignatures.add(sig);
      const assignedRank = seenCorridorSignatures.size;
      for (const r of rows) {
        collectedRows.push({ ...r, route_rank: assignedRank });
      }
    };

    recordCorridorPass(firstPass);

    // Iterative Corridor-Penalized Dijkstra for k = 2..3: penalizes substation spans
    // already traversed so alternate routes take genuinely distinct geographic corridors
    // rather than twin circuits or parallel voltage buses on the same right-of-way.
    const maxExtraAttempts = k > 1 ? k + 1 : 1;
    for (let attempt = 2; attempt <= maxExtraAttempts && seenCorridorSignatures.size < k; attempt++) {
      const nextPass = await runSingleCorridorPass(minLon, maxLon, minLat, maxLat, spanUseCounts);
      if (nextPass.length === 0) break;
      recordCorridorPass(nextPass);
    }

    stepRows = collectedRows;
    break;
  }

  if (stepRows.length === 0) {
    throw new Error(
      `No connected transmission path found between "${startSubName}" and "${endSubName}"${minKv > 0 ? ` at >= ${minKv} kV` : ""}${!includeProposed ? " (in-service grid)" : ""}. Try lowering Min Voltage or enabling Proposed Assets.`,
    );
  }

  // Group steps by route_rank and build GeoJSON + ordered substation hops
  const stepsByRank = new Map<number, Record<string, unknown>[]>();
  for (const row of stepRows) {
    const rank = toInt(row.route_rank, 1);
    const list = stepsByRank.get(rank) ?? [];
    list.push(row);
    stepsByRank.set(rank, list);
  }

  const routes: RouteCorridorSummary[] = [];
  const corridorFeatures: Feature[] = [];
  const hopFeatures: Feature[] = [];

  // Draw backup routes first so Rank #1 draws cleanly on top
  const sortedRanks = Array.from(stepsByRank.keys()).sort((a, b) => a - b);

  for (const rank of sortedRanks) {
    const steps = stepsByRank.get(rank)!;
    const lineSteps = steps.filter((s) => toStr(s.step_type) === "LINE");
    let totalMiles = 0;
    let weightedCost = 0;
    let routeBounds: [number, number, number, number] | null = null;
    const kvSet = new Set<number>();

    for (const s of steps) {
      weightedCost += toNum(s.step_cost);
      if (toStr(s.step_type) === "LINE") {
        totalMiles += toNum(s.segment_miles);
        const kv = toInt(s.voltage_kv);
        if (kv > 0) kvSet.add(kv);

        const rawJson = toStr(s.geom_json);
        if (rawJson) {
          try {
            const geom = JSON.parse(rawJson) as Geometry;
            bounds = expandBoundsFromGeometry(bounds, geom);
            routeBounds = expandBoundsFromGeometry(routeBounds, geom);
            corridorFeatures.push({
              type: "Feature",
              properties: {
                route_rank: rank,
                route_label: rank === 1 ? "Primary Route (#1)" : `Alternate Route (#${rank})`,
                step_seq: toInt(s.step_seq),
                from_substation: toStr(s.from_sub_name),
                to_substation: toStr(s.to_sub_name),
                voltage_kv: kv,
                ac_dc_type: toStr(s.ac_dc_type, "AC"),
                asset_status: toStr(s.asset_status),
                segment_miles: toNum(s.segment_miles),
                cumulative_miles: toNum(s.cumulative_miles),
                line_name: toStr(s.line_or_step_name),
                owner: toStr(s.owner),
                circuits: toInt(s.total_circuits, 1),
              },
              geometry: geom,
            });
          } catch {
            // Skip malformed segment geometry
          }
        }
      }
    }

    // Build ordered physical Substation / Tap hops (mirrors route_substations_nodes)
    const hops: RouteSubstationHop[] = [];
    if (lineSteps.length > 0) {
      const first = lineSteps[0]!;
      hops.push({
        routeRank: rank,
        hopOrder: 1,
        subNodeId: toNum(first.from_sub_node_id),
        substationId: first.from_sub_id != null ? toInt(first.from_sub_id) : null,
        substationName: toStr(first.from_sub_name),
        nodeKind: toStr(first.from_node_kind),
        isTap: Boolean(first.from_is_tap),
        state: toStr(first.from_state),
        owner: toStr(first.from_owner),
        incomingKv: null,
        outgoingKv: toInt(first.voltage_kv),
        voltageStepped: false,
        cumulativeMiles: 0,
        lon: toNum(first.from_lon),
        lat: toNum(first.from_lat),
      });

      for (let i = 0; i < lineSteps.length; i++) {
        const cur = lineSteps[i]!;
        const next = lineSteps[i + 1];
        const inKv = toInt(cur.voltage_kv);
        const outKv = next ? toInt(next.voltage_kv) : null;
        const stepped = outKv !== null && inKv !== outKv;
        hops.push({
          routeRank: rank,
          hopOrder: i + 2,
          subNodeId: toNum(cur.to_sub_node_id),
          substationId: cur.to_sub_id != null ? toInt(cur.to_sub_id) : null,
          substationName: toStr(cur.to_sub_name),
          nodeKind: toStr(cur.to_node_kind),
          isTap: Boolean(cur.to_is_tap),
          state: toStr(cur.to_state),
          owner: toStr(cur.to_owner),
          incomingKv: inKv,
          outgoingKv: outKv,
          voltageStepped: stepped,
          cumulativeMiles: toNum(cur.cumulative_miles),
          lon: toNum(cur.to_lon),
          lat: toNum(cur.to_lat),
        });
      }
    }

    // Emit hop Point markers for ALL routes (1..k) so filtering by route_rank shows each route's substations
    const routeLabel = rank === 1 ? "Primary Route (#1)" : `Alternate Route (#${rank})`;
    for (const h of hops) {
      routeBounds = updateBounds(routeBounds, h.lon, h.lat);
      const kvTag = h.voltageStepped
        ? ` [${h.incomingKv}→${h.outgoingKv} kV]`
        : h.hopOrder === 1 && h.outgoingKv
          ? ` [${h.outgoingKv} kV]`
          : "";
      hopFeatures.push({
        type: "Feature",
        properties: {
          route_rank: h.routeRank,
          route_label: routeLabel,
          hop_order: h.hopOrder,
          substation_id: h.substationId,
          substation_name: h.substationName,
          node_kind: h.nodeKind,
          is_tap: h.isTap,
          state: h.state,
          owner: h.owner,
          incoming_kv: h.incomingKv,
          outgoing_kv: h.outgoingKv,
          voltage_stepped: h.voltageStepped,
          cumulative_miles: h.cumulativeMiles,
          label: `#${h.hopOrder} ${h.substationName}${kvTag}`,
        },
        geometry: {
          type: "Point",
          coordinates: [h.lon, h.lat],
        },
      });
    }

    const voltageStepCount = hops.filter((h) => h.voltageStepped).length;
    const summaryLabels = hops.map((h) => {
      if (h.voltageStepped) return `${h.substationName} [${h.incomingKv}→${h.outgoingKv} kV]`;
      if (h.hopOrder === 1 && h.outgoingKv) return `${h.substationName} [${h.outgoingKv} kV]`;
      return h.substationName;
    });

    routes.push({
      routeRank: rank,
      routeMode: "GRID_ROUTED",
      startSubNodeId: startSub,
      startSubName,
      endSubNodeId: endSub,
      endSubName,
      totalMiles: Number(totalMiles.toFixed(2)),
      weightedCost: Number(weightedCost.toFixed(2)),
      lineSegmentCount: lineSteps.length,
      substationCount: hops.length,
      voltageStepCount,
      voltagesKv: Array.from(kvSet).sort((a, b) => b - a),
      routeSummary: summaryLabels.join(" → "),
      hops,
      bounds: routeBounds,
    });
  }

  // Reverse feature draw order so Rank #3/#2 draw beneath Primary Rank #1
  corridorFeatures.sort(
    (a, b) => toInt(b.properties?.route_rank, 1) - toInt(a.properties?.route_rank, 1),
  );
  hopFeatures.sort(
    (a, b) => toInt(b.properties?.route_rank, 1) - toInt(a.properties?.route_rank, 1),
  );

  return {
    originLabel: opts.originMeta?.label ?? startSubName,
    destinationLabel: opts.destMeta?.label ?? endSubName,
    dcLinkMethod: opts.destMeta?.linkMethod,
    dcTieMiles: opts.destMeta?.tieMiles,
    plantLinkMethod: opts.originMeta?.linkMethod,
    plantTieMiles: opts.originMeta?.tieMiles,
    routes,
    corridorFeatures: { type: "FeatureCollection", features: corridorFeatures },
    hopFeatures: { type: "FeatureCollection", features: hopFeatures },
    tieFeatures: { type: "FeatureCollection", features: tieFeaturesList },
    bounds,
  };
}

export interface RoutePlantToDcOptions {
  plantId: number;
  datacenterId: number;
  k?: number;
  minKv?: number;
  includeProposed?: boolean;
  fallbackDcMiles?: number;
  overrideDcSubNodeId?: number | null;
}

export async function routePlantToDatacenter(
  opts: RoutePlantToDcOptions,
): Promise<GridRoutingResult> {
  const includeProposed = Boolean(opts.includeProposed);
  const minKv = Math.max(0, Math.trunc(opts.minKv ?? 0));
  const fallbackDcMiles = opts.fallbackDcMiles ?? 10;

  // 1. Resolve Power Plant -> best POI substation (mirrors 03_routing_functions.sql:427-444)
  const plantRows = await execRoutingSql(`
    SELECT
      pm.plant_id,
      pm.plant_name,
      pm.sub_node_id,
      pm.substation_name,
      pm.link_method,
      pm.distance_miles,
      pm.lon,
      pm.lat,
      n.asset_status,
      n.max_voltage_kv
    FROM __hr_plants pm
    JOIN __hr_nodes n ON n.sub_node_id = pm.sub_node_id
    WHERE pm.plant_id = ${Math.trunc(opts.plantId)}
    ORDER BY
      (${includeProposed ? "TRUE" : "n.asset_status = 'IN_SERVICE'"}) DESC,
      (pm.link_method = 'ENTITY_RELATION_UNIT_SUB') DESC,
      COALESCE(n.max_voltage_kv, 0) DESC,
      COALESCE(pm.distance_miles, 999) ASC
    LIMIT 1
  `);
  if (plantRows.length === 0) {
    throw new Error(`Power Plant ID ${opts.plantId} has no mapped POI substation.`);
  }
  const plant = plantRows[0]!;

  // 2. Resolve Datacenter -> User override, verified link, or top-3 spatial fallback candidates
  const dcCandidates = await resolveDcSubstationCandidates(
    opts.datacenterId,
    minKv,
    includeProposed,
    fallbackDcMiles,
    opts.overrideDcSubNodeId,
  );

  // 3. Route between the plant POI and the first connected DC substation candidate
  let lastErr: unknown = null;
  for (const dcResolved of dcCandidates) {
    try {
      return await routeBetweenSubstations({
        startSubNodeId: toNum(plant.sub_node_id),
        endSubNodeId: dcResolved.subNodeId,
        k: opts.k ?? 1,
        minKv,
        includeProposed,
        originMeta: {
          label: toStr(plant.plant_name, `Plant ${opts.plantId}`),
          lon: toNum(plant.lon),
          lat: toNum(plant.lat),
          kind: "PLANT",
          linkMethod: toStr(plant.link_method),
          tieMiles: toNum(plant.distance_miles),
        },
        destMeta: {
          label: dcResolved.datacenterName,
          lon: dcResolved.dcLon,
          lat: dcResolved.dcLat,
          kind: "DATACENTER",
          linkMethod: dcResolved.linkMethod,
          tieMiles: dcResolved.tieMiles,
        },
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("No connected transmission path found to any nearby substation.");
}

export interface FindPlantsForDcOptions {
  datacenterId: number;
  maxMiles?: number;
  minPlantMw?: number;
  minKv?: number;
  includeProposed?: boolean;
  fallbackDcMiles?: number;
  overrideDcSubNodeId?: number | null;
  limit?: number;
}

export async function findReachablePlantsForDatacenter(
  opts: FindPlantsForDcOptions,
): Promise<ReachablePlantsResult> {
  const maxMiles = Math.max(5, Math.min(350, opts.maxMiles ?? 75));
  const minPlantMw = Math.max(0, opts.minPlantMw ?? 50);
  const minKv = Math.max(0, Math.trunc(opts.minKv ?? 115));
  const includeProposed = Boolean(opts.includeProposed);
  const fallbackDcMiles = opts.fallbackDcMiles ?? 10;
  const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));

  const dcCandidates = await resolveDcSubstationCandidates(
    opts.datacenterId,
    minKv,
    includeProposed,
    fallbackDcMiles,
    opts.overrideDcSubNodeId,
  );

  const padDeg = Math.max(1.5, maxMiles / 45.0);
  const statusClause = includeProposed ? "" : "AND asset_status = 'IN_SERVICE'";

  let firstResult: ReachablePlantsResult | null = null;

  for (const dcResolved of dcCandidates) {
    const minLon = dcResolved.subLon - padDeg;
    const maxLon = dcResolved.subLon + padDeg;
    const minLat = dcResolved.subLat - padDeg;
    const maxLat = dcResolved.subLat + padDeg;

    const innerEdgesSql = [
      "SELECT CAST(edge_id AS BIGINT) AS id, CAST(source AS BIGINT) AS source, CAST(target AS BIGINT) AS target, CAST(cost AS DOUBLE) AS cost, CAST(reverse_cost AS DOUBLE) AS reverse_cost",
      "FROM __hr_edges",
      `WHERE cx BETWEEN ${minLon.toFixed(4)} AND ${maxLon.toFixed(4)}`,
      `AND cy BETWEEN ${minLat.toFixed(4)} AND ${maxLat.toFixed(4)}`,
      statusClause,
      `AND ((edge_kind = 'TERMINAL' AND u_sub_node_id = ${dcResolved.subNodeId} AND to_voltage_kv >= ${minKv})`,
      `OR (edge_kind = 'TRANSFORMER' AND LEAST(voltage_kv, to_voltage_kv) >= ${minKv})`,
      `OR (edge_kind = 'LINE' AND voltage_kv >= ${minKv}))`,
    ]
      .filter(Boolean)
      .join(" ");

    const cosLat = Math.max(0.2, Math.cos((dcResolved.dcLat * Math.PI) / 180));
    const rows = await execRoutingSql(`
      WITH dd AS (
        SELECT node, agg_cost
        FROM duckrouting_driving_distance(
          ${sqlLiteral(innerEdgesSql)},
          ${dcResolved.subNodeId}::BIGINT,
          ${(maxMiles * 1.65).toFixed(2)}::DOUBLE,
          directed := FALSE
        )
      ),
      reachable_subs AS (
        SELECT bv.sub_node_id, MIN(dd.agg_cost) AS best_cost
        FROM dd
        JOIN __hr_buses bv ON bv.vertex_id = dd.node
        GROUP BY bv.sub_node_id
        UNION
        SELECT ${dcResolved.subNodeId}::BIGINT AS sub_node_id, 0.0 AS best_cost
      ),
      candidate_plants AS (
        SELECT
          pm.plant_id,
          ANY_VALUE(pm.plant_name) AS plant_name,
          ANY_VALUE(pm.state) AS plant_state,
          MAX(pm.operating_mw) AS operating_mw,
          MAX(pm.planned_mw) AS planned_mw,
          ANY_VALUE(pm.plant_status) AS plant_status,
          ARG_MIN(pm.sub_node_id, rs.best_cost) AS plant_sub_id,
          ARG_MIN(pm.substation_name, rs.best_cost) AS plant_sub_name,
          MIN(rs.best_cost) AS best_cost,
          ANY_VALUE(pm.lon) AS lon,
          ANY_VALUE(pm.lat) AS lat,
          ROUND(SQRT(POW((ANY_VALUE(pm.lon) - ${dcResolved.dcLon}) * ${69.172 * cosLat}, 2) + POW((ANY_VALUE(pm.lat) - ${dcResolved.dcLat}) * 68.703, 2)), 2) AS crow_flies_miles
        FROM reachable_subs rs
        JOIN __hr_plants pm ON pm.sub_node_id = rs.sub_node_id
        WHERE (${includeProposed ? "TRUE" : "pm.plant_status = 'IN_SERVICE'"})
          AND (COALESCE(pm.operating_mw, 0) + ${includeProposed ? "COALESCE(pm.planned_mw, 0)" : "0"}) >= ${minPlantMw}
        GROUP BY pm.plant_id
      )
      SELECT *
      FROM candidate_plants
      ORDER BY best_cost ASC, operating_mw DESC
      LIMIT ${limit}
    `);

    const plants: ReachablePlantItem[] = rows.map((r, idx) => ({
      rank: idx + 1,
      plantId: toInt(r.plant_id),
      plantName: toStr(r.plant_name, `Plant ${r.plant_id}`),
      plantState: toStr(r.plant_state),
      operatingMw: toNum(r.operating_mw),
      plannedMw: toNum(r.planned_mw),
      plantStatus: toStr(r.plant_status),
      plantSubNodeId: toNum(r.plant_sub_id),
      plantSubName: toStr(r.plant_sub_name),
      gridWeightedCost: Number(toNum(r.best_cost).toFixed(2)),
      crowFliesMiles: Number(toNum(r.crow_flies_miles).toFixed(2)),
      lon: toNum(r.lon),
      lat: toNum(r.lat),
    }));

    const features: Feature[] = plants.map((p) => ({
      type: "Feature",
      properties: {
        rank: p.rank,
        plant_id: p.plantId,
        plant_name: p.plantName,
        state: p.plantState,
        operating_mw: p.operatingMw,
        planned_mw: p.plannedMw,
        status: p.plantStatus,
        poi_substation: p.plantSubName,
        grid_score: p.gridWeightedCost,
        crow_flies_miles: p.crowFliesMiles,
        label: `#${p.rank} ${p.plantName} (${Math.round(p.operatingMw || p.plannedMw)} MW)`,
      },
      geometry: {
        type: "Point",
        coordinates: [p.lon, p.lat],
      },
    }));

    const candidateResult: ReachablePlantsResult = {
      datacenterId: opts.datacenterId,
      datacenterName: dcResolved.datacenterName,
      dcSubNodeId: dcResolved.subNodeId,
      dcSubName: dcResolved.subName,
      dcLinkMethod: dcResolved.linkMethod,
      dcTieMiles: dcResolved.tieMiles,
      dcLon: dcResolved.dcLon,
      dcLat: dcResolved.dcLat,
      plants,
      plantFeatures: { type: "FeatureCollection", features },
    };

    if (plants.length > 0) {
      return candidateResult;
    }
    if (!firstResult) {
      firstResult = candidateResult;
    }
  }

  return firstResult!;
}
