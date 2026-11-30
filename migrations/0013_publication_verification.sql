-- Public metadata/provenance only; never HTML, article bodies or private queries.
ALTER TABLE articles ADD COLUMN publication_provenance jsonb
 CHECK(publication_provenance IS NULL OR jsonb_typeof(publication_provenance)='object');
CREATE TABLE publication_date_cache (
 canonical_url text PRIMARY KEY CHECK(length(canonical_url)<=2048),
 policy_key text NOT NULL,
 status text NOT NULL CHECK(status IN ('pending','verified','rejected')),
 claim_token uuid NOT NULL,
 expires_at timestamptz NOT NULL,
 evidence jsonb,
 reason text,
 CHECK((status='verified')=(evidence IS NOT NULL)),
 CHECK(reason IS NULL OR reason ~ '^[A-Z0-9_]{1,80}$')
);
CREATE INDEX publication_cache_expiry ON publication_date_cache(expires_at);
CREATE TABLE publisher_metadata_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 origin text NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 finished boolean NOT NULL DEFAULT false
);
CREATE INDEX publisher_requests_window ON publisher_metadata_requests(started_at,origin);
CREATE INDEX publisher_requests_active ON publisher_metadata_requests(expires_at,origin) WHERE NOT finished;
REVOKE ALL ON publication_date_cache,publisher_metadata_requests FROM PUBLIC;
