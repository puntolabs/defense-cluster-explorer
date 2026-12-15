const state = {
  manifest: null,
  msa: null,
  clusterView: "all",
  selectedClusterId: null,
  map: null,
  layers: [],
  currentTab: "clusters",
  jobsLayer: "off",
  openSections: new Set(),
  legendFilter: new Set(),   // map legend keys picked by the user; empty = show everything
};

// Palette shared with The National Security Economy dashboard (see styles.css).
const COLORS = {
  selected: "#8E6410",
  noise: "#A9A69B",
  clustered: "#4E7FAE",
  boundary: "#15181C",
  big5: "#1E63A8",
  university: "#2E8466",
  dod: "#8E6410",
  military: "#5F656C",
  talent: "#2E8466",
  ink: "#15181C",
};

// Line 3 anchor types (DoD + DOE + NASA run). Older data (v1) keeps its own labels.
const ANCHOR_COLORS = {
  "Major contractor": COLORS.big5,
  "Research university": COLORS.university,
  "Federal research center": COLORS.dod,
  "Government installation": COLORS.military,
  "Big 5 Firm": COLORS.big5,
  "University / College": COLORS.university,
  "DoD Lab": COLORS.dod,
};

// Jobs layer: each cluster is filled with one color from its own total, over its whole area. Two ramps that
// cannot be confused: sequential oranges for jobs, red-to-dark-green for change (red falling, green growing,
// same as the job-growth figures in the profile).
const JOBS_RAMP = ["#FFF1D6", "#FDD49A", "#F9AE5B", "#E8822E", "#BF5517", "#87320C"];
const GROWTH_RAMP = ["#B2182B", "#EF8A62", "#ECE6DD", "#A6D49B", "#4A9E5C", "#1B6B35"];
const CLUSTER_GROWTH_BREAKS = [-0.1, -0.02, 0.02, 0.1, 0.2];

function isLine3() {
  return state.manifest?.data_version === "line3";
}

function allocLabel(short = false) {
  if (!isLine3()) return "Allocations";
  return short ? "DoD, DOE & NASA $" : "DoD, DOE and NASA allocations";
}

// Open basemap: OpenFreeMap vector tiles (OpenStreetMap data, no API key, no
// commercial license) rendered by MapLibre GL inside Leaflet.
const BASEMAP_STYLE = "https://tiles.openfreemap.org/styles/positron";
const BASEMAP_ATTRIBUTION = '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';

