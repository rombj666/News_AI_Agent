CREATE TABLE web_story_activity (
  user_id uuid NOT NULL,
  digest_id uuid NOT NULL,
  position integer NOT NULL,
  read_at timestamptz,
  saved_at timestamptz,
  PRIMARY KEY (user_id,digest_id,position),
  FOREIGN KEY (user_id,digest_id,position) REFERENCES digest_items(user_id,digest_id,position) ON DELETE CASCADE
);

CREATE TABLE web_push_devices (
  token text PRIMARY KEY CHECK (length(token) BETWEEN 16 AND 4096),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_test_at timestamptz,
  UNIQUE (user_id,token)
);

CREATE TABLE web_push_deliveries (
  user_id uuid NOT NULL,
  token text NOT NULL,
  digest_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','sent','failed')),
  attempted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id,token,digest_id),
  FOREIGN KEY (user_id,token) REFERENCES web_push_devices(user_id,token) ON DELETE CASCADE,
  FOREIGN KEY (user_id,digest_id) REFERENCES digests(user_id,id) ON DELETE CASCADE
);

DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['web_story_activity','web_push_devices','web_push_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY own_rows ON %I USING (user_id=request_user_id()) WITH CHECK (user_id=request_user_id())',relation);
  END LOOP;
END $$;

CREATE INDEX web_activity_by_owner ON web_story_activity(user_id,read_at DESC);
CREATE INDEX web_devices_by_owner ON web_push_devices(user_id,updated_at DESC);
