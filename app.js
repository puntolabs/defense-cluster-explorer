const state = {
  manifest: null,
  msa: null,
  clusterView: "anchor",
  selectedClusterId: null,
  map: null,
  layers: [],
  currentTab: "clusters",
};

const COLORS = {
  noise: "#7e91ad",
  clustered: "#6f7479",
  boundary: "#f0f6ff",
  big5: "#2ca02c",
  university: "#f28e2b",
  dod: "#edc948",
  military: "#7f8c8d",
};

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
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Could not load ${path}`);
  return response.json();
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

function realAnchor(asset) {
  return asset.anchor_type && asset.anchor_type !== "Non-anchor";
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
  return text || "—";
}

function firstProfileLabel(text) {
  if (!text || text === "—") return "No coded profile";
  return text.split(";")[0].replace(/\s*\(.*/, "");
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
  const defaultMetro = state.manifest.metros.find(row => row.metro_area_std === "Philadelphia-Camden-Wilmington, PA-NJ-DE-MD") || state.manifest.metros[0];
  input.value = defaultMetro.metro_area_std;
  input.addEventListener("change", () => selectMetroByName(input.value));
  selectMetro(defaultMetro);
}

async function selectMetroByName(name) {
  const row = state.manifest.metros.find(item => item.metro_area_std === name);
  if (row) await selectMetro(row);
}

async function selectMetro(row) {
  state.selectedClusterId = null;
  state.msa = await loadJson(`./data/msa/${row.slug}.json`);
  renderAll();
}

function renderMetrics() {
  const assets = visibleAssets();
  const clusters = getClusters();
  const clusteredIds = new Set(assets.filter(a => Number(a[clusterColumn()]) >= 0).map(a => Number(a[clusterColumn()])));
  const visibleClusters = clusters.filter(c => clusteredIds.has(Number(c.node_id ?? c.cluster_id)));
  document.getElementById("mAssets").textContent = fmt.n(assets.length);
  document.getElementById("mClusters").textContent = fmt.n(visibleClusters.length);
  document.getElementById("mAnchors").textContent = fmt.n(assets.filter(a => a.is_anchor_record === true).length);
  document.getElementById("mOrgs").textContent = fmt.n(new Set(assets.map(a => a.organization_name).filter(Boolean)).size);
  document.getElementById("mAlloc").textContent = fmt.usd(assets.reduce((sum, a) => sum + Number(a.estimated_annual_allocations_usd || 0), 0));
}

function renderParameters() {
  const summary = state.msa.summary?.[0] || {};
  document.getElementById("parameterCard").innerHTML = `
    <strong>${escapeHtml(state.msa.metro_area_std)}</strong><br>
    Search radius: <strong>${Number(summary.eps_miles || 0).toFixed(2)} miles</strong>
    &nbsp; | &nbsp; Minimum nearby assets: <strong>${fmt.n(summary.min_samples)}</strong><br>
    <span>These settings define how tightly assets must be located to form a DBSCAN cluster. The current view is <strong>${state.clusterView === "anchor" ? "anchor-filtered" : "all DBSCAN clusters"}</strong>.</span>
  `;
}

function renderScorecards() {
  const clusters = getClusters().slice().sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0));
  const wrap = document.getElementById("scorecards");
  if (!clusters.length) {
    wrap.innerHTML = `<div class="scorecard">No clusters available for this view.</div>`;
    return;
  }
  wrap.innerHTML = clusters.map(cluster => {
    const id = Number(cluster.node_id ?? cluster.cluster_id);
    const display = cluster.display_cluster_id ?? id;
    const indicators = distinctiveIndicators(cluster, clusters);
    const active = state.selectedClusterId === id ? " active" : "";
    return `
      <article class="scorecard${active}" data-cluster-id="${id}">
        <div class="score-top"><span class="score-id">Cluster ${display}</span><span>${fmt.usd(cluster.allocations_usd)}</span></div>
        <div class="score-name">${escapeHtml(cluster.top_allocation_org || "Cluster profile")}</div>
        <div class="score-indicators">${indicators.map(i => `<span class="pill">${escapeHtml(i)}</span>`).join("") || `<span class="pill">${escapeHtml(allocationStructure(cluster))}</span>`}</div>
        <div class="score-stats">
          <strong>${fmt.n(cluster.asset_count)}</strong> assets · <strong>${fmt.n(cluster.unique_orgs)}</strong> orgs · <strong>${fmt.n(cluster.anchor_record_count)}</strong> anchors<br>
          Leading org share: <strong>${fmt.pct(cluster.top_org_allocation_share)}</strong><br>
          Top activity: <strong>${escapeHtml(firstProfileLabel(topProfileText(cluster, "activity")))}</strong><br>
          Top technology: <strong>${escapeHtml(firstProfileLabel(topProfileText(cluster, "technology")))}</strong>
        </div>
      </article>
    `;
  }).join("");
  wrap.querySelectorAll(".scorecard").forEach(card => {
    card.addEventListener("click", () => selectCluster(Number(card.dataset.clusterId)));
  });
}

function renderMap() {
  if (!state.map) {
    state.map = L.map("clusterMap", { zoomControl: true, preferCanvas: true });
    L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      attribution: "&copy; OpenStreetMap contributors &copy; CARTO",
      subdomains: "abcd",
      maxZoom: 19,
    }).addTo(state.map);
  }
  state.layers.forEach(layer => layer.remove());
  state.layers = [];
  const assets = visibleAssets();
  const bounds = [];
  const col = clusterColumn();
  assets.forEach(asset => {
    const lat = Number(asset.lat), lon = Number(asset.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    bounds.push([lat, lon]);
    const clustered = Number(asset[col]) >= 0;
    const isAnchor = realAnchor(asset) || asset.asset_subtype === "Military Bases";
    const marker = L.circleMarker([lat, lon], {
      radius: isAnchor ? 7 : clustered ? 4 : 3,
      color: isAnchor ? "#07182c" : assetColor(asset),
      weight: isAnchor ? 1.3 : 0,
      fillColor: assetColor(asset),
      fillOpacity: isAnchor ? .95 : clustered ? .72 : .35,
      opacity: .95,
    }).bindPopup(`
      <strong>${escapeHtml(asset.organization_name || "Unknown")}</strong><br>
      ${escapeHtml(asset.city || "")} ${escapeHtml(asset.state_code || "")}<br>
      ${escapeHtml(asset.asset_type || "")} · ${escapeHtml(asset.asset_subtype || "")}<br>
      Cluster: ${asset[col] ?? -1}<br>
      Allocations: ${fmt.usd(asset.estimated_annual_allocations_usd)}
    `).addTo(state.map);
    state.layers.push(marker);
  });
  getClusters().forEach(cluster => {
    const lat = Number(cluster.lat_centroid), lon = Number(cluster.lon_centroid);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const id = Number(cluster.node_id ?? cluster.cluster_id);
    const circle = L.circle([lat, lon], {
      radius: clusterRadiusMiles(cluster) * 1609.344,
      color: state.selectedClusterId === id ? COLORS.tl : COLORS.boundary,
      weight: state.selectedClusterId === id ? 3 : 2,
      fill: false,
      opacity: .82,
    }).on("click", () => selectCluster(id)).addTo(state.map);
    const label = L.divIcon({ className: "cluster-label", html: `<div style="background:#f0f6ff;color:#07182c;border:1px solid #07182c;padding:2px 6px;font-weight:800;">${cluster.display_cluster_id ?? id}</div>` });
    const labelMarker = L.marker([lat, lon], { icon: label, interactive: false }).addTo(state.map);
    state.layers.push(circle, labelMarker);
  });
  if (bounds.length) state.map.fitBounds(bounds, { padding: [24, 24] });
}

function selectCluster(id) {
  state.selectedClusterId = id;
  renderScorecards();
  renderMap();
  renderProfile();
}

function renderProfile() {
  const panel = document.getElementById("profilePanel");
  const cluster = getClusters().find(c => Number(c.node_id ?? c.cluster_id) === state.selectedClusterId);
  if (!cluster) {
    panel.innerHTML = `<div class="panel-hint">Select a cluster on the map or scorecards to preview its profile.</div>`;
    return;
  }
  const display = cluster.display_cluster_id ?? state.selectedClusterId;
  const assets = state.msa.assets
    .filter(a => Number(a[clusterColumn()]) === state.selectedClusterId)
    .sort((a, b) => Number(b.estimated_annual_allocations_usd || 0) - Number(a.estimated_annual_allocations_usd || 0))
    .slice(0, 5);
  const techFirms = state.msa.assets
    .filter(a => Number(a[clusterColumn()]) === state.selectedClusterId && a.innovation_firm_group)
    .slice(0, 8);
  panel.innerHTML = `
    <div class="profile-title">Cluster ${display}</div>
    <div class="profile-row"><span>Assets</span><strong>${fmt.n(cluster.asset_count)}</strong></div>
    <div class="profile-row"><span>Organizations</span><strong>${fmt.n(cluster.unique_orgs)}</strong></div>
    <div class="profile-row"><span>Allocations</span><strong>${fmt.usd(cluster.allocations_usd)}</strong></div>
    <div class="profile-row"><span>Anchors</span><strong>${fmt.n(cluster.anchor_record_count)}</strong></div>
    <div class="profile-row"><span>Structure</span><strong>${allocationStructure(cluster)}</strong></div>
    <div class="profile-row"><span>Top activity</span><strong>${escapeHtml(firstProfileLabel(topProfileText(cluster, "activity")))}</strong></div>
    <div class="profile-row"><span>Top technology</span><strong>${escapeHtml(firstProfileLabel(topProfileText(cluster, "technology")))}</strong></div>
    <h3 class="block-title">Top Assets</h3>
    ${assets.map(a => `<div class="profile-row"><span>${escapeHtml(a.asset_subtype || a.asset_type || "Asset")}</span><strong>${escapeHtml(a.organization_name || "Unknown")}<br>${fmt.usd(a.estimated_annual_allocations_usd)}</strong></div>`).join("")}
    <h3 class="block-title">Technology-Oriented Firms</h3>
    ${techFirms.length ? techFirms.map(a => `<div class="profile-row"><span>${escapeHtml(a.innovation_firm_group)}</span><strong>${escapeHtml(a.organization_name || "Unknown")}</strong></div>`).join("") : `<p style="color:var(--tm)">No technology-oriented firm group available in this cluster.</p>`}
  `;
}

function renderTable() {
  const panel = document.getElementById("tablePanel");
  const clusters = getClusters().slice().sort((a, b) => Number(b.allocations_usd || 0) - Number(a.allocations_usd || 0));
  if (state.currentTab === "clusters") {
    panel.innerHTML = tableHtml(
      ["Cluster", "Assets", "Organizations", "Anchors", "Allocations", "Structure", "Top Organization", "Leader Share"],
      clusters.map(c => [
        c.display_cluster_id ?? c.node_id,
        fmt.n(c.asset_count),
        fmt.n(c.unique_orgs),
        fmt.n(c.anchor_record_count),
        fmt.usd(c.allocations_usd),
        allocationStructure(c),
        c.top_allocation_org || "—",
        fmt.pct(c.top_org_allocation_share),
      ]),
    );
  } else if (state.currentTab === "assets") {
    const col = clusterColumn();
    const rows = visibleAssets()
      .filter(a => Number(a[col]) >= 0)
      .sort((a, b) => Number(b.estimated_annual_allocations_usd || 0) - Number(a.estimated_annual_allocations_usd || 0))
      .slice(0, 100);
    panel.innerHTML = tableHtml(
      ["Organization", "Cluster", "City", "Type", "Technology Firm Group", "Activity", "Technology", "Allocations"],
      rows.map(a => [a.organization_name, a[col], a.city, a.asset_subtype, a.innovation_firm_group || "—", a.activity || "—", a.technology || "—", fmt.usd(a.estimated_annual_allocations_usd)]),
    );
  } else {
    const kind = state.currentTab === "tech" ? "technology" : "activity";
    const viewName = state.clusterView === "anchor" ? "Anchor-filtered clusters" : "All DBSCAN clusters";
    const profiles = (state.msa.award_profiles?.[kind] || []).filter(p => p.cluster_view === viewName);
    const topField = kind === "technology" ? "top_award_technologies" : "top_award_activities";
    const shareField = kind === "technology" ? "technology_coded_allocation_share" : "activity_coded_allocation_share";
    panel.innerHTML = tableHtml(
      ["Cluster", "Awards", "Award Allocations", "Coded Share", kind === "technology" ? "Top Technologies" : "Top Activities"],
      profiles.map(p => [p.display_cluster_id ?? p.dbscan_node_id, fmt.n(p.award_count), fmt.usd(p.total_award_allocations_usd), fmt.pct(p[shareField]), p[topField] || "—"]),
    );
  }
}

function tableHtml(headers, rows) {
  return `<table><thead><tr>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map((cell, idx) => `<td class="${idx > 0 && idx < 4 ? "num" : ""}">${escapeHtml(cell ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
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
  document.querySelectorAll(".seg").forEach(button => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".seg").forEach(b => b.classList.remove("active"));
      button.classList.add("active");
      state.clusterView = button.dataset.view;
      state.selectedClusterId = null;
      renderAll();
    });
  });
  document.getElementById("showNoise").addEventListener("change", renderAll);
  document.querySelectorAll(".tab").forEach(button => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach(b => b.classList.remove("active"));
      button.classList.add("active");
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
  document.body.insertAdjacentHTML("afterbegin", `<div style="padding:16px;background:#e8655a;color:white">${escapeHtml(error.message)}</div>`);
});
