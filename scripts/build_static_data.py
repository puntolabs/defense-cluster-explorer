"""Build the dashboard data (data/manifest.json, data/msa/*.json) from a clustering run.

    python scripts/build_static_data.py                                            # Line 3 (default)
    CLUSTER_OUTPUT_DIR=national_msa_anchor_nodes python scripts/build_static_data.py   # v1 (May run)

CLUSTER_ANALYSIS_DIR points at the analysis repo (default: ../cluster_defense_punto). CLUSTER_OUTPUT_DIR is the run's
folder inside its outputs/ (or a full path). Run scripts/preprocess_award_profiles.py on the same folder first.
"""
from __future__ import annotations

import json
import shutil
import unicodedata
import math
import re
import os
from pathlib import Path

import numpy as np
import pandas as pd


# The site is this repo (Clustering/defense-cluster-explorer).
SITE_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = SITE_DIR / "data"
MSA_DIR = DATA_DIR / "msa"
BLOCKS_DIR = DATA_DIR / "blocks"   # No longer written (the jobs map fills whole clusters); removed on rebuild.

# The clustering analysis lives in Clustering/cluster_defense_punto.
# Set CLUSTER_ANALYSIS_DIR to read from somewhere else.
ROOT = Path(
    os.environ.get("CLUSTER_ANALYSIS_DIR", Path(__file__).resolve().parents[2] / "cluster_defense_punto")
).resolve()

_run = os.environ.get("CLUSTER_OUTPUT_DIR", "national_msa_clusters_line3")
RUN_DIR = Path(_run) if Path(_run).is_absolute() else ROOT / "outputs" / _run
WORKBOOK = RUN_DIR / "cluster_results.xlsx"
TECH_PROFILE = RUN_DIR / "national_cluster_award_technology_profile.csv"
ACTIVITY_PROFILE = RUN_DIR / "national_cluster_award_activity_profile.csv"
SECTOR_PROFILE = RUN_DIR / "national_cluster_award_sector_profile.csv"   # DoD + NASA awards only

# Metros shown: the Census metropolitan statistical areas (LSAD M1 in the 2023 CBSA file), the same set as
# The National Security Economy dashboard (391 with assets). Micropolitan areas are left out.
# METRO_SCOPE=all keeps every metro in the run.
METRO_SCOPE = os.environ.get("METRO_SCOPE", "metropolitan")
CBSA_FILE = ROOT / "data" / "external" / "cbsa" / "cb_2023_us_cbsa_500k.zip"
CBSA_NAME_ALIASES = {"Louisville/Jefferson County, KY-IN": "Louisville-Jefferson County, KY-IN"}

ANCHOR_TYPE_ORDER = ["Federal research center", "Government installation", "Research university", "Major contractor"]

ASSET_COLUMNS = [
    "metro_area_std",
    "dbscan_all_cluster_id",
    "dbscan_anchor_filtered_cluster_id",
    "organization_name",
    "city",
    "state_code",
    "lat",
    "lon",
    "asset_type",
    "asset_subtype",
    "org_type_final",
    "anchor_type",
    "is_anchor_record",
    "innovation_firm_group",
    "technology",
    "activity",
    "defense_sector",
    "estimated_annual_allocations_usd",
    # Line 3
    "usd_dod",
    "usd_doe",
    "usd_nasa",
    "cross_agency_anchor",
    "talent_layer",
    "carnegie_research",
    "departments_label",
    "plant_replacement_value_usd",
    "no_award_data",
]

CLUSTER_COLUMNS = [
    "metro_area_std",
    "node_id",
    "cluster_id",
    "display_cluster_id",
    "asset_count",
    "unique_orgs",
    "anchor_record_count",
    "anchor_types",
    "allocations_usd",
    "lat_centroid",
    "lon_centroid",
    "eps_miles",
    "min_samples",
    "parameter_source",
    "allocation_hhi",
    "allocation_normalized_hhi",
    "effective_allocation_org_count",
    "top_allocation_org",
    "top_org_allocation_share",
    "top_3_org_allocation_share",
    "top_5_org_allocation_share",
    # Line 3: department split, anchors by type, tags, lead sector, jobs
    "usd_dod",
    "usd_doe",
    "usd_nasa",
    "share_dod",
    "share_doe",
    "share_nasa",
    "multi_agency_cluster",
    "contractor_anchor_count",
    "university_anchor_count",
    "research_center_anchor_count",
    "installation_anchor_count",
    "cross_agency_anchor_count",
    "talent_asset_count",
    "lead_sector",
    "lead_sector_share",
    "sector_profile",
    "jobs_2014",
    "jobs_2019",
    "jobs_latest",
    "jobs_latest_year",
    "footprint_sq_miles",
    "jobs_change_2019_latest",
    "jobs_change_2014_latest",
    "jobs_growth_2019_latest",
    "jobs_growth_2014_latest",
    "jobs_growth_vs_metro_2019_latest",
    "jobs_growth_vs_metro_2014_latest",
    "share_of_metro_jobs",
    "fastest_growing_cluster",
]

