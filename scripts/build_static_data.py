from __future__ import annotations

import json
import math
import re
from pathlib import Path

import numpy as np
import pandas as pd


ROOT = Path(__file__).resolve().parents[2]
SITE_DIR = ROOT / "static_cluster_site"
DATA_DIR = SITE_DIR / "data"
MSA_DIR = DATA_DIR / "msa"

WORKBOOK = ROOT / "outputs" / "national_msa_anchor_nodes" / "cluster_results.xlsx"
TECH_PROFILE = ROOT / "outputs" / "national_msa_anchor_nodes" / "national_cluster_award_technology_profile.csv"
ACTIVITY_PROFILE = ROOT / "outputs" / "national_msa_anchor_nodes" / "national_cluster_award_activity_profile.csv"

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


def records(df: pd.DataFrame, columns: list[str]) -> list[dict]:
    cols = [col for col in columns if col in df.columns]
    clean = df[cols].replace({np.nan: None})
    return [
        {key: clean_value(value) for key, value in row.items()}
        for row in clean.to_dict(orient="records")
    ]


def coerce_numeric(df: pd.DataFrame, columns: list[str]) -> pd.DataFrame:
    for col in columns:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce")
    return df


def main() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    MSA_DIR.mkdir(parents=True, exist_ok=True)

    assets = pd.read_excel(WORKBOOK, sheet_name="Assets with Clusters")
    all_clusters = pd.read_excel(WORKBOOK, sheet_name="All Clusters")
    anchored_clusters = pd.read_excel(WORKBOOK, sheet_name="Anchored Clusters")
    summary = pd.read_excel(WORKBOOK, sheet_name="Summary per MSA")

    tech = pd.read_csv(TECH_PROFILE) if TECH_PROFILE.exists() else pd.DataFrame()
    activity = pd.read_csv(ACTIVITY_PROFILE) if ACTIVITY_PROFILE.exists() else pd.DataFrame()

    assets = coerce_numeric(
        assets,
        [
            "lat",
            "lon",
            "dbscan_all_cluster_id",
            "dbscan_anchor_filtered_cluster_id",
            "estimated_annual_allocations_usd",
        ],
    )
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
            ],
        )
    if not tech.empty:
        coerce_numeric(tech, ["dbscan_node_id", "display_cluster_id", "asset_count", "award_count", "total_award_allocations_usd", "technology_coded_allocation_share"])
    if not activity.empty:
        coerce_numeric(activity, ["dbscan_node_id", "display_cluster_id", "asset_count", "award_count", "total_award_allocations_usd", "activity_coded_allocation_share"])

    manifest_rows = []
    for msa_name, msa_assets in assets.groupby("metro_area_std", sort=True):
        slug = slugify(msa_name)
        msa_summary = summary.loc[summary["metro_area_std"].eq(msa_name)].copy()
        msa_all_clusters = all_clusters.loc[all_clusters["metro_area_std"].eq(msa_name)].copy()
        msa_anchor_clusters = anchored_clusters.loc[anchored_clusters["metro_area_std"].eq(msa_name)].copy()
        msa_tech = tech.loc[tech["metro_area_std"].eq(msa_name)].copy() if not tech.empty else pd.DataFrame()
        msa_activity = activity.loc[activity["metro_area_std"].eq(msa_name)].copy() if not activity.empty else pd.DataFrame()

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
            },
        }
        (MSA_DIR / f"{slug}.json").write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")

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
            }
        )

    manifest = {
        "generated_from": str(WORKBOOK.relative_to(ROOT)),
        "metro_count": len(manifest_rows),
        "metros": manifest_rows,
    }
    (DATA_DIR / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {len(manifest_rows):,} metro files to {MSA_DIR}")


if __name__ == "__main__":
    main()
