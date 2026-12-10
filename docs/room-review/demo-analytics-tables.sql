-- Local schema used by the QA backend before the demo API adds the captured chart responses.

CREATE TABLE IF NOT EXISTS district_table (
  borough_name text, district_code text, _built_at timestamp
);
CREATE TABLE IF NOT EXISTS education_london (
  borough_name text, year integer, total_school_count integer, education_rank integer,
  gcse_attainment_8 numeric, ks2_expectedstandard_read_write_maths numeric, ofsted_goodand_outstanding numeric
);
CREATE TABLE IF NOT EXISTS housing_price_quarterly (
  borough_name text, year integer, quarter integer, quarter_label text, avg_price numeric, yoy_growth_pct numeric
);
CREATE TABLE IF NOT EXISTS housing_stock_annual (
  borough_name text, year integer, total_dwellings integer, net_additions integer, affordable_starts integer,
  affordable_completions integer, affordable_financial_year text, band_d numeric,
  rank_total_dwellings integer, rank_net_additions integer, rank_band_d_lowest integer
);
CREATE TABLE IF NOT EXISTS police_police (
  borough_name text, year integer, total_crimes_per_1000 numeric, total_crimes_annualised integer,
  safety_rank_total_crimes_per_1000 integer, lon_avg_total_crimes_per_1000 numeric
);
CREATE TABLE IF NOT EXISTS rent_quarterly (
  borough_name text, year integer, quarter integer, rent_all numeric
);
CREATE TABLE IF NOT EXISTS postcode_lsoa_allocations (
  postcode text, lsoa_code text, allocation_weight numeric, is_primary boolean
);
CREATE TABLE IF NOT EXISTS lsoa_demographics (lsoa21cd text);
CREATE TABLE IF NOT EXISTS lsoa_map_bounds (
  lsoa_code text, filename text, map_version text, image_width_px integer, image_height_px integer,
  min_lon double precision, max_lon double precision, min_lat double precision, max_lat double precision
);
CREATE TABLE IF NOT EXISTS gold_lsoa_nearby_buses (
  lsoa_code text, rank integer, route_short_name text, destination_label text,
  agency_name text, is_night boolean, trips_in_area integer, nearest_stop_name text, nearest_stop_m numeric
);
CREATE TABLE IF NOT EXISTS gold_lsoa_nearby_station (
  lsoa_code text, station_name text, distance_m numeric, walk_minutes_est numeric
);