PROFILE_COLUMNS = [
    "metro_area_std",
    "cluster_view",
    "dbscan_node_id",
    "display_cluster_id",
    "asset_count",
    "award_count",
    "total_award_allocations_usd",
    "technology_coded_allocation_share",
    "activity_coded_allocation_share",
    "top_award_technologies",
    "top_award_activities",
    "sector_base_allocations_usd",
    "sector_coded_allocation_share",
    "top_award_sectors",
]


def slugify(value: str) -> str:
    value = str(value).strip().lower()
    value = re.sub(r"[^a-z0-9]+", "_", value)
    return value.strip("_") or "msa"


def clean_value(value):
    if pd.isna(value):
        return None
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating, float)):
        if math.isnan(float(value)):
            return None
        return float(value)
    if isinstance(value, (np.bool_, bool)):
        return bool(value)
    return value


OPTIONAL_FLAGS = {"no_award_data"}


def records(df: pd.DataFrame, columns: list[str]) -> list[dict]:
    cols = [col for col in columns if col in df.columns]
    clean = df[cols].replace({np.nan: None})
    # Optional flags (no_award_data) are written only where set, to keep the metro files small.
    return [
        {key: clean_value(value) for key, value in row.items() if not (key in OPTIONAL_FLAGS and value is None)}
        for row in clean.to_dict(orient="records")
    ]


def coerce_numeric(df: pd.DataFrame, columns: list[str]) -> pd.DataFrame:
    for col in columns:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce")
    return df


def ascii_name(value: str) -> str:
    return unicodedata.normalize("NFKD", str(value)).encode("ascii", "ignore").decode()


def metropolitan_names() -> set[str] | None:
    """Census metropolitan area names, spelled as in the asset file (accents dropped, Louisville alias)."""
    if METRO_SCOPE == "all":
        return None
    if not CBSA_FILE.exists():
        print(f"Warning: {CBSA_FILE} not found; showing every metro.")
        return None
    import geopandas as gpd
    cbsa = gpd.read_file(f"zip://{CBSA_FILE}", ignore_geometry=True)
    names = cbsa.loc[cbsa["LSAD"].eq("M1"), "NAME"]
    return {ascii_name(CBSA_NAME_ALIASES.get(n, n)) for n in names}


def first(df: pd.DataFrame, col: str):
    if col not in df.columns or df.empty:
        return None
    return clean_value(df[col].iloc[0])


