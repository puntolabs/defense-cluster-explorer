const state = {
  manifest: null,
  msa: null,
  clusterView: "anchor",
  selectedClusterId: null,
  map: null,
  layers: [],
  currentTab: "clusters",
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
  ink: "#15181C",
};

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
};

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
  const raw = asset.asset_subtype || asset.org_type_final || asset.asset_type || "Asset";
  const labels = {
    "The Big 5 Contractors": "Big 5 Firm",
    "DoD Labs": "DoD Lab",
    "Universities": "University / College",
    "Colleges": "University / College",
    "Military Bases": "Military Base",
  };
  return labels[raw] || raw;
}

function assetColor(asset) {
  if (asset.asset_subtype === "Military Bases" || asset.org_type_final === "Military Bases") return COLORS.military;
  if (asset.anchor_type === "Big 5 Firm") return COLORS.big5;
  if (asset.anchor_type === "DoD Lab") return COLORS.dod;
  if (asset.anchor_type === "University / College") return COLORS.university;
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
  const text = kind === "technology" ? profile.top_award_technologies : profile.top_award_activities;
  return normalizeProfileText(text);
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

function leadingSector(cluster, includeShare = false) {
  const totals = new Map();
  clusterAssets(cluster).forEach(asset => {
    const allocation = Number(asset.estimated_annual_allocations_usd || 0);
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
  const totals = new Map();
  clusterAssets(cluster).forEach(asset => {
    const allocation = Number(asset.estimated_annual_allocations_usd || 0);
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

function topAnchors(cluster, limit = 5) {
  const totals = new Map();
  clusterAssets(cluster)
    .filter(asset => realAnchor(asset))
    .forEach(asset => {
      const key = asset.organization_name || "Unknown";
      const current = totals.get(key) || {
        organization: asset.organization_name || "Unknown",
        type: displayAssetCategory(asset),
        allocations: 0,
      };
      current.allocations += Number(asset.estimated_annual_allocations_usd || 0);
      totals.set(key, current);
    });
  return [...totals.values()]
    .sort((a, b) => b.allocations - a.allocations)
    .slice(0, limit);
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
      largestRowAllocation: -Infinity,
      hasAnchor: false,
    };
    current.allocations += allocation;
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
  return indicators.slice(0, 3);
}

function renderManifestStats() {
  const metros = state.manifest.metros || [];
  document.getElementById("statMetros").textContent = fmt.n(metros.length);
  document.getElementById("statAssets").textContent = fmt.n(metros.reduce((sum, row) => sum + Number(row.asset_count || 0), 0));
  document.getElementById("statAnchorClusters").textContent = fmt.n(metros.reduce((sum, row) => sum + Number(row.anchor_filtered_cluster_count || 0), 0));
}

function initMetroPicker() {
  const options = document.getElementById("metroOptions");
  options.innerHTML = state.manifest.metros.map(row => `<option value="${escapeHtml(row.metro_area_std)}"></option>`).join("");
  const input = document.getElementById("metroSearch");
  const dropdown = document.getElementById("metroDropdown");
  const defaultMetro = state.manifest.metros.find(row => row.metro_area_std === "Philadelphia-Camden-Wilmington, PA-NJ-DE-MD") || state.manifest.metros[0];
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
        input.value = row.metro_area_std;
        dropdown.classList.remove("open");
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
  document.addEventListener("click", event => {
    if (!event.target.closest(".metro-picker")) dropdown.classList.remove("open");
  });
  selectMetro(defaultMetro);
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
  document.getElementById("mapTitle").textContent = `Defense Asset Clusters · ${state.msa.metro_area_std}`;
  document.getElementById("mapLens").textContent = viewLabel();
  document.getElementById("s2Title").textContent = `Cluster Tables · ${state.msa.metro_area_std}`;
  document.getElementById("regionalOverviewText").textContent =
    `These numbers describe ${state.msa.metro_area_std} under the current spatial clusters. Assets and allocations reflect the points visible on the map; clusters summarize candidate spatial concentrations, and anchors count Big 5 firms, universities/colleges, and DoD labs shown in this region.`;
}

function outOfMetroNote() {
  const removed = state.outOfMetro || [];
  if (!removed.length) return "";
  const names = removed.slice(0, 3).map(a => `${a.organization_name || "Unknown"} (${a.city || assetState(a) || "unknown location"})`).join("; ");
  const more = removed.length > 3 ? ` and ${fmt.n(removed.length - 3)} more` : "";
  return `<br><b>${fmt.n(removed.length)} ${removed.length === 1 ? "asset" : "assets"} located outside the metro ${removed.length === 1 ? "is" : "are"} hidden</b> from the map and totals: ${escapeHtml(names)}${more}.`;
}

function renderParameters() {
  const summary = state.msa.summary?.[0] || {};
  document.getElementById("parameterCard").innerHTML = `
    Search radius <b>${Number(summary.eps_miles || 0).toFixed(2)} miles</b> · minimum nearby assets <b>${fmt.n(summary.min_samples)}</b>.
    A cluster appears when enough assets sit within the search radius, regardless of asset type.
    ${outOfMetroNote()}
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
    const anchorNames = anchors.length ? anchors.map(a => a.organization).join("; ") : "No anchors";
    const active = state.selectedClusterId === id ? " active" : "";
    return `
      <article class="scorecard${active}" data-cluster-id="${id}">
        <div class="score-top"><span class="score-id">Cluster ${display}</span><span class="score-alloc">${fmt.usd(cluster.allocations_usd)}</span></div>
        <div class="score-indicators">${indicators.map(i => `<span class="tag">${escapeHtml(i)}</span>`).join("") || `<span class="tag">${escapeHtml(allocationStructure(cluster))}</span>`}</div>
        <div class="score-figs">
          <div><div class="v">${fmt.n(cluster.asset_count)}</div><div class="l">Assets</div></div>
          <div><div class="v">${fmt.n(cluster.unique_orgs)}</div><div class="l">Orgs</div></div>
          <div><div class="v">${fmt.n(cluster.anchor_record_count)}</div><div class="l">Anchors</div></div>
        </div>
        <div class="score-stats">
          ${drow("Typology", clusterTypology(cluster))}
          ${drow("Top anchors", anchorNames)}
          ${drow("Lead sector", leadingSector(cluster))}
          ${drow("Leader share", fmt.pct(cluster.top_org_allocation_share))}
          ${drow("Top activity", firstProfileLabel(topProfileText(cluster, "activity")))}
          ${drow("Top tech", firstProfileLabel(topProfileText(cluster, "technology")))}
        </div>
      </article>
    `;
  }).join("");
  wrap.querySelectorAll(".scorecard").forEach(card => {
    card.addEventListener("click", () => selectCluster(Number(card.dataset.clusterId)));
  });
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

function renderMap({ fit = true } = {}) {
  if (!state.map) {
    state.map = L.map("clusterMap", { zoomControl: true, preferCanvas: true, scrollWheelZoom: true });
    addBasemap(state.map);
  }
  state.layers.forEach(layer => layer.remove());
  state.layers = [];
  const assets = mapVisibleAssets();
  const bounds = [];
  const col = clusterColumn();
  // Draw background points first so anchors stay on top.
  const ordered = assets.slice().sort((a, b) => {
    const rank = x => (realAnchor(x) || x.asset_subtype === "Military Bases") ? 2 : Number(x[col]) >= 0 ? 1 : 0;
    return rank(a) - rank(b);
  });
  ordered.forEach(asset => {
    const lat = Number(asset.lat), lon = Number(asset.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    bounds.push([lat, lon]);
    const clustered = Number(asset[col]) >= 0;
    const isAnchor = realAnchor(asset) || asset.asset_subtype === "Military Bases";
    const marker = L.circleMarker([lat, lon], {
      radius: isAnchor ? 6.5 : clustered ? 3.6 : 2.8,
      color: isAnchor ? "#FFFFFF" : assetColor(asset),
      weight: isAnchor ? 1.6 : 0,
      fillColor: assetColor(asset),
      fillOpacity: isAnchor ? 1 : clustered ? .8 : .55,
      opacity: 1,
    }).bindPopup(`
      <span class="pk">${escapeHtml(displayAssetCategory(asset))}</span>
      <strong>${escapeHtml(asset.organization_name || "Unknown")}</strong><br>
      ${escapeHtml(asset.city || "")}<br>
      ${clustered ? `Cluster ${escapeHtml(asset[col])}` : "Not clustered"} · ${fmt.usd(asset.estimated_annual_allocations_usd)}
    `).addTo(state.map);
    state.layers.push(marker);
  });
  getClusters().forEach(cluster => {
    const lat = Number(cluster.lat_centroid), lon = Number(cluster.lon_centroid);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const id = Number(cluster.node_id ?? cluster.cluster_id);
    const selected = state.selectedClusterId === id;
    const circle = L.circle([lat, lon], {
      radius: clusterRadiusMiles(cluster) * 1609.344,
      color: selected ? COLORS.selected : COLORS.boundary,
      weight: selected ? 3 : 1.6,
      dashArray: selected ? null : "5 4",
      fill: selected,
      fillColor: COLORS.selected,
      fillOpacity: .06,
      opacity: .9,
    }).on("click", () => selectCluster(id)).addTo(state.map);
    const label = L.divIcon({
      className: `cluster-label${selected ? " sel" : ""}`,
      html: `<div>${escapeHtml(cluster.display_cluster_id ?? id)}</div>`,
      iconSize: [0, 0],
    });
    const labelMarker = L.marker([lat, lon], { icon: label, interactive: false, zIndexOffset: 1000 }).addTo(state.map);
    state.layers.push(circle, labelMarker);
  });
  if (!fit) return;
  if (state.msa.map_bounds?.length === 4) {
    const [lonMin, latMin, lonMax, latMax] = state.msa.map_bounds.map(Number);
    state.map.fitBounds([[latMin, lonMin], [latMax, lonMax]], { padding: [24, 24] });
  } else if (bounds.length) {
    state.map.fitBounds(bounds, { padding: [24, 24], maxZoom: 12 });
  }
}

function selectCluster(id) {
  state.selectedClusterId = id;
  renderScorecards();
  renderMap({ fit: false });
  renderProfile();
}

function drow(label, value) {
  return `<div class="drow"><span class="k">${escapeHtml(label)}</span><span class="v">${escapeHtml(value)}</span></div>`;
}

function arows(items, labelKey, emptyText) {
  if (!items.length) return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  return items.map(item => `<div class="arow"><span>${escapeHtml(item.organization)}<em>${escapeHtml(item[labelKey])}</em></span><span class="n">${fmt.usd(item.allocations)}</span></div>`).join("");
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
    panel.innerHTML = `
      <div class="cardhead"><h2>${escapeHtml(state.msa?.metro_area_std || "Select a metro")}</h2></div>
      <p class="selstrip">${escapeHtml(viewLabel())} · metro summary</p>
      <div class="keyfigs">
        <div><div class="v acc">${fmt.n(clusters.length)}</div><div class="l">Clusters</div></div>
        <div><div class="v">${fmt.n(state.msa.assets.length)}</div><div class="l">Assets in metro</div></div>
        <div><div class="v">${fmt.n(clusteredCount)}</div><div class="l">Assets in clusters</div></div>
        <div><div class="v">${fmt.usd(totalAlloc)}</div><div class="l">Allocations in clusters</div></div>
      </div>
      <ul class="keybul">
        ${lead ? `<li><b>Cluster ${escapeHtml(lead.display_cluster_id ?? lead.node_id)}</b> is the largest, with ${fmt.usd(lead.allocations_usd)} across ${fmt.n(lead.asset_count)} assets — a ${escapeHtml(clusterTypology(lead).toLowerCase())}.</li>` : `<li>No clusters meet the thresholds in this view.</li>`}
        <li><b>${fmt.n(summary.anchor_record_count)}</b> anchor records (Big 5 firms, universities/colleges, DoD labs) in the metro.</li>
      </ul>
      <p class="cta">Select a cluster on the map or in the scorecards to open its profile.</p>
    `;
    return;
  }
  const display = cluster.display_cluster_id ?? state.selectedClusterId;
  const assets = topAssets(cluster, 5);
  const anchors = topAnchors(cluster, 5);
  const techFirms = techFirmSummary(cluster, 5);
  panel.innerHTML = `
    <div class="cardhead"><h2>Cluster ${escapeHtml(display)}</h2><span class="sub">${escapeHtml(clusterTypology(cluster))}</span></div>
    <p class="selstrip">${escapeHtml(state.msa.metro_area_std)} · ${escapeHtml(viewLabel())}</p>
    <div class="keyfigs">
      <div><div class="v acc">${fmt.usd(cluster.allocations_usd)}</div><div class="l">Allocations</div></div>
      <div><div class="v">${fmt.n(cluster.asset_count)}</div><div class="l">Assets</div></div>
      <div><div class="v">${fmt.n(cluster.unique_orgs)}</div><div class="l">Organizations</div></div>
      <div><div class="v">${fmt.n(cluster.anchor_record_count)}</div><div class="l">Anchors</div></div>
    </div>
    <p class="scLab">Profile</p>
    <div class="pblk">
      ${drow("Leading sector", leadingSector(cluster))}
      ${drow("Structure", `${allocationStructure(cluster)} (${fmt.pct(cluster.top_org_allocation_share)})`)}
      ${drow("Top activity", firstProfileLabel(topProfileText(cluster, "activity")))}
      ${drow("Top technology", firstProfileLabel(topProfileText(cluster, "technology")))}
    </div>
    <p class="scLab">Top Anchors</p>
    <div class="pblk">${arows(anchors, "type", "No anchors in this cluster.")}</div>
    <p class="scLab">Top Assets</p>
    <div class="pblk">${arows(assets, "type", "No assets.")}</div>
    <p class="scLab">Technology-Oriented Firms</p>
    <div class="pblk">${arows(techFirms, "group", "No technology-oriented firm group in this cluster.")}</div>
  `;
}

function renderTable() {
  const panel = document.getElementById("tablePanel");
  const note = document.getElementById("tableNote");
  const definitions = document.getElementById("tableDefinitions");
  const clusters = getClusters().slice().sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0));
  let headers = [];
  let rows = [];
  if (state.currentTab === "clusters") {
    note.textContent = "This table summarizes the clusters visible in the current view. It combines spatial scale, anchor mix, concentration, and award-level leading activity and technology to help compare clusters within the selected metro.";
    headers = [
      { label: "Cluster", title: "Display cluster ID used in the map and scorecards." },
      { label: "Typology", title: "Rule-based cluster type derived from the mix of Big 5, university/college, and DoD lab anchors." },
      { label: "Assets", title: "Number of mapped defense asset records in the cluster." },
      { label: "Organizations", title: "Unique organization names represented in the cluster." },
      { label: "Anchors", title: "Anchor records in the cluster: Big 5 firms, universities/colleges, and DoD labs." },
      { label: "Allocations", title: "Estimated annual allocations tied to assets in the cluster." },
      { label: "Leading Sector", title: "Defense sector with the largest allocation total among assets in the cluster, with its share of coded sector allocations." },
      { label: "Leading Activity", title: "Largest award-level activity, with its share of cluster award allocations." },
      { label: "Leading Technology", title: "Largest award-level technology, with its share of cluster award allocations." },
      { label: "Structure", title: "Allocation concentration around the leading organization, with the leader's share of cluster allocations." },
      { label: "Top Organization", title: "Organization with the highest allocation total in the cluster, with its share of cluster allocations." },
    ];
    rows = clusters.map(c => [
        c.display_cluster_id ?? c.node_id,
        clusterTypology(c),
        fmt.n(c.asset_count),
        fmt.n(c.unique_orgs),
        fmt.n(c.anchor_record_count),
        fmt.usd(c.allocations_usd),
        leadingSector(c, true),
        firstProfileLabelWithShare(topProfileText(c, "activity")),
        firstProfileLabelWithShare(topProfileText(c, "technology")),
        `${allocationStructure(c)} (${fmt.pct(c.top_org_allocation_share)} leader share)`,
        c.top_allocation_org ? `${c.top_allocation_org} (${fmt.pct(c.top_org_allocation_share)})` : "—",
      ]);
  } else if (state.currentTab === "assets") {
    note.textContent = "This table lists the largest assets in the selected metro and current cluster view. Use it to identify leading organizations, asset types, activities, technologies, and allocation scale.";
    const col = clusterColumn();
    const assetRows = visibleAssets()
      .filter(a => Number(a[col]) >= 0)
      .sort((a, b) => Number(b.estimated_annual_allocations_usd || 0) - Number(a.estimated_annual_allocations_usd || 0))
      .slice(0, 100);
    headers = [
      { label: "Organization", title: "Asset organization name." },
      { label: "Cluster", title: "Cluster ID in the current view. -1 means non-clustered/noise." },
      { label: "City", title: "Asset city and state." },
      { label: "Type", title: "Asset subtype from the defense asset database." },
      { label: "Technology Firm Group", title: "Internal firm grouping for technology-oriented or R&D-related firms, when available." },
      { label: "Activity", title: "Activity label attached to the asset record." },
      { label: "Technology", title: "Technology label attached to the asset record." },
      { label: "Allocations", title: "Estimated annual allocations tied to the asset." },
    ];
    rows = assetRows.map(a => [a.organization_name, a[col], a.city, displayAssetCategory(a), a.innovation_firm_group || "—", uniqueListText(a.activity), uniqueListText(a.technology), fmt.usd(a.estimated_annual_allocations_usd)]);
  } else if (state.currentTab === "detail") {
    note.textContent = "This table combines sector, activity, and technology profiles for each cluster. It is a more detailed view of the leading-sector, leading-activity, and leading-technology fields in the cluster summary table.";
    headers = [
      { label: "Cluster", title: "Display cluster ID used in the map and scorecards." },
      { label: "Top Sectors", title: "Top asset-level defense sectors by share of coded sector allocations within the cluster." },
      { label: "Top Activities", title: "Top award-level activity labels by share of cluster award allocations." },
      { label: "Top Technologies", title: "Top award-level technology labels by share of cluster award allocations." },
    ];
    rows = clusters.map(c => [
      c.display_cluster_id ?? c.node_id,
      sectorProfileText(c, 5),
      compactProfileText(profileFor(c, "activity")?.top_award_activities, 5),
      compactProfileText(profileFor(c, "technology")?.top_award_technologies, 5),
    ]);
  } else {
    state.currentTab = "clusters";
    return renderTable();
  }
  definitions.innerHTML = tableDefinitionsHtml(headers);
  panel.innerHTML = tableHtml(headers, rows);
}

function tableHtml(headers, rows) {
  const head = headers.map(header => {
    const obj = typeof header === "string" ? { label: header, title: "" } : header;
    return `<th${obj.title ? ` class="has-tooltip" data-tooltip="${escapeHtml(obj.title)}"` : ""}>${escapeHtml(obj.label)}</th>`;
  }).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows.map(row => `<tr>${row.map((cell, idx) => `<td class="${idx > 0 && /^[-$\d.,%KMB ]+$/.test(String(cell ?? "")) ? "num" : ""}">${escapeHtml(cell ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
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
      document.querySelectorAll(".seg").forEach(b => b.classList.remove("on"));
      button.classList.add("on");
      state.clusterView = button.dataset.view;
      state.selectedClusterId = null;
      renderAll();
    });
  });
  document.getElementById("showNoise").addEventListener("change", renderAll);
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
  document.querySelector(".main").insertAdjacentHTML("afterbegin", `<div class="errorbar">${escapeHtml(error.message)}</div>`);
});