const fmt = {
  n: value => Number(value || 0).toLocaleString("en-US"),
  usd: value => {
    const v = Number(value || 0);
    if (Math.abs(v) >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
    if (Math.abs(v) >= 1e6) return `$${(v / 1e6).toFixed(0)}M`;
    if (Math.abs(v) >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
    return `$${v.toFixed(0)}`;
  },
  pct: value => value == null || Number.isNaN(Number(value)) ? "—" : `${Math.round(Number(value) * 100)}%`,
  spct: value => {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const v = Number(value) * 100;
    return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(Math.abs(v) < 10 ? 1 : 0)}%`;
  },
  pts: value => {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const v = Math.round(Number(value) * 1000) / 10;
    return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)} pts`;
  },
  jobs: value => {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const v = Number(value);
    if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (Math.abs(v) >= 1e4) return `${(v / 1e3).toFixed(0)}K`;
    if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return v.toFixed(0);
  },
};

// Jobs year: 2024 for most states; Alaska and Michigan stop earlier (stored in jobs_latest_year).
function jobsYear(row) {
  const year = Number(row?.jobs_latest_year ?? row?.metro_jobs_latest_year);
  return Number.isFinite(year) && year > 0 ? year : 2024;
}

function jobsLabel(row) {
  const year = jobsYear(row);
  return year === 2024 ? "2024" : `${year}*`;
}

function hasJobs(cluster) {
  return cluster && cluster.jobs_latest != null;
}

function deptSplitText(row) {
  if (row?.usd_dod == null) return "—";
  const total = Number(row.usd_dod || 0) + Number(row.usd_doe || 0) + Number(row.usd_nasa || 0);
  if (total <= 0) return "No awards";
  return `DoD ${fmt.pct(row.usd_dod / total)} · DoE ${fmt.pct(row.usd_doe / total)} · NASA ${fmt.pct(row.usd_nasa / total)}`;
}

// Department shown next to each anchor: DoD, DoE or NASA. With award dollars, the departments holding 10%+ of
// them (same floor as the multi-agency tag); without dollars (many labs, NASA centers and installations), the
// departments named in the asset database. Installations and DoD labs with no department on record are DoD.
const DEPT_SHORT = {
  "Department of Defense": "DoD",
  "Department of Energy": "DoE",
  "National Aeronautics and Space Administration": "NASA",
};
const DEPT_ORDER = ["DoD", "DoE", "NASA"];

function departmentsFromLabel(label) {
  return String(label || "").split(";").map(item => DEPT_SHORT[item.trim()]).filter(Boolean);
}

function anchorDepartmentText(entry) {
  const total = entry.dod + entry.doe + entry.nasa;
  let depts = [];
  if (total > 0) {
    depts = [["DoD", entry.dod], ["DoE", entry.doe], ["NASA", entry.nasa]].filter(([, v]) => v / total >= 0.1).map(([d]) => d);
  }
  if (!depts.length) depts = [...entry.labelDepts];
  if (!depts.length && entry.defenseSite) depts = ["DoD"];
  return DEPT_ORDER.filter(d => depts.includes(d)).join(", ");
}

function slugify(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "msa";
}

async function loadJson(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not load ${path}`);
  return response.json();
}

function normalizeProfileText(value) {
  return String(value || "—")
    .replace(/\((\d+)% of coded \$,\s*(\d+)% of all \$,\s*([^)]+?)\)/g, "($2% of cluster $, $3)")
    .replace(/\((\d+)% of all \$,\s*([^)]+?)\)/g, "($1% of cluster $, $2)");
}

function compactProfileText(value, limit = 5) {
  const text = normalizeProfileText(value);
  if (!text || text === "—") return "No coded profile";
  return text
    .split(";")
    .map(item => item.trim().replace(/\((\d+(?:\.\d+)?)% of cluster \$,\s*[^)]*\)/g, "($1%)"))
    .filter(Boolean)
    .slice(0, limit)
    .join("; ");
}

// Assets added from manual or official-source lists (labs, bases, ports, airports, power plants) have no contract
// data in USAspending, so they carry no dollar value. They show "—", not "$0" (flag set by build_static_data.py).
const NO_AWARD_NOTE = "Added from manual or official-source lists; no contract data is registered to value it in dollars.";
const NO_AWARD_TEXT = "—";

function noAwardData(asset) {
  return asset.no_award_data === true;
}

function noAwardFootnote() {
  return `<p class="fnote">${NO_AWARD_TEXT} ${escapeHtml(NO_AWARD_NOTE)}</p>`;
}

function getClusters() {
  return state.msa?.clusters?.[state.clusterView] || [];
}

function clusterColumn() {
  return state.clusterView === "anchor" ? "dbscan_anchor_filtered_cluster_id" : "dbscan_all_cluster_id";
}

function visibleAssets() {
  const col = clusterColumn();
  const showNoise = document.getElementById("showNoise").checked;
  return (state.msa?.assets || []).filter(asset => showNoise || Number(asset[col]) >= 0);
}

function currentMapBounds(paddingRatio = 0.08) {
  if (state.msa?.map_bounds?.length !== 4) return null;
  const [lonMin, latMin, lonMax, latMax] = state.msa.map_bounds.map(Number);
  if (![lonMin, latMin, lonMax, latMax].every(Number.isFinite)) return null;
  const lonPad = Math.max((lonMax - lonMin) * paddingRatio, 0.02);
  const latPad = Math.max((latMax - latMin) * paddingRatio, 0.02);
  return {
    lonMin: lonMin - lonPad,
    latMin: latMin - latPad,
    lonMax: lonMax + lonPad,
    latMax: latMax + latPad,
  };
}

function assetInsideMapBounds(asset, bounds) {
  if (!bounds) return true;
  const lat = Number(asset.lat);
  const lon = Number(asset.lon);
  return Number.isFinite(lat) && Number.isFinite(lon)
    && lon >= bounds.lonMin && lon <= bounds.lonMax
    && lat >= bounds.latMin && lat <= bounds.latMax;
}

function mapVisibleAssets() {
  const bounds = currentMapBounds();
  return visibleAssets().filter(asset => assetInsideMapBounds(asset, bounds));
}

function realAnchor(asset) {
  return asset.anchor_type && asset.anchor_type !== "Non-anchor";
}

function displayAssetCategory(asset) {
  if (realAnchor(asset)) return asset.anchor_type;
  if (asset.talent_layer) return "University / college (talent)";
  const raw = asset.asset_subtype || asset.org_type_final || asset.asset_type || "Asset";
  const labels = {
    "The Big 5 Contractors": "Big 5 Firm",
    "DoD Labs": "DoD Lab",
    "Universities": "University / College",
    "Colleges": "University / College",
    "Military Bases": "Military Base",
    "Military and Defense Installations": "Military installation",
  };
  return labels[raw] || raw;
}

function isMilitaryBase(asset) {
  return asset.asset_subtype === "Military Bases" || asset.org_type_final === "Military Bases";
}

// Drawn large on the map: anchors, and (v1 only) every military base.
function drawnAsAnchor(asset) {
  return realAnchor(asset) || (!isLine3() && isMilitaryBase(asset));
}

function assetColor(asset) {
  if (isMilitaryBase(asset)) return COLORS.military;
  if (realAnchor(asset) && ANCHOR_COLORS[asset.anchor_type]) return ANCHOR_COLORS[asset.anchor_type];
  if (asset.talent_layer) return COLORS.talent;
  return Number(asset[clusterColumn()]) >= 0 ? COLORS.clustered : COLORS.noise;
}

function haversineMiles(lat1, lon1, lat2, lon2) {
  const r = 3958.7613;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

// Cluster circle: centered on the members' mean point, radius 1.15 x the 95th-percentile member distance, at least
// 1 mile. Notebook 05b counts jobs inside this same circle, so keep the two rules in step.
function clusterRadiusMiles(cluster) {
  const col = clusterColumn();
  const id = Number(cluster.node_id ?? cluster.cluster_id);
  const assets = (state.msa.assets || []).filter(asset => Number(asset[col]) === id);
  if (!assets.length) return 1;
  const distances = assets
    .map(asset => haversineMiles(Number(cluster.lat_centroid), Number(cluster.lon_centroid), Number(asset.lat), Number(asset.lon)))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (!distances.length) return 1;
  const idx = Math.min(distances.length - 1, Math.floor(distances.length * 0.95));
  return Math.max(distances[idx] * 1.15, 1);
}

function allocationStructure(cluster) {
  const share = Number(cluster.top_org_allocation_share || 0);
  if (share >= 0.8) return "Highly concentrated";
  if (share >= 0.6) return "Concentrated";
  if (share >= 0.35) return "Moderately concentrated";
  return "Diversified";
}

function profileFor(cluster, kind) {
  const profiles = state.msa.award_profiles?.[kind] || [];
  const viewName = state.clusterView === "anchor" ? "Anchor-filtered clusters" : "All DBSCAN clusters";
  return profiles.find(row =>
    row.cluster_view === viewName && Number(row.dbscan_node_id) === Number(cluster.node_id ?? cluster.cluster_id)
  );
}

function topProfileText(cluster, kind) {
  const profile = profileFor(cluster, kind);
  if (!profile) return "—";
  const fields = { technology: "top_award_technologies", activity: "top_award_activities", sector: "top_award_sectors" };
  return normalizeProfileText(profile[fields[kind]]);
}

function splitList(value) {
  return String(value || "")
    .split(";")
    .map(item => item.trim())
    .filter(Boolean);
}

function uniqueListText(value) {
  const seen = new Set();
  const items = splitList(value).filter(item => {
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return items.length ? items.join("; ") : "—";
}

function firstProfileLabel(text) {
  if (!text || text === "—") return "No coded profile";
  return text.split(";")[0].replace(/\s*\(.*/, "");
}

function firstProfileLabelWithShare(text) {
  if (!text || text === "—") return "No coded profile";
  const first = text.split(";")[0];
  const label = first.replace(/\s*\(.*/, "");
  const share = first.match(/\((\d+(?:\.\d+)?)% of cluster \$,/);
  return share ? `${label} (${share[1]}%)` : label;
}

function clusterAssets(cluster) {
  const id = Number(cluster.node_id ?? cluster.cluster_id);
  return (state.msa?.assets || []).filter(asset => Number(asset[clusterColumn()]) === id);
}

// Sectors come from the award-level sector profile (DoD + NASA awards; DOE awards are left out because the sector
// taxonomy was built for defense, same rule as the national dashboard), built by preprocess_award_profiles.py.
// Older data without that profile falls back to the asset-level sums below.
function hasAwardSectorProfile() {
  return (state.msa?.award_profiles?.sector || []).length > 0;
}

// Fallback sector weights (asset level): DoD + NASA dollars in Line 3, all dollars in v1.
function sectorWeight(asset) {
  if (asset.usd_dod != null) return Number(asset.usd_dod || 0) + Number(asset.usd_nasa || 0);
  return Number(asset.estimated_annual_allocations_usd || 0);
}

function leadingSector(cluster, includeShare = false) {
  if (hasAwardSectorProfile()) {
    const text = topProfileText(cluster, "sector");
    if (!text || text === "—") return "No coded sector";
    return includeShare ? firstProfileLabelWithShare(text) : firstProfileLabel(text);
  }
  if (cluster.lead_sector !== undefined) {
    if (!cluster.lead_sector) return "No coded sector";
    return includeShare && cluster.lead_sector_share != null ? `${cluster.lead_sector} (${fmt.pct(cluster.lead_sector_share)})` : cluster.lead_sector;
  }
  const totals = new Map();
  clusterAssets(cluster).forEach(asset => {
    const allocation = sectorWeight(asset);
    uniqueListText(asset.defense_sector).split("; ").filter(item => item !== "—").forEach(sector => {
      totals.set(sector, (totals.get(sector) || 0) + allocation);
    });
  });
  if (!totals.size) return "No coded sector";
  const [sector, value] = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!includeShare) return sector;
  const denominator = [...totals.values()].reduce((sum, item) => sum + item, 0);
  return denominator > 0 ? `${sector} (${fmt.pct(value / denominator)})` : sector;
}

function sectorProfileText(cluster, limit = 5) {
  if (hasAwardSectorProfile()) {
    const text = profileFor(cluster, "sector")?.top_award_sectors;
    return text ? compactProfileText(text, limit) : "No coded sector";
  }
  if (cluster.sector_profile !== undefined) return cluster.sector_profile ? splitList(cluster.sector_profile).slice(0, limit).join("; ") : "No coded sector";
  const totals = new Map();
  clusterAssets(cluster).forEach(asset => {
    const allocation = sectorWeight(asset);
    uniqueListText(asset.defense_sector).split("; ").filter(item => item !== "—").forEach(sector => {
      totals.set(sector, (totals.get(sector) || 0) + allocation);
    });
  });
  if (!totals.size) return "No coded sector";
  const denominator = [...totals.values()].reduce((sum, item) => sum + item, 0);
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([sector, value]) => denominator > 0 ? `${sector} (${fmt.pct(value / denominator)})` : sector)
    .join("; ");
}

function anchorMix(cluster) {
  const counts = {};
  clusterAssets(cluster).forEach(asset => {
    if (realAnchor(asset)) counts[asset.anchor_type] = (counts[asset.anchor_type] || 0) + 1;
  });
  return counts;
}

function clusterTypology(cluster) {
  if (isLine3()) return clusterTypologyLine3(cluster);
  const counts = anchorMix(cluster);
  const big5 = counts["Big 5 Firm"] || 0;
  const university = counts["University / College"] || 0;
  const lab = counts["DoD Lab"] || 0;
  const total = big5 + university + lab;
  const topShare = Number(cluster.top_org_allocation_share || 0);

  if (total === 0) return "Asset concentration";
  if (lab > 0 && university > 0 && big5 > 0) return "Multi-anchor defense node";
  if (lab > 0 && university > 0) return "Lab-university node";
  if (lab > 0) return "Lab-linked node";
  if (big5 > 0 && university > 0) return "Company-university node";
  if (big5 > 0) return "Company-led node";
  if (university > 1) return "University-led node";
  if (university > 0 && topShare >= 0.6) return "University-anchored supplier node";
  return "University-anchored node";
}

// Line 3: label from the anchor types present.
function clusterTypologyLine3(cluster) {
  const counts = anchorMix(cluster);
  const lab = counts["Federal research center"] || 0;
  const base = counts["Government installation"] || 0;
  const uni = counts["Research university"] || 0;
  const firm = counts["Major contractor"] || 0;
  const kinds = [lab, base, uni, firm].filter(n => n > 0).length;
  if (kinds === 0) return "Asset concentration";
  if (kinds >= 3) return "Multi-anchor node";
  if (lab && uni) return "Lab-university node";
  if (lab && firm) return "Lab-industry node";
  if (lab && base) return "Government research node";
  if (lab) return "Research center node";
  if (base && firm) return "Base-industry node";
  if (base && uni) return "Base-university node";
  if (base) return "Installation node";
  if (firm && uni) return "Company-university node";
  if (firm) return "Company-led node";
  return "University-led node";
}

function techFirmSummary(cluster, limit = 5) {
  const totals = new Map();
  clusterAssets(cluster)
    .filter(asset => asset.innovation_firm_group)
    .forEach(asset => {
      const key = `${asset.organization_name || "Unknown"}|||${asset.innovation_firm_group || "Technology-oriented firm"}`;
      const current = totals.get(key) || {
        organization: asset.organization_name || "Unknown",
        group: asset.innovation_firm_group || "Technology-oriented firm",
        allocations: 0,
      };
      current.allocations += Number(asset.estimated_annual_allocations_usd || 0);
      totals.set(key, current);
    });
  return [...totals.values()]
    .sort((a, b) => b.allocations - a.allocations)
    .slice(0, limit);
}

// Top anchors (Line 3): quotas by asset type so one type cannot crowd out the others. Plant replacement values
// are far larger than award dollars, so a single ranking would fill the list with installations.
//   2 major contractors, by allocations
//   2 government installations, by plant replacement value (allocations when there is none)
//   1 research asset (federal research center or research university), by allocations
// Slots a type cannot fill go to the next-best anchors of the other types, in that same type order.
// The list is shown grouped by type, then by value.
const ANCHOR_QUOTAS = [
  { key: "contractor", types: ["Major contractor"], quota: 2 },
  { key: "installation", types: ["Government installation"], quota: 2 },
  { key: "research", types: ["Federal research center", "Research university"], quota: 1 },
];

function anchorEntries(cluster) {
  const totals = new Map();
  clusterAssets(cluster)
    .filter(asset => realAnchor(asset))
    .forEach(asset => {
      const key = asset.organization_name || "Unknown";
      const current = totals.get(key) || {
        organization: asset.organization_name || "Unknown",
        type: displayAssetCategory(asset),
        anchorType: asset.anchor_type,
        allocations: 0,
        noData: true,
        prv: 0,
        dod: 0,
        doe: 0,
        nasa: 0,
        labelDepts: new Set(),
        defenseSite: false,
      };
      current.allocations += Number(asset.estimated_annual_allocations_usd || 0);
      if (!noAwardData(asset)) current.noData = false;
      current.prv += Number(asset.plant_replacement_value_usd || 0);
      current.dod += Number(asset.usd_dod || 0);
      current.doe += Number(asset.usd_doe || 0);
      current.nasa += Number(asset.usd_nasa || 0);
      departmentsFromLabel(asset.departments_label).forEach(d => current.labelDepts.add(d));
      if (/military|installation|dod lab|depot|ammunition|acquisition/i.test(`${asset.asset_subtype || ""} ${asset.org_type_final || ""}`)) current.defenseSite = true;
      totals.set(key, current);
    });
  return [...totals.values()].map(entry => ({ ...entry, department: anchorDepartmentText(entry) }));
}

function anchorRankValue(entry) {
  return entry.anchorType === "Government installation" && entry.prv > 0 ? entry.prv : entry.allocations;
}

function byAnchorValue(a, b) {
  return (anchorRankValue(b) - anchorRankValue(a)) || (b.allocations - a.allocations) || a.organization.localeCompare(b.organization);
}

function topAnchors(cluster, limit = 5) {
  const entries = anchorEntries(cluster);
  if (!isLine3()) return entries.sort((a, b) => b.allocations - a.allocations).slice(0, limit);
  const pools = ANCHOR_QUOTAS.map(group => entries.filter(e => group.types.includes(e.anchorType)).sort(byAnchorValue));
  const picked = ANCHOR_QUOTAS.map((group, i) => pools[i].splice(0, group.quota));
  let free = limit - picked.reduce((sum, list) => sum + list.length, 0);
  while (free > 0 && pools.some(pool => pool.length)) {
    pools.forEach((pool, i) => {
      if (free > 0 && pool.length) {
        picked[i].push(pool.shift());
        free -= 1;
      }
    });
  }
  return picked.flatMap(list => list.sort(byAnchorValue));
}

function anchorValueText(entry) {
  if (entry.anchorType === "Government installation" && entry.prv > 0) return `${fmt.usd(entry.prv)} PRV`;
  if (entry.noData) return NO_AWARD_TEXT;
  return fmt.usd(entry.allocations);
}

function topAssets(cluster, limit = 5) {
  const totals = new Map();
  clusterAssets(cluster).forEach(asset => {
    const key = asset.organization_name || "Unknown";
    const allocation = Number(asset.estimated_annual_allocations_usd || 0);
    const current = totals.get(key) || {
      organization: asset.organization_name || "Unknown",
      type: displayAssetCategory(asset),
      allocations: 0,
      noData: true,
      largestRowAllocation: -Infinity,
      hasAnchor: false,
    };
    current.allocations += allocation;
    if (!noAwardData(asset)) current.noData = false;
    if (realAnchor(asset) && !current.hasAnchor) {
      current.type = displayAssetCategory(asset);
      current.hasAnchor = true;
    } else if (!current.hasAnchor && allocation > current.largestRowAllocation) {
      current.type = displayAssetCategory(asset);
    }
    current.largestRowAllocation = Math.max(current.largestRowAllocation, allocation);
    totals.set(key, current);
  });
  return [...totals.values()]
    .sort((a, b) => b.allocations - a.allocations)
    .slice(0, limit);
}

function distinctiveIndicators(cluster, clusters) {
  const indicators = [];
  if (cluster.fastest_growing_cluster === true) indicators.push("Fastest-growing cluster");
  if (cluster.multi_agency_cluster === true) indicators.push("Multi-agency cluster");
  const maxAlloc = Math.max(...clusters.map(c => Number(c.allocations_usd || 0)));
  const maxAssets = Math.max(...clusters.map(c => Number(c.asset_count || 0)));
  const maxAnchors = Math.max(...clusters.map(c => Number(c.anchor_record_count || 0)));
  const share = Number(cluster.top_org_allocation_share || 0);
  if (Number(cluster.allocations_usd || 0) === maxAlloc && maxAlloc > 0) indicators.push("Largest by allocations");
  if (Number(cluster.asset_count || 0) === maxAssets && maxAssets > 0) indicators.push("Largest by asset count");
  if (Number(cluster.anchor_record_count || 0) === maxAnchors && maxAnchors > 0) indicators.push("Strongest anchor presence");
  if (share >= 0.8) indicators.push("Highly dependent on one organization");
  if (Number(cluster.allocation_hhi || 1) < 0.15) indicators.push("Diversified organizational base");
  const activity = profileFor(cluster, "activity");
  if (activity && Number(activity.activity_coded_allocation_share || 0) >= 0.7) indicators.push(`Specialized in ${firstProfileLabel(activity.top_award_activities)}`);
  return indicators.slice(0, 4);
}

function renderManifestStats() {
  const metros = state.manifest.metros || [];
  document.getElementById("statMetros").textContent = fmt.n(metros.length);
  document.getElementById("statAssets").textContent = fmt.n(metros.reduce((sum, row) => sum + Number(row.asset_count || 0), 0));
  document.getElementById("statAnchorClusters").textContent = fmt.n(metros.reduce((sum, row) => sum + Number(row.all_cluster_count || 0), 0));
}

// The metro search, cluster view and cluster picker appear in Section 01 and Section 02. They all read and
// write the same state, so a choice made in one section holds in the other.
function initMetroPicker() {
  const defaultMetro = state.manifest.metros.find(row => row.metro_area_std === "Philadelphia-Camden-Wilmington, PA-NJ-DE-MD") || state.manifest.metros[0];
  document.querySelectorAll(".metro-picker").forEach(picker => {
    const input = picker.querySelector(".metro-input");
    const dropdown = picker.querySelector(".metro-dropdown");
    input.value = defaultMetro.metro_area_std;

    function renderMetroDropdown(query = "") {
      const q = query.trim().toLowerCase();
      const rows = state.manifest.metros
        .filter(row => !q || row.metro_area_std.toLowerCase().includes(q))
        .slice(0, 40);
      dropdown.innerHTML = rows.length
        ? rows.map(row => `<button type="button" class="metro-option" data-slug="${escapeHtml(row.slug)}">${escapeHtml(row.metro_area_std)}<span>${fmt.n(row.asset_count)} assets · ${fmt.n(row.anchor_filtered_cluster_count)} anchor nodes</span></button>`).join("")
        : `<div class="metro-empty">No metro found</div>`;
      dropdown.classList.add("open");
      dropdown.querySelectorAll(".metro-option").forEach(button => {
        button.addEventListener("mousedown", event => event.preventDefault());
        button.addEventListener("click", async () => {
          const row = state.manifest.metros.find(item => item.slug === button.dataset.slug);
          if (!row) return;
          dropdown.classList.remove("open");
          input.blur();
          await selectMetro(row);
        });
      });
    }

    input.addEventListener("focus", () => {
      input.select();
      renderMetroDropdown("");
    });
    input.addEventListener("click", () => renderMetroDropdown(input.value));
    input.addEventListener("input", () => renderMetroDropdown(input.value));
    input.addEventListener("change", () => selectMetroByName(input.value));
    input.addEventListener("keydown", event => {
      if (event.key === "Escape") dropdown.classList.remove("open");
    });
    input.addEventListener("blur", () => {
      // Put the loaded metro's name back if the search was left half typed.
      setTimeout(() => {
        if (state.msa && document.activeElement !== input) input.value = state.msa.metro_area_std;
      }, 150);
    });
  });
  document.addEventListener("click", event => {
    document.querySelectorAll(".metro-picker").forEach(picker => {
      if (!picker.contains(event.target)) picker.querySelector(".metro-dropdown").classList.remove("open");
    });
  });
  selectMetro(defaultMetro);
}

function syncMetroInputs() {
  document.querySelectorAll(".metro-input").forEach(input => {
    if (document.activeElement !== input) input.value = state.msa?.metro_area_std || "";
  });
}

function renderClusterSelects() {
  const clusters = getClusters().slice().sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0));
  const options = `<option value="">All clusters · metro summary</option>${clusters.map(c => {
    const id = Number(c.node_id ?? c.cluster_id);
    return `<option value="${id}">Cluster ${escapeHtml(c.display_cluster_id ?? id)} · ${fmt.usd(c.allocations_usd)}</option>`;
  }).join("")}`;
  document.querySelectorAll(".cluster-select").forEach(select => {
    select.innerHTML = options;
    select.value = state.selectedClusterId == null ? "" : String(state.selectedClusterId);
    select.disabled = !clusters.length;
  });
}

function syncClusterViewButtons() {
  document.querySelectorAll(".seg").forEach(b => b.classList.toggle("on", b.dataset.view === state.clusterView));
}

async function selectMetroByName(name) {
  const row = state.manifest.metros.find(item => item.metro_area_std === name);
  if (row) await selectMetro(row);
}

// Some source records carry the wrong metro label (e.g. a Coppell, TX firm
// tagged as San Diego). Those points wreck the map extent and inflate totals,
// so they are set aside when a metro loads. An asset is out of metro when it
// is not clustered and either lies more than OUT_OF_METRO_MILES from the
// metro's median point, or sits in a state the metro name does not list and
// more than WRONG_STATE_MILES away (state codes alone have typos, and
// cross-border neighbors like Whiteford, MD for York, PA are legitimate).
const OUT_OF_METRO_MILES = 200;
const WRONG_STATE_MILES = 75;

function metroStates(name) {
  const tail = String(name || "").split(",").pop() || "";
  return new Set(tail.trim().split("-").map(item => item.trim()).filter(item => /^[A-Z]{2}$/.test(item)));
}

function assetState(asset) {
  if (asset.state_code) return String(asset.state_code).trim().toUpperCase();
  const match = String(asset.city || "").match(/,\s*([A-Z]{2})\s*$/);
  return match ? match[1] : "";
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function splitOutOfMetroAssets(msa) {
  const assets = msa.assets || [];
  const states = metroStates(msa.metro_area_std);
  if (!states.size || !assets.length) return { kept: assets, removed: [] };
  const located = assets.filter(a => Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lon)));
  if (!located.length) return { kept: assets, removed: [] };
  const lat0 = median(located.map(a => Number(a.lat)));
  const lon0 = median(located.map(a => Number(a.lon)));
  const kept = [];
  const removed = [];
  assets.forEach(asset => {
    const clustered = Number(asset.dbscan_all_cluster_id) >= 0 || Number(asset.dbscan_anchor_filtered_cluster_id) >= 0;
    const st = assetState(asset);
    const lat = Number(asset.lat), lon = Number(asset.lon);
    const miles = Number.isFinite(lat) && Number.isFinite(lon) ? haversineMiles(lat0, lon0, lat, lon) : 0;
    const far = miles > OUT_OF_METRO_MILES;
    const wrongState = st && !states.has(st) && miles > WRONG_STATE_MILES;
    (!clustered && (far || wrongState) ? removed : kept).push(asset);
  });
  return { kept, removed };
}

async function selectMetro(row) {
  state.selectedClusterId = null;
  const msa = await loadJson(`./data/msa/${row.slug}.json`);
  const { kept, removed } = splitOutOfMetroAssets(msa);
  msa.assets = kept;
  state.outOfMetro = removed;
  state.msa = msa;
  syncMetroInputs();
  renderAll();
}

function viewLabel() {
  return state.clusterView === "anchor" ? "Anchor-filtered clusters" : "All DBSCAN clusters";
}

function renderMetrics() {
  const assets = mapVisibleAssets();
  const clusters = getClusters();
  const clusteredIds = new Set(assets.filter(a => Number(a[clusterColumn()]) >= 0).map(a => Number(a[clusterColumn()])));
  const visibleClusters = clusters.filter(c => clusteredIds.has(Number(c.node_id ?? c.cluster_id)));
  document.getElementById("mAssets").textContent = fmt.n(assets.length);
  document.getElementById("mClusters").textContent = fmt.n(visibleClusters.length);
  document.getElementById("mAnchors").textContent = fmt.n(assets.filter(a => a.is_anchor_record === true).length);
  document.getElementById("mOrgs").textContent = fmt.n(new Set(assets.map(a => a.organization_name).filter(Boolean)).size);
  document.getElementById("mAlloc").textContent = fmt.usd(assets.reduce((sum, a) => sum + Number(a.estimated_annual_allocations_usd || 0), 0));
  document.getElementById("mAllocLabel").textContent = isLine3() ? "DoD, DoE, and NASA allocations" : "Allocations";
  document.getElementById("mapTitle").textContent = `National Security Asset Clusters · ${state.msa.metro_area_std}`;
  document.getElementById("mapLens").textContent = viewLabel();
  document.getElementById("s2Title").textContent = `Cluster Tables · ${state.msa.metro_area_std}`;
  document.getElementById("regionalOverviewText").textContent = isLine3()
    ? `These numbers describe ${state.msa.metro_area_std} under the current cluster. Assets and allocations reflect the points visible on the map. Allocations are USAspending awards from DoD, DOE, and NASA combined. Anchors count major contractors, research universities, federal research centers, and government installations.`
    : `These numbers describe ${state.msa.metro_area_std} under the current spatial clusters. Assets and allocations reflect the points visible on the map; clusters summarize candidate spatial concentrations, and anchors count Big 5 firms, universities/colleges, and DoD labs shown in this region.`;
}

function renderParameters() {
  const summary = state.msa.summary?.[0] || {};
  document.getElementById("parameterCard").innerHTML = `
    Search radius <b>${Number(summary.eps_miles || 0).toFixed(2)} miles</b> · minimum nearby assets <b>${fmt.n(summary.min_samples)}</b>.
    A cluster appears when enough assets sit within the search radius, regardless of asset type.
  `;
}

function renderScorecards() {
  const clusters = getClusters().slice().sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0));
  const wrap = document.getElementById("scorecards");
  if (!clusters.length) {
    wrap.innerHTML = `<div class="scorecard none">No clusters available for this view. Try “All DBSCAN clusters”.</div>`;
    return;
  }
  wrap.innerHTML = clusters.map(cluster => {
    const id = Number(cluster.node_id ?? cluster.cluster_id);
    const display = cluster.display_cluster_id ?? id;
    const indicators = distinctiveIndicators(cluster, clusters);
    const anchors = topAnchors(cluster, 5);
    const anchorNames = anchors.length ? anchors.map(anchorNameText).join("; ") : "No anchors";
    const active = state.selectedClusterId === id ? " active" : "";
    return `
      <article class="scorecard${active}" data-cluster-id="${id}">
        <div class="score-top"><span class="score-id">Cluster ${display}</span><span class="score-alloc" title="${escapeHtml(isLine3() ? "DoD, DoE and NASA allocations" : "Allocations")}">${fmt.usd(cluster.allocations_usd)}</span></div>
        <div class="score-indicators">${indicators.map(i => `<span class="tag">${escapeHtml(i)}</span>`).join("") || `<span class="tag">${escapeHtml(allocationStructure(cluster))}</span>`}</div>
        <div class="score-figs">
          <div><div class="v">${fmt.n(cluster.asset_count)}</div><div class="l">Assets</div></div>
          <div><div class="v">${fmt.n(cluster.unique_orgs)}</div><div class="l">Orgs</div></div>
          <div><div class="v">${fmt.n(cluster.anchor_record_count)}</div><div class="l">Anchors</div></div>
        </div>
        <div class="score-stats">
          ${drow("Cluster Type", clusterTypology(cluster))}
          ${drow("Structure", `${allocationStructure(cluster)} (${fmt.pct(cluster.top_org_allocation_share)})`)}
          ${drow("Top anchors", anchorNames)}
          ${cluster.usd_dod != null ? drow("Department breakdown", deptSplitText(cluster)) : ""}
          ${drow("Top sector", leadingSector(cluster, true))}
          ${drow("Top activity", firstProfileLabelWithShare(topProfileText(cluster, "activity")))}
          ${drow("Top technology", firstProfileLabelWithShare(topProfileText(cluster, "technology")))}
          ${hasJobs(cluster) ? drow(`Jobs in cluster area, ${jobsLabel(cluster)}`, fmt.n(cluster.jobs_latest)) : ""}
          ${hasJobs(cluster) ? drow(`Job growth 2019–${jobsLabel(cluster)}`, jobGrowthText(cluster), growthClass(cluster.jobs_growth_2019_latest)) : ""}
        </div>
      </article>
    `;
  }).join("");
  wrap.querySelectorAll(".scorecard").forEach(card => {
    card.addEventListener("click", () => selectCluster(Number(card.dataset.clusterId)));
  });
}

// Job change is colored by direction: dark green when jobs grew, red when they fell.
function growthClass(value) {
  if (value == null || !Number.isFinite(Number(value))) return "";
  return Number(value) > 0 ? "up" : Number(value) < 0 ? "down" : "";
}

function anchorNameText(anchor) {
  return anchor.department ? `${anchor.organization} (${anchor.department})` : anchor.organization;
}

function jobGrowthText(cluster) {
  if (cluster.jobs_growth_2019_latest == null) return "—";
  return `${fmt.spct(cluster.jobs_growth_2019_latest)} (${fmt.pts(cluster.jobs_growth_vs_metro_2019_latest)} vs metro)`;
}

function jobsBreaks(values) {
  const sorted = values.filter(v => v > 0).sort((a, b) => a - b);
  if (!sorted.length) return [1, 2, 3, 4, 5];
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return [q(0.2), q(0.4), q(0.6), q(0.8), q(0.95)].map(v => Math.max(1, Math.round(v)));
}

function rampColor(value, breaks, ramp) {
  let i = 0;
  while (i < breaks.length && value > breaks[i]) i += 1;
  return ramp[i];
}

function anyClusterJobs() {
  return getClusters().some(hasJobs);
}

// Returns null when the jobs layer is off; otherwise the fill color and hover text for each cluster.
function drawJobsLayer() {
  const legend = document.getElementById("jobsLegend");
  if (state.jobsLayer === "off" || !anyClusterJobs()) {
    legend.hidden = true;
    return null;
  }
  const growth = state.jobsLayer === "growth";
  const clusters = getClusters();
  const year = jobsLabel(state.msa.summary?.[0]);
  const ramp = growth ? GROWTH_RAMP : JOBS_RAMP;
  const breaks = growth ? CLUSTER_GROWTH_BREAKS : jobsBreaks(clusters.map(c => Number(c.jobs_latest || 0)));
  const value = c => growth ? c.jobs_growth_2019_latest : c.jobs_latest;
  const fmtBreak = v => growth ? fmt.spct(v) : fmt.jobs(v);
  const labels = ramp.map((_, i) => i === 0 ? `≤ ${fmtBreak(breaks[0])}` : i === ramp.length - 1 ? `> ${fmtBreak(breaks[breaks.length - 1])}` : `${fmtBreak(breaks[i - 1])}–${fmtBreak(breaks[i])}`);
  // Highest class on top, as on a vertical scale.
  const rows = ramp.map((c, i) => `<span><i class="sw" style="background:${c}"></i>${escapeHtml(labels[i])}</span>`).reverse().join("");
  legend.innerHTML = `<span class="jl-title">${escapeHtml(growth ? `Jobs, % change 2019–${year}` : `Jobs per cluster area, ${year}`)}</span>${rows}<span><i class="sw" style="background:${COLORS.noise}"></i>No jobs data</span>`;
  legend.hidden = false;
  return {
    colorFor: cluster => {
      const v = value(cluster);
      return v == null || !Number.isFinite(Number(v)) ? COLORS.noise : rampColor(Number(v), breaks, ramp);
    },
    tooltipFor: cluster => hasJobs(cluster)
      ? `Cluster ${cluster.display_cluster_id ?? cluster.node_id} · ${fmt.n(cluster.jobs_latest)} jobs, ${jobsLabel(cluster)} · ${fmt.spct(cluster.jobs_growth_2019_latest)} since 2019`
      : `Cluster ${cluster.display_cluster_id ?? cluster.node_id} · no jobs data`,
  };
}

function displayIdFor(nodeId) {
  const cluster = getClusters().find(c => Number(c.node_id ?? c.cluster_id) === nodeId);
  return cluster ? (cluster.display_cluster_id ?? nodeId) : nodeId;
}

// Legend key of a map point: the legend item it is drawn as. Clicking legend items filters the map to those keys.
function legendKeyFor(asset, col = clusterColumn()) {
  if (drawnAsAnchor(asset)) {
    if (isLine3()) return asset.anchor_type;
    if (isMilitaryBase(asset)) return "Military Base";
    const category = displayAssetCategory(asset);
    return { "Big 5 Firm": "Big 5" }[category] || category;
  }
  if (asset.talent_layer) return "talent";
  return Number(asset[col]) >= 0 ? "clustered" : "noise";
}

function legendFiltered(assets) {
  if (!state.legendFilter.size) return assets;
  const col = clusterColumn();
  return assets.filter(asset => state.legendFilter.has(legendKeyFor(asset, col)));
}

function renderLegend() {
  const legend = document.getElementById("mapLegend");
  const anchors = isLine3()
    ? [["Major contractor", "big5"], ["Federal research center", "dod"], ["Research university", "uni"], ["Government installation", "mil"]]
    : [["Big 5", "big5"], ["DoD Lab", "dod"], ["University / College", "uni"], ["Military Base", "mil"]];
  const items = [
    ["clustered", "Clustered asset", `<i class="dot clustered"></i>`],
    ["noise", "Non-clustered", `<i class="dot noise"></i>`],
    ["boundary", "Cluster boundary", `<i class="ring-ico"></i>`],
    ...anchors.map(([label, cls]) => [label, label, `<i class="dot ${cls}"></i>`]),
    ...(isLine3() ? [["talent", "College / university (talent)", `<i class="dot talent"></i>`]] : []),
  ];
  const filter = state.legendFilter;
  legend.classList.toggle("filtering", filter.size > 0);
  legend.innerHTML = items.map(([key, label, icon]) => `<button type="button" class="lg${filter.has(key) ? " on" : ""}" data-key="${escapeHtml(key)}" aria-pressed="${filter.has(key)}" title="${escapeHtml(key === "boundary" ? "Show only the cluster boundaries" : "Show only these on the map; click again to remove")}">${icon}${escapeHtml(label)}</button>`).join("")
    + (filter.size ? `<button type="button" class="lg-reset">Show all</button>` : "");
  legend.querySelectorAll(".lg").forEach(button => {
    button.addEventListener("click", () => {
      const key = button.dataset.key;
      if (filter.has(key)) filter.delete(key);
      else {
        filter.add(key);
        // Non-clustered points only exist on the map when their layer is on.
        const noise = document.getElementById("showNoise");
        if (key === "noise" && !noise.checked) noise.checked = true;
      }
      renderLegend();
      renderMap({ fit: false });
    });
  });
  legend.querySelector(".lg-reset")?.addEventListener("click", () => {
    filter.clear();
    renderLegend();
    renderMap({ fit: false });
  });
  const jobsControl = document.getElementById("jobsControl");
  jobsControl.hidden = !isLine3();
  const select = document.getElementById("jobsLayer");
  select.disabled = !anyClusterJobs();
  select.title = anyClusterJobs() ? "" : "No clusters with jobs data in this metro";
}

function addBasemap(map) {
  const hasWebGL = (() => {
    try {
      const canvas = document.createElement("canvas");
      return !!(canvas.getContext("webgl2") || canvas.getContext("webgl"));
    } catch (error) {
      return false;
    }
  })();
  if (L.maplibreGL && hasWebGL) {
    L.maplibreGL({ style: BASEMAP_STYLE, attribution: BASEMAP_ATTRIBUTION, interactive: false }).addTo(map);
  } else {
    // No WebGL: points and boundaries still draw on the plain background.
    map.attributionControl.addAttribution("Basemap unavailable (WebGL required)");
  }
}

function clusterText(asset, col) {
  const id = Number(asset[col]);
  if (!(id >= 0)) return "Not clustered";
  return `<b>Cluster ${escapeHtml(displayIdFor(id))}</b>`;
}

function renderMap({ fit = true } = {}) {
  if (!state.map) {
    state.map = L.map("clusterMap", { zoomControl: true, preferCanvas: true, scrollWheelZoom: true });
    addBasemap(state.map);
  }
  state.layers.forEach(layer => layer.remove());
  state.layers = [];
  const assets = legendFiltered(mapVisibleAssets());
  const bounds = [];
  const col = clusterColumn();
  // Draw background points first so anchors stay on top.
  const showJobs = drawJobsLayer();
  // Cluster circles are drawn before the asset points: the canvas hands a click to the
  // topmost shape, so a click on a point opens its popup and a click elsewhere in the
  // circle still selects the cluster.
  // Larger clusters first, so smaller ones (and their fills) sit on top.
  const clusterRadius = new Map(getClusters().map(c => [c, clusterRadiusMiles(c)]));
  const clusterBounds = L.latLngBounds([]);
  [...clusterRadius.keys()].sort((a, b) => clusterRadius.get(b) - clusterRadius.get(a)).forEach(cluster => {
    const lat = Number(cluster.lat_centroid), lon = Number(cluster.lon_centroid);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const id = Number(cluster.node_id ?? cluster.cluster_id);
    const selected = state.selectedClusterId === id;
    const jobsFill = showJobs ? showJobs.colorFor(cluster) : null;
    const circle = L.circle([lat, lon], {
      radius: clusterRadius.get(cluster) * 1609.344,
      color: selected ? COLORS.selected : COLORS.boundary,
      weight: selected ? 3 : jobsFill ? 1.2 : 1.6,
      dashArray: selected || jobsFill ? null : "5 4",
      fill: true,
      fillColor: jobsFill || COLORS.selected,
      fillOpacity: jobsFill ? .72 : selected ? .06 : 0,
      opacity: .9,
    }).on("click", () => selectCluster(id)).addTo(state.map);
    // The circle's box from its radius (circle.getBounds() needs a map view, which the first render does not have yet).
    const dLat = clusterRadius.get(cluster) / 69.0;
    const dLon = dLat / Math.max(Math.cos(lat * Math.PI / 180), 0.2);
    clusterBounds.extend([[lat - dLat, lon - dLon], [lat + dLat, lon + dLon]]);
    if (jobsFill) circle.bindTooltip(showJobs.tooltipFor(cluster), { sticky: true });
    const label = L.divIcon({
      className: `cluster-label${selected ? " sel" : ""}`,
      html: `<div>${escapeHtml(cluster.display_cluster_id ?? id)}</div>`,
      iconSize: [0, 0],
    });
    const labelMarker = L.marker([lat, lon], { icon: label, interactive: false, zIndexOffset: 1000 }).addTo(state.map);
    state.layers.push(circle, labelMarker);
  });
  const ordered = assets.slice().sort((a, b) => {
    const rank = x => drawnAsAnchor(x) ? 3 : x.talent_layer ? 2 : Number(x[col]) >= 0 ? 1 : 0;
    return rank(a) - rank(b);
  });
  ordered.forEach(asset => {
    const lat = Number(asset.lat), lon = Number(asset.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    bounds.push([lat, lon]);
    const clustered = Number(asset[col]) >= 0;
    const isAnchor = drawnAsAnchor(asset);
    const talent = !isAnchor && asset.talent_layer;
    // Under the jobs layer, plain assets become small dark dots so the hexagons stay readable.
    const plainOverJobs = showJobs && !isAnchor && !talent;
    const marker = L.circleMarker([lat, lon], {
      radius: isAnchor ? 6.5 : talent ? 4.2 : plainOverJobs ? 1.8 : clustered ? 3.6 : 2.8,
      color: isAnchor ? "#FFFFFF" : assetColor(asset),
      weight: isAnchor ? 1.6 : talent ? 1.6 : 0,
      fillColor: talent ? "#FFFFFF" : plainOverJobs ? COLORS.ink : assetColor(asset),
      fillOpacity: isAnchor ? 1 : talent ? .9 : plainOverJobs ? .6 : clustered ? .8 : .55,
      opacity: 1,
    }).bindPopup(`
      <span class="pk">${escapeHtml(displayAssetCategory(asset))}</span>
      <strong>${escapeHtml(asset.organization_name || "Unknown")}</strong>
      <span class="pl">${escapeHtml(asset.city || "—")}</span>
      <span class="pl">${clusterText(asset, col)} · ${noAwardData(asset) ? NO_AWARD_TEXT : fmt.usd(asset.estimated_annual_allocations_usd)}</span>
      ${asset.usd_dod != null && Number(asset.estimated_annual_allocations_usd) > 0 ? `<span class="pd">${escapeHtml(deptSplitText(asset))}</span>` : ""}
      ${noAwardData(asset) ? `<span class="pd">${escapeHtml(NO_AWARD_NOTE)}</span>` : ""}
    `).addTo(state.map);
    state.layers.push(marker);
  });
  if (!fit) return;
  // Open on the clusters: the metro's outlying points (power plants, ports, rural sites) would otherwise pull the
  // view out until the clusters are tiny. With no clusters in the view, fit every point instead.
  if (clusterBounds.isValid()) {
    state.map.fitBounds(clusterBounds, { padding: [24, 24], maxZoom: 12 });
  } else if (state.msa.map_bounds?.length === 4) {
    const [lonMin, latMin, lonMax, latMax] = state.msa.map_bounds.map(Number);
    state.map.fitBounds([[latMin, lonMin], [latMax, lonMax]], { padding: [24, 24] });
  } else if (bounds.length) {
    state.map.fitBounds(bounds, { padding: [24, 24], maxZoom: 12 });
  }
}

function selectCluster(id) {
  state.selectedClusterId = id == null || Number.isNaN(id) ? null : id;
  renderClusterSelects();
  renderScorecards();
  renderMap({ fit: false });
  renderProfile();
  renderTable();
}

function drow(label, value, cls = "") {
  return `<div class="drow"><span class="k">${escapeHtml(label)}</span><span class="v${cls ? ` ${cls}` : ""}">${escapeHtml(value)}</span></div>`;
}

function anchorRows(anchors) {
  if (!anchors.length) return `<p class="empty">No anchors in this cluster.</p>`;
  let anyNoData = false;
  const rows = anchors.map(a => {
    const prv = a.anchorType === "Government installation" && a.prv > 0;
    const noData = !prv && a.noData;
    anyNoData = anyNoData || noData;
    const title = prv ? "Plant replacement value: physical size, not an allocation" : noData ? NO_AWARD_NOTE : "";
    return `<div class="arow"><span>${escapeHtml(a.organization)}${a.department ? ` <span class="dept">(${escapeHtml(a.department)})</span>` : ""}<em>${escapeHtml(a.type)}</em></span><span class="n"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(anchorValueText(a))}</span></div>`;
  }).join("");
  return rows + (anyNoData ? noAwardFootnote() : "");
}

function arows(items, labelKey, emptyText) {
  if (!items.length) return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  const rows = items.map(item => item.noData
    ? `<div class="arow"><span>${escapeHtml(item.organization)}<em>${escapeHtml(item[labelKey])}</em></span><span class="n" title="${escapeHtml(NO_AWARD_NOTE)}">${NO_AWARD_TEXT}</span></div>`
    : `<div class="arow"><span>${escapeHtml(item.organization)}<em>${escapeHtml(item[labelKey])}</em></span><span class="n">${fmt.usd(item.allocations)}</span></div>`).join("");
  return rows + (items.some(item => item.noData) ? noAwardFootnote() : "");
}

// Top Anchors, Top Assets and Technology-Oriented Firms fold away (closed by default) so the panel stays about
// as tall as the map. What the user opens stays open when they pick another cluster.
function profileSection(key, title, body) {
  const open = state.openSections.has(key) ? " open" : "";
  return `<details class="psec" data-key="${key}"${open}><summary class="scLab">${escapeHtml(title)}</summary><div class="pblk">${body}</div></details>`;
}

function renderProfile() {
  const panel = document.getElementById("profilePanel");
  const cluster = getClusters().find(c => Number(c.node_id ?? c.cluster_id) === state.selectedClusterId);
  if (!cluster) {
    const clusters = getClusters().slice().sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0));
    const summary = state.msa?.summary?.[0] || {};
    const clusteredCount = state.clusterView === "anchor" ? summary.anchor_filtered_clustered_asset_count : summary.all_dbscan_clustered_asset_count;
    const totalAlloc = clusters.reduce((sum, c) => sum + Number(c.allocations_usd || 0), 0);
    const lead = clusters[0];
    const prefix = state.clusterView === "anchor" ? "anchor_filtered" : "all_dbscan";
    const metroJobs = summary[`${prefix}_jobs_latest`];
    const jobShare = summary[`${prefix}_share_of_metro_jobs`];
    const year = jobsLabel(summary);
    const jobTiles = summary.metro_jobs_latest != null ? `
        <div><div class="v">${fmt.jobs(metroJobs ?? 0)}</div><div class="l">Jobs in cluster areas, ${escapeHtml(year)}</div></div>
        <div><div class="v">${fmt.pct(jobShare ?? 0)}</div><div class="l">Share of all metro jobs</div></div>` : "";
    const anchorLine = isLine3()
      ? `<li><b>${fmt.n(summary.anchor_record_count)}</b> anchors in the metro: major contractors, research universities, federal research centers, and government installations.</li>`
      : `<li><b>${fmt.n(summary.anchor_record_count)}</b> anchor records (Big 5 firms, universities/colleges, DoD labs) in the metro.</li>`;
    const deptLine = summary.metro_usd_total != null
      ? `<li>Metro allocations: ${fmt.usd(summary.metro_usd_total)} (${escapeHtml(deptSplitText({ usd_dod: summary.metro_usd_dod, usd_doe: summary.metro_usd_doe, usd_nasa: summary.metro_usd_nasa }))}).</li>` : "";
    const yearNote = jobTiles && jobsYear(summary) !== 2024 ? `<p class="fnote">* LODES has no 2024 data for this state; its latest year, ${jobsYear(summary)}, is used.</p>` : "";
    panel.innerHTML = `
      <div class="cardhead"><h2>${escapeHtml(state.msa?.metro_area_std || "Select a metro")}</h2></div>
      <p class="selstrip">${escapeHtml(viewLabel())} · metro summary</p>
      <div class="keyfigs">
        <div><div class="v acc">${fmt.n(clusters.length)}</div><div class="l">Clusters</div></div>
        <div><div class="v">${fmt.n(state.msa.assets.length)}</div><div class="l">Assets in metro</div></div>
        <div><div class="v">${fmt.n(clusteredCount)}</div><div class="l">Assets in clusters</div></div>
        <div><div class="v">${fmt.usd(totalAlloc)}</div><div class="l">${escapeHtml(isLine3() ? "DoD, DOE & NASA allocations in clusters" : "Allocations in clusters")}</div></div>${jobTiles}
      </div>
      <ul class="keybul">
        ${lead ? `<li><b>Cluster ${escapeHtml(lead.display_cluster_id ?? lead.node_id)}</b> is the largest, with ${fmt.usd(lead.allocations_usd)} across ${fmt.n(lead.asset_count)} assets — a ${escapeHtml(clusterTypology(lead).toLowerCase())}.</li>` : `<li>No clusters meet the thresholds in this view.</li>`}
        ${anchorLine}
        ${deptLine}
      </ul>
      ${yearNote}
      <p class="cta">Select a cluster on the map or in the scorecards to open its profile.</p>
    `;
    return;
  }
  const display = cluster.display_cluster_id ?? state.selectedClusterId;
  const assets = topAssets(cluster, 5);
  const anchors = topAnchors(cluster, 5);
  const techFirms = techFirmSummary(cluster, 5);
  panel.innerHTML = `
    <div class="cardhead"><h2>Cluster ${escapeHtml(display)} · ${escapeHtml(clusterTypology(cluster))}</h2></div>
    <p class="selstrip">${escapeHtml(state.msa.metro_area_std)} · ${escapeHtml(viewLabel())}</p>
    <div class="keyfigs">
      <div><div class="v acc">${fmt.usd(cluster.allocations_usd)}</div><div class="l">${escapeHtml(isLine3() ? "DoD, DoE & NASA allocations" : "Allocations")}</div></div>
      <div><div class="v">${fmt.n(cluster.asset_count)}</div><div class="l">Assets</div></div>
      <div><div class="v">${fmt.n(cluster.unique_orgs)}</div><div class="l">Organizations</div></div>
      <div><div class="v">${fmt.n(cluster.anchor_record_count)}</div><div class="l">Anchors</div></div>
      ${hasJobs(cluster) ? `
      <div><div class="v">${fmt.n(cluster.jobs_latest)}</div><div class="l">Jobs in the cluster area, ${escapeHtml(jobsLabel(cluster))}</div></div>
      <div><div class="v ${growthClass(cluster.jobs_growth_2019_latest)}">${fmt.spct(cluster.jobs_growth_2019_latest)}</div><div class="l">Job growth 2019–${escapeHtml(jobsLabel(cluster))} (${escapeHtml(fmt.pts(cluster.jobs_growth_vs_metro_2019_latest))} vs metro)</div></div>` : ""}
    </div>
    <p class="scLab">Profile</p>
    <div class="pblk">
      ${clusterTags(cluster).length ? drow("Tags", clusterTags(cluster).join(" · ")) : ""}
      ${drow("Structure", `${allocationStructure(cluster)} (${fmt.pct(cluster.top_org_allocation_share)})`)}
      ${cluster.usd_dod != null ? drow("Department mix", deptSplitText(cluster)) : ""}
      ${drow("Top sector", leadingSector(cluster, true))}
      ${drow("Top activity", firstProfileLabel(topProfileText(cluster, "activity")))}
      ${drow("Top technology", firstProfileLabel(topProfileText(cluster, "technology")))}
      ${hasJobs(cluster) ? drow(`Jobs ${jobsYear(cluster) === 2024 ? "2014–2024" : `2014–${jobsYear(cluster)}`}`, cluster.jobs_growth_2014_latest == null ? "—" : `${fmt.spct(cluster.jobs_growth_2014_latest)} (${fmt.pts(cluster.jobs_growth_vs_metro_2014_latest)} vs metro)`, growthClass(cluster.jobs_growth_2014_latest)) : ""}
      ${hasJobs(cluster) ? drow("Share of metro jobs", fmt.pct(cluster.share_of_metro_jobs)) : ""}
    </div>
    ${profileSection("anchors", "Top Anchors", anchorRows(anchors))}
    ${profileSection("assets", "Top Assets", arows(assets, "type", "No assets."))}
    ${profileSection("firms", "Technology-Oriented Firms", arows(techFirms, "group", "No technology-oriented firm group in this cluster."))}
  `;
}

// Line 3 tags shown in the cluster profile. The cross-agency anchor tag stays in the Excel output only: at a $1M
// floor it fires on anchors whose second agency is a tiny share, which contradicts the cluster's department split.
function clusterTags(cluster) {
  const tags = [];
  if (cluster.fastest_growing_cluster === true) tags.push("Fastest-growing cluster");
  if (cluster.multi_agency_cluster === true) tags.push("Multi-agency cluster");
  return tags;
}

function renderTable() {
  const panel = document.getElementById("tablePanel");
  const note = document.getElementById("tableNote");
  const definitions = document.getElementById("tableDefinitions");
  // A cluster picked in either section narrows the tables to that cluster; "All clusters" shows them all.
  const sel = state.selectedClusterId;
  const clusters = getClusters().slice()
    .sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0))
    .filter(c => sel == null || Number(c.node_id ?? c.cluster_id) === sel);
  let headers = [];
  let rows = [];
  let rowIds = [];
  if (state.currentTab === "clusters") {
    note.textContent = "This table summarizes the clusters visible in the current view (from Section 1 · Explore a Metro). It combines spatial scale, anchor mix, asset concentration, and award-level leading activities and technologies enabling cluster comparisons within the selected metro.";
    headers = [
      { label: "Cluster", title: "Cluster ID, as used in the map and scorecards." },
      { label: "Type", title: isLine3() ? "Rule-based cluster type derived from the mix of anchor types: major contractors, research universities, federal research centers and government installations." : "Rule-based cluster type derived from the mix of Big 5, university/college, and DoD lab anchors." },
      { label: "Assets", title: "Count of mapped asset records in the cluster." },
      { label: "Organizations", title: "Number of unique organization names represented in the cluster (prevents double-counting for those organizations with more than one location in the same cluster)." },
      { label: "Anchors", title: isLine3() ? "Number of anchors in the cluster: major contractors, research universities, federal research centers, and government installations." : "Anchor records in the cluster: Big 5 firms, universities/colleges, and DoD labs." },
      { label: isLine3() ? "DoD, DOE & NASA Allocations" : "Allocations", title: isLine3() ? "Allocations from USAspending awards from DoD, DoE, and NASA tied to assets in the cluster (annual estimate), with a breakdown by federal department or agency." : "Estimated annual allocations tied to assets in the cluster." },
      ...(isLine3() ? [
        { label: "Jobs in Cluster Area, 2024", title: "All LODES jobs (workplace) in the census blocks inside the cluster circle, 2024. This is the clusters employment base, not limited to national security jobs. Alaska and Michigan use their latest year (*)." },
        { label: "Job Growth 2019–24", title: "Percent change in jobs in the cluster area, 2019 to 2024, and the difference with the whole metro's growth (percentage points)." },
      ] : []),
      { label: "Top Sector", title: isLine3() ? "Top award-level national security sector, by share of the cluster's DoD + NASA award allocations, with its share. DoE awards are left out: the sector taxonomy was built for defense." : "Defense sector with the largest allocation total among assets in the cluster, with its share of coded sector allocations." },
      { label: "Top Activity", title: "Top award-level activity, by share of cluster award allocations, with its share." },
      { label: "Top Technology", title: "Top award-level technology, by allocations, with its share of cluster award allocations." },
      { label: "Top Organization", title: "The organization with the highest allocation total in the cluster, with its share of cluster allocations." },
      { label: "Structure", title: "Allocation concentration around the cluster’s top organization, with its share of cluster allocations." },
    ];
    rows = clusters.map(c => [
        c.display_cluster_id ?? c.node_id,
        clusterTypology(c),
        fmt.n(c.asset_count),
        fmt.n(c.unique_orgs),
        fmt.n(c.anchor_record_count),
        c.usd_dod != null ? `${fmt.usd(c.allocations_usd)} (${deptSplitText(c)})` : fmt.usd(c.allocations_usd),
        ...(isLine3() ? [
          hasJobs(c) ? `${fmt.n(c.jobs_latest)}${jobsYear(c) !== 2024 ? "*" : ""}` : "—",
          hasJobs(c) ? { text: jobGrowthText(c), cls: growthClass(c.jobs_growth_2019_latest) } : "—",
        ] : []),
        leadingSector(c, true),
        firstProfileLabelWithShare(topProfileText(c, "activity")),
        firstProfileLabelWithShare(topProfileText(c, "technology")),
        c.top_allocation_org ? `${c.top_allocation_org} (${fmt.pct(c.top_org_allocation_share)})` : "—",
        `${allocationStructure(c)} (${fmt.pct(c.top_org_allocation_share)} leader share)`,
      ]);
    rowIds = clusters.map(c => Number(c.node_id ?? c.cluster_id));
    if (isLine3()) {
      const tagged = clusters.filter(c => c.fastest_growing_cluster || c.multi_agency_cluster);
      if (tagged.length) note.textContent += ` Tags: ${tagged.map(c => `cluster ${c.display_cluster_id ?? c.node_id} — ${[c.fastest_growing_cluster ? "fastest-growing" : "", c.multi_agency_cluster ? "multi-agency" : ""].filter(Boolean).join(", ")}`).join("; ")}.`;
    }
  } else if (state.currentTab === "assets") {
    note.textContent = "This table lists the largest assets in the selected metro and current cluster view. Use it to identify leading organizations, asset types, activities, technologies, and allocation scale.";
    const col = clusterColumn();
    const assetRows = visibleAssets()
      .filter(a => Number(a[col]) >= 0 && (sel == null || Number(a[col]) === sel))
      .sort((a, b) => Number(b.estimated_annual_allocations_usd || 0) - Number(a.estimated_annual_allocations_usd || 0))
      .slice(0, 100);
    headers = [
      { label: "Organization", title: "Asset organization name." },
      { label: "Cluster", title: "Cluster ID, as used in the map and scorecards. -1 means non-clustered/noise." },
      { label: "City", title: "Asset city and state." },
      { label: "Type", title: "Asset type: contractor (big 5, big prime, small prime, small business research, major); university or college; military and defense installations." },
      { label: "Technology Firm Group", title: "Firm grouping for technology-oriented or R&D-related firms, when available." },
      { label: "Activity", title: "Activity label attached to the asset record." },
      { label: "Technology", title: "Technology label attached to the asset record." },
      { label: allocLabel(), title: isLine3() ? "USAspending awards from DoD, DoE and NASA tied to the asset (annual estimate)." : "Estimated annual allocations tied to the asset." },
    ];
    rows = assetRows.map(a => [a.organization_name, displayIdFor(Number(a[col])), a.city, displayAssetCategory(a), a.innovation_firm_group || "—", uniqueListText(a.activity), uniqueListText(a.technology), noAwardData(a) ? NO_AWARD_TEXT : fmt.usd(a.estimated_annual_allocations_usd)]);
    if (assetRows.some(noAwardData)) note.textContent += ` ${NO_AWARD_TEXT} ${NO_AWARD_NOTE}`;
  } else if (state.currentTab === "detail") {
    note.textContent = "This table combines sector, activity, and technology profiles for each cluster. It offers a detailed view of the top sector, activity, and technology fields in the cluster summary table.";
    headers = [
      { label: "Cluster", title: "Cluster ID, as used in the map and scorecards." },
      { label: "Top Sectors", title: isLine3() ? "Top award-level national security sectors by share of DoD + NASA cluster award allocations, with each label’s share." : "Top asset-level defense sectors by share of coded sector allocations within the cluster." },
      { label: "Top Activities", title: "Top award-level activity labels by share of cluster award allocations, with each label’s share." },
      { label: "Top Technologies", title: "Top award-level technology labels by share of cluster award allocations, with each label’s share." },
    ];
    rows = clusters.map(c => [
      c.display_cluster_id ?? c.node_id,
      sectorProfileText(c, 5),
      compactProfileText(profileFor(c, "activity")?.top_award_activities, 5),
      compactProfileText(profileFor(c, "technology")?.top_award_technologies, 5),
    ]);
    rowIds = clusters.map(c => Number(c.node_id ?? c.cluster_id));
  } else {
    state.currentTab = "clusters";
    return renderTable();
  }
  definitions.innerHTML = tableDefinitionsHtml(headers);
  panel.innerHTML = tableHtml(headers, rows, rowIds);
  panel.querySelectorAll("tr[data-cluster-id]").forEach(tr => {
    tr.addEventListener("click", () => {
      const id = Number(tr.dataset.clusterId);
      selectCluster(state.selectedClusterId === id ? null : id);
    });
  });
}

// Rows of the selected cluster are highlighted; clicking a row selects (or clears) its cluster in both sections.
function tableHtml(headers, rows, rowIds = []) {
  const head = headers.map(header => {
    const obj = typeof header === "string" ? { label: header, title: "" } : header;
    return `<th${obj.title ? ` class="has-tooltip" data-tooltip="${escapeHtml(obj.title)}"` : ""}>${escapeHtml(obj.label)}</th>`;
  }).join("");
  const body = rows.map((row, r) => {
    const id = rowIds[r];
    const attrs = Number.isFinite(id) && id >= 0 ? ` data-cluster-id="${id}" class="rowlink${id === state.selectedClusterId ? " sel" : ""}"` : "";
    const cells = row.map((cell, idx) => {
      const text = cell && typeof cell === "object" ? cell.text : cell;
      const classes = [idx > 0 && /^[-$\d.,%KMB ]+$/.test(String(text ?? "")) ? "num" : "", cell && typeof cell === "object" ? cell.cls : ""].filter(Boolean).join(" ");
      return `<td class="${classes}">${escapeHtml(text ?? "—")}</td>`;
    }).join("");
    return `<tr${attrs}>${cells}</tr>`;
  }).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function tableDefinitionsHtml(headers) {
  const definitions = headers.filter(header => typeof header !== "string" && header.title);
  if (!definitions.length) return "";
  return `
    <details>
      <summary>Column definitions</summary>
      <div class="definition-list">
        ${definitions.map(item => `<div><strong>${escapeHtml(item.label)}</strong><span>${escapeHtml(item.title)}</span></div>`).join("")}
      </div>
    </details>
  `;
}

function renderAll() {
  syncClusterViewButtons();
  renderClusterSelects();
  renderLegend();
  renderMetrics();
  renderParameters();
  renderScorecards();
  renderMap();
  renderProfile();
  renderTable();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[ch]));
}

function bindEvents() {
  document.getElementById("profilePanel").addEventListener("toggle", event => {
    const key = event.target.dataset?.key;
    if (!key) return;
    if (event.target.open) state.openSections.add(key);
    else state.openSections.delete(key);
  }, true);
  // The map card stretches to the profile panel's height; redraw the map whenever its box changes size,
  // so the basemap always fills it (no grey band).
  new ResizeObserver(() => state.map?.invalidateSize()).observe(document.getElementById("clusterMap"));
  document.querySelectorAll(".railnav button").forEach(button => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".railnav button").forEach(b => b.setAttribute("aria-current", String(b === button)));
      document.querySelectorAll(".sec").forEach(sec => sec.classList.toggle("on", sec.id === button.dataset.sec));
      window.scrollTo(0, 0);
      if (button.dataset.sec === "s1" && state.map) state.map.invalidateSize();
    });
  });
  document.querySelectorAll(".seg").forEach(button => {
    button.addEventListener("click", () => {
      state.clusterView = button.dataset.view;
      state.selectedClusterId = null;
      renderAll();
    });
  });
  document.getElementById("showNoise").addEventListener("change", renderAll);
  document.querySelectorAll(".cluster-select").forEach(select => {
    select.addEventListener("change", () => selectCluster(select.value === "" ? null : Number(select.value)));
  });
  document.getElementById("jobsLayer").addEventListener("change", async event => {
    state.jobsLayer = event.target.value;
    renderMap({ fit: false });
  });
  document.querySelectorAll(".tab").forEach(button => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach(b => b.classList.remove("on"));
      button.classList.add("on");
      state.currentTab = button.dataset.tab;
      renderTable();
    });
  });
}

async function init() {
  state.manifest = await loadJson("./data/manifest.json");
  renderManifestStats();
  bindEvents();
  initMetroPicker();
}

init().catch(error => {
  // Opened by double-click (file://): browsers block loading data/*.json, so nothing can load.
  const message = location.protocol === "file:"
    ? "This page cannot load its data when opened as a file. In a terminal, from the defense-cluster-explorer folder, run: python3 -m http.server 8000 — then open http://localhost:8000"
    : error.message;
  document.querySelector(".main").insertAdjacentHTML("afterbegin", `<div class="errorbar">${escapeHtml(message)}</div>`);
});
