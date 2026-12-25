-- 002 wrote the travel-month pattern as '^\\d{4}-...'. With standard_conforming_strings on (the
-- PostgreSQL default) that regex needs a literal backslash, so every month-only request failed the
-- CHECK. Replace the unnamed constraint with a named one that uses a plain digit class.
DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    WHERE con.conrelid = 'marketplace_requests'::regclass
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%travel_month%'
  LOOP
    EXECUTE format('ALTER TABLE marketplace_requests DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE marketplace_requests ADD CONSTRAINT marketplace_requests_travel_dates_check CHECK (
  (travel_start_date IS NOT NULL AND travel_end_date IS NOT NULL AND travel_month IS NULL AND travel_end_date > travel_start_date)
  OR (travel_start_date IS NULL AND travel_end_date IS NULL AND travel_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
