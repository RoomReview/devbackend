-- Public DigitalOcean dev snapshot. Only apply to the local QA database.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'roomreview_qa' THEN RAISE EXCEPTION 'Expected roomreview_qa'; END IF;
END $$;

INSERT INTO boroughs (borough_id, name, slug, description, image, latitude, longitude, metrics, updated_at)
VALUES
  ('qa-camden', 'Camden', 'camden', 'A vibrant inner London borough famous for its markets, music scene, and world-class academic institutions.', 'https://images.unsplash.com/photo-1500530855697-b586d89ba3ee?q=80&w=400&auto=format&fit=crop', 51.5517, -0.1588, '{"crimeScore":73,"affordabilityScore":58,"amenitiesScore":81,"healthScore":72,"educationScore":78}'::jsonb, now()),
  ('qa-westminster', 'Westminster', 'westminster', 'The political and cultural heart of London, home to Parliament, Buckingham Palace, and the West End theatre district.', 'https://images.unsplash.com/photo-1513635269975-59663e0ac1ad?q=80&w=400&auto=format&fit=crop', 51.4975, -0.1357, '{"trend":"4.8%","zones":"Zone 1","rating":4.8,"avgRent":"£3,100","reviewCount":22}'::jsonb, now())
ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
  image = EXCLUDED.image, latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude,
  metrics = EXCLUDED.metrics, updated_at = now();

INSERT INTO postcodes (postcode_id, code, outcode, incode, latitude, longitude, image_url, borough_id, metrics, updated_at)
VALUES
  ('qa-nw1-2db', 'NW1 2DB', 'NW1', '2DB', 51.529987, -0.126989, NULL, (SELECT borough_id FROM boroughs WHERE slug = 'camden'), '{}'::jsonb, now()),
  ('qa-nw1-6xe', 'NW1 6XE', 'NW1', '6XE', 51.52366, -0.158516, NULL, (SELECT borough_id FROM boroughs WHERE slug = 'westminster'), '{}'::jsonb, now())
ON CONFLICT (code) DO UPDATE SET outcode = EXCLUDED.outcode, incode = EXCLUDED.incode,
  latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, image_url = EXCLUDED.image_url,
  borough_id = EXCLUDED.borough_id, metrics = EXCLUDED.metrics, updated_at = now();

-- Search and postcode listings use these values directly from the database.
INSERT INTO district_table (borough_name, district_code, _built_at)
SELECT fixture.borough_name, fixture.district_code, now()
FROM (VALUES ('Camden', 'E09000007'), ('Westminster', 'E09000033')) AS fixture(borough_name, district_code)
WHERE NOT EXISTS (SELECT FROM district_table WHERE district_code = fixture.district_code);

INSERT INTO housing_price_quarterly (borough_name, year, quarter, quarter_label, avg_price, yoy_growth_pct)
SELECT 'Camden', 2026, 1, '2026Q1', 776814, -9.46
WHERE NOT EXISTS (SELECT FROM housing_price_quarterly WHERE borough_name = 'Camden' AND year = 2026 AND quarter = 1);

INSERT INTO police_police (borough_name, year, total_crimes_per_1000, lon_avg_total_crimes_per_1000)
SELECT fixture.borough_name, 2026, fixture.crime_rate, 137.53732711691327
FROM (VALUES ('Camden', 164.1957925809605), ('Westminster', 297.5527152785958)) AS fixture(borough_name, crime_rate)
WHERE NOT EXISTS (SELECT FROM police_police WHERE borough_name = fixture.borough_name AND year = 2026);

COMMIT;
