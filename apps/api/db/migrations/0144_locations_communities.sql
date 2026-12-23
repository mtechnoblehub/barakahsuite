-- 0144_locations_communities.sql
-- Businesses and partners are placed by State and Local Government Area, for cluster-based financing
-- and for partner communities: one community per LGA, which a partner joins by the LGA they choose.

-- 1. The State names already typed in by hand, brought to the exact names the app now offers -----------
CREATE TEMP TABLE ng_state_names (typed TEXT PRIMARY KEY, name TEXT NOT NULL) ON COMMIT DROP;
INSERT INTO ng_state_names VALUES
    ('abia', 'Abia'),
    ('adamawa', 'Adamawa'),
    ('akwa ibom', 'Akwa Ibom'),
    ('anambra', 'Anambra'),
    ('bauchi', 'Bauchi'),
    ('bayelsa', 'Bayelsa'),
    ('benue', 'Benue'),
    ('borno', 'Borno'),
    ('cross river', 'Cross River'),
    ('delta', 'Delta'),
    ('ebonyi', 'Ebonyi'),
    ('edo', 'Edo'),
    ('ekiti', 'Ekiti'),
    ('enugu', 'Enugu'),
    ('federal capital territory', 'Federal Capital Territory'),
    ('gombe', 'Gombe'),
    ('imo', 'Imo'),
    ('jigawa', 'Jigawa'),
    ('kaduna', 'Kaduna'),
    ('kano', 'Kano'),
    ('katsina', 'Katsina'),
    ('kebbi', 'Kebbi'),
    ('kogi', 'Kogi'),
    ('kwara', 'Kwara'),
    ('lagos', 'Lagos'),
    ('nasarawa', 'Nasarawa'),
    ('niger', 'Niger'),
    ('ogun', 'Ogun'),
    ('ondo', 'Ondo'),
    ('osun', 'Osun'),
    ('oyo', 'Oyo'),
    ('plateau', 'Plateau'),
    ('rivers', 'Rivers'),
    ('sokoto', 'Sokoto'),
    ('taraba', 'Taraba'),
    ('yobe', 'Yobe'),
    ('zamfara', 'Zamfara'),
    ('fct', 'Federal Capital Territory'),
    ('abuja', 'Federal Capital Territory'),
    ('fct abuja', 'Federal Capital Territory'),
    ('fct, abuja', 'Federal Capital Territory'),
    ('abuja fct', 'Federal Capital Territory'),
    ('akwa-ibom', 'Akwa Ibom'),
    ('cross-river', 'Cross River'),
    ('nassarawa', 'Nasarawa');

-- 2. Businesses -----------------------------------------------------------------------------------
ALTER TABLE tenants ADD COLUMN lga TEXT;
UPDATE tenants t SET state = n.name
  FROM ng_state_names n
 WHERE lower(btrim(regexp_replace(t.state, '\s+state$', '', 'i'))) = n.typed AND t.state <> n.name;
CREATE INDEX tenants_location_idx ON tenants (state, lga);
GRANT UPDATE (lga) ON tenants TO barakah_app;

-- 3. Partner communities --------------------------------------------------------------------------
CREATE TABLE partner_communities (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  state           TEXT        NOT NULL,
  lga             TEXT        NOT NULL,
  name            TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  description     TEXT        CHECK (description IS NULL OR char_length(description) <= 1000),
  lead_partner_id UUID        REFERENCES platform_agents(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (state, lga)
);
GRANT SELECT, INSERT, UPDATE ON partner_communities TO barakah_platform;

ALTER TABLE platform_agents
  ADD COLUMN location_lga TEXT,
  ADD COLUMN community_id UUID REFERENCES partner_communities(id);
CREATE INDEX platform_agents_community_idx ON platform_agents (community_id);
UPDATE platform_agents a SET location_state = n.name
  FROM ng_state_names n
 WHERE lower(btrim(regexp_replace(a.location_state, '\s+state$', '', 'i'))) = n.typed
   AND a.location_state <> n.name;

-- A partner belongs to the community of their LGA: set here, so every way of changing the location keeps it.
CREATE FUNCTION partner_join_community() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid UUID;
BEGIN
  IF NEW.location_state IS NULL OR NEW.location_lga IS NULL THEN
    NEW.community_id := NULL;
    RETURN NEW;
  END IF;
  INSERT INTO partner_communities (state, lga, name)
       VALUES (NEW.location_state, NEW.location_lga, NEW.location_lga || ', ' || NEW.location_state)
  ON CONFLICT (state, lga) DO NOTHING;
  SELECT id INTO cid FROM partner_communities WHERE state = NEW.location_state AND lga = NEW.location_lga;
  NEW.community_id := cid;
  RETURN NEW;
END $$;
CREATE TRIGGER platform_agents_community
  BEFORE INSERT OR UPDATE OF location_state, location_lga ON platform_agents
  FOR EACH ROW EXECUTE FUNCTION partner_join_community();

-- 4. Messages to the partners of a State or an LGA ------------------------------------------------
ALTER TABLE partner_alerts
  ADD COLUMN target_state TEXT,
  ADD COLUMN target_lga   TEXT,
  ADD CONSTRAINT partner_alerts_target_check
    CHECK ((target_lga IS NULL OR target_state IS NOT NULL) AND (partner_id IS NULL OR target_state IS NULL));