def main() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    MSA_DIR.mkdir(parents=True, exist_ok=True)
    # Start clean, so metros or maps of an earlier run do not linger.
    for old in MSA_DIR.glob("*.json"):
        old.unlink()
    if BLOCKS_DIR.exists():
        shutil.rmtree(BLOCKS_DIR)

    assets = pd.read_excel(WORKBOOK, sheet_name="Assets with Clusters")
    all_clusters = pd.read_excel(WORKBOOK, sheet_name="All Clusters")
    anchored_clusters = pd.read_excel(WORKBOOK, sheet_name="Anchored Clusters")
    summary = pd.read_excel(WORKBOOK, sheet_name="Summary per MSA")

    tech = pd.read_csv(TECH_PROFILE) if TECH_PROFILE.exists() else pd.DataFrame()
    activity = pd.read_csv(ACTIVITY_PROFILE) if ACTIVITY_PROFILE.exists() else pd.DataFrame()
    sector = pd.read_csv(SECTOR_PROFILE) if SECTOR_PROFILE.exists() else pd.DataFrame()

    assets = coerce_numeric(
        assets,
        [
            "lat",
            "lon",
            "dbscan_all_cluster_id",
            "dbscan_anchor_filtered_cluster_id",
            "estimated_annual_allocations_usd",
            "usd_dod",
            "usd_doe",
            "usd_nasa",
            "plant_replacement_value_usd",
        ],
    )
    line3 = "usd_dod" in assets.columns
    # Assets added from manual or official lists (labs, bases, ports, airports, power plants) carry no USAspending award
    # data, so their $0 is "not valued", not "zero dollars". The dashboard shows them as "—" with a note.
    # Manual centers that absorbed an operator's USAspending dollars (same-site merge) keep their value.
    if "database" in assets.columns:
        no_data = assets["database"].ne("USASpending") & pd.to_numeric(assets["estimated_annual_allocations_usd"], errors="coerce").fillna(0).eq(0)
        assets["no_award_data"] = no_data.map({True: True, False: None})
    assets = assets.loc[assets["lat"].notna() & assets["lon"].notna()].copy()
    for cluster_df in [all_clusters, anchored_clusters]:
        coerce_numeric(
            cluster_df,
            [
                "node_id",
                "cluster_id",
                "display_cluster_id",
                "asset_count",
                "unique_orgs",
                "anchor_record_count",
                "allocations_usd",
                "lat_centroid",
                "lon_centroid",
                "eps_miles",
                "min_samples",
                "allocation_hhi",
                "top_org_allocation_share",
                "usd_dod",
                "usd_doe",
                "usd_nasa",
                "jobs_2014",
                "jobs_2019",
                "jobs_latest",
                "jobs_latest_year",
            ],
        )
    if not tech.empty:
        coerce_numeric(tech, ["dbscan_node_id", "display_cluster_id", "asset_count", "award_count", "total_award_allocations_usd", "technology_coded_allocation_share"])
    if not activity.empty:
        coerce_numeric(activity, ["dbscan_node_id", "display_cluster_id", "asset_count", "award_count", "total_award_allocations_usd", "activity_coded_allocation_share"])
    if not sector.empty:
        coerce_numeric(sector, ["dbscan_node_id", "display_cluster_id", "asset_count", "award_count", "total_award_allocations_usd", "sector_base_allocations_usd", "sector_coded_allocation_share"])

    metros = metropolitan_names()
    if metros is not None:
        before = assets["metro_area_std"].nunique()
        assets = assets.loc[assets["metro_area_std"].map(ascii_name).isin(metros)].copy()
        print(f"Metropolitan areas only: {assets['metro_area_std'].nunique():,} of {before:,} metros "
              f"({len(metros):,} Census metropolitan areas)")

    manifest_rows = []
    for msa_name, msa_assets in assets.groupby("metro_area_std", sort=True):
        slug = slugify(msa_name)
        msa_summary = summary.loc[summary["metro_area_std"].eq(msa_name)].copy()
        msa_all_clusters = all_clusters.loc[all_clusters["metro_area_std"].eq(msa_name)].copy()
        msa_anchor_clusters = anchored_clusters.loc[anchored_clusters["metro_area_std"].eq(msa_name)].copy()
        msa_tech = tech.loc[tech["metro_area_std"].eq(msa_name)].copy() if not tech.empty else pd.DataFrame()
        msa_activity = activity.loc[activity["metro_area_std"].eq(msa_name)].copy() if not activity.empty else pd.DataFrame()
        msa_sector = sector.loc[sector["metro_area_std"].eq(msa_name)].copy() if not sector.empty else pd.DataFrame()

        total_allocations = float(pd.to_numeric(msa_assets["estimated_annual_allocations_usd"], errors="coerce").fillna(0).sum())
        payload = {
            "metro_area_std": msa_name,
            "slug": slug,
            "summary": records(msa_summary, list(msa_summary.columns)),
            "assets": records(msa_assets, ASSET_COLUMNS),
            "clusters": {
                "all": records(msa_all_clusters, CLUSTER_COLUMNS),
                "anchor": records(msa_anchor_clusters, CLUSTER_COLUMNS),
            },
            "award_profiles": {
                "technology": records(msa_tech, PROFILE_COLUMNS),
                "activity": records(msa_activity, PROFILE_COLUMNS),
                "sector": records(msa_sector, PROFILE_COLUMNS),
            },
        }
        (MSA_DIR / f"{slug}.json").write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")

        usd = lambda col: float(pd.to_numeric(msa_assets[col], errors="coerce").fillna(0).sum()) if col in msa_assets.columns else None

        manifest_rows.append(
            {
                "metro_area_std": msa_name,
                "slug": slug,
                "asset_count": int(len(msa_assets)),
                "organization_count": int(msa_assets["organization_name"].nunique()),
                "anchor_count": int(msa_assets["is_anchor_record"].fillna(False).astype(bool).sum()),
                "allocations_usd": total_allocations,
                "anchor_filtered_cluster_count": int(len(msa_anchor_clusters)),
                "all_cluster_count": int(len(msa_all_clusters)),
                "lat": float(msa_assets["lat"].mean()),
                "lon": float(msa_assets["lon"].mean()),
                "usd_dod": usd("usd_dod"),
                "usd_doe": usd("usd_doe"),
                "usd_nasa": usd("usd_nasa"),
                "anchor_filtered_jobs_latest": first(msa_summary, "anchor_filtered_jobs_latest"),
                "anchor_filtered_share_of_metro_jobs": first(msa_summary, "anchor_filtered_share_of_metro_jobs"),
                "metro_jobs_latest_year": first(msa_summary, "metro_jobs_latest_year"),
            }
        )

    manifest = {
        "generated_from": str(WORKBOOK.relative_to(ROOT)) if WORKBOOK.is_relative_to(ROOT) else str(WORKBOOK),
        # The app switches labels and panels on this: "line3" (DoD + DOE + NASA, new anchors, jobs) or "v1".
        "data_version": "line3" if line3 else "v1",
        "metro_scope": "Census metropolitan statistical areas" if metros is not None else "all metros",
        "allocations_label": "DoD, DOE and NASA allocations" if line3 else "Estimated annual allocations",
        "anchor_types": ANCHOR_TYPE_ORDER if line3 else ["Big 5 Firm", "DoD Lab", "University / College"],
        "metro_count": len(manifest_rows),
        "metros": manifest_rows,
    }
    (DATA_DIR / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {len(manifest_rows):,} metro files to {MSA_DIR}")


if __name__ == "__main__":
    main()
