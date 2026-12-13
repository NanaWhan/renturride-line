-- Demo fleet for RentUrRide Line. Safe to run more than once.
-- The owner phone is never stored in this repo: pass it when you run the script.
--   psql "$DATABASE_URL" -v owner_phone=+233XXXXXXXXX -f scripts/seed-demo.sql
-- Apply the backend's voice migration (AddVoiceLine) first.

\set ON_ERROR_STOP on

\if :{?owner_phone}
\else
  DO $$ BEGIN RAISE EXCEPTION 'owner_phone is required: psql ... -v owner_phone=+233XXXXXXXXX -f scripts/seed-demo.sql'; END $$;
\endif

SELECT :'owner_phone' ~ '^\+[1-9][0-9]{7,14}$' AS phone_ok \gset
\if :phone_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'owner_phone must be E.164, for example +233244000000'; END $$;
\endif

BEGIN;

INSERT INTO rental_companies (id, company_name, email, phone, city, country, status, created_at, updated_at, onboarded_at)
VALUES ('dee0f1ee-0000-4000-8000-000000000001'::uuid, 'RentUrRide Demo Fleet', 'demo-fleet@example.com', :'owner_phone',
        'Accra', 'Ghana', 'active', now() AT TIME ZONE 'utc', now() AT TIME ZONE 'utc', now() AT TIME ZONE 'utc')
ON CONFLICT (id) DO UPDATE SET phone = EXCLUDED.phone, status = 'active', updated_at = EXCLUDED.updated_at;

INSERT INTO vehicles (id, company_id, make, model, year, color, license_plate, transmission, fuel_type, seats, daily_rate,
                      status, location, description, created_at, updated_at)
SELECT v.id::uuid, 'dee0f1ee-0000-4000-8000-000000000001'::uuid, v.make, v.model, v.year, v.color, v.plate,
       v.transmission::vehicle_transmission, v.fuel::vehicle_fuel_type, v.seats, v.rate, 'available', v.location,
       'Demo listing for the RentUrRide Line hackathon entry.', now() AT TIME ZONE 'utc', now() AT TIME ZONE 'utc'
FROM (VALUES
  ('dee0f1ee-0000-4000-8000-000000000101', 'Toyota',   'Corolla', 2019, 'Silver', 'DEMO-101', 'automatic', 'petrol', 5, 450.00, 'East Legon'),
  ('dee0f1ee-0000-4000-8000-000000000102', 'Hyundai',  'Elantra', 2020, 'White',  'DEMO-102', 'automatic', 'petrol', 5, 520.00, 'East Legon'),
  ('dee0f1ee-0000-4000-8000-000000000103', 'Toyota',   'RAV4',    2021, 'Black',  'DEMO-103', 'automatic', 'petrol', 5, 900.00, 'Airport Residential'),
  ('dee0f1ee-0000-4000-8000-000000000104', 'Kia',      'Rio',     2018, 'Red',    'DEMO-104', 'manual',    'petrol', 5, 300.00, 'Tema'),
  ('dee0f1ee-0000-4000-8000-000000000105', 'Honda',    'Civic',   2019, 'Blue',   'DEMO-105', 'manual',    'petrol', 5, 380.00, 'Osu'),
  ('dee0f1ee-0000-4000-8000-000000000106', 'Mitsubishi', 'L200',  2020, 'Grey',   'DEMO-106', 'manual',    'diesel', 5, 750.00, 'Tema'),
  ('dee0f1ee-0000-4000-8000-000000000107', 'Honda',    'Civic',   2021, 'White',  'DEMO-107', 'automatic', 'petrol', 5, 480.00, 'East Legon'),
  ('dee0f1ee-0000-4000-8000-000000000108', 'Toyota',   'Camry',   2021, 'Grey',   'DEMO-108', 'automatic', 'petrol', 5, 620.00, 'Airport Residential'),
  ('dee0f1ee-0000-4000-8000-000000000109', 'Toyota',   'Land Cruiser Prado', 2022, 'Black', 'DEMO-109', 'automatic', 'diesel', 7, 1350.00, 'Airport Residential'),
  ('dee0f1ee-0000-4000-8000-000000000110', 'Hyundai',  'Tucson',  2022, 'Blue',   'DEMO-110', 'automatic', 'petrol', 5, 780.00, 'Osu')
) AS v(id, make, model, year, color, plate, transmission, fuel, seats, rate, location)
ON CONFLICT (id) DO NOTHING;

COMMIT;

SELECT v.make || ' ' || v.model || ' ' || v.year AS car, v.transmission, v.daily_rate, v.location
FROM vehicles v
WHERE v.company_id = 'dee0f1ee-0000-4000-8000-000000000001'::uuid
ORDER BY v.daily_rate;
