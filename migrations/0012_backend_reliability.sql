-- Immutable public evidence; old mutable clusters remain available to existing
-- readers. Deploy this migration before updated application code.
-- This does not bypass RLS. It makes a restricted migration fail rather than
-- silently initialize account totals from a user-filtered subset of the ledger.
SET LOCAL row_security = off;
ALTER TABLE quality_runs ADD COLUMN input_key text;
CREATE UNIQUE INDEX quality_runs_input_key ON quality_runs(input_key) WHERE input_key IS NOT NULL;
CREATE TABLE quality_snapshot_clusters (
 quality_run_id uuid NOT NULL REFERENCES quality_runs(id),
 cluster_id uuid NOT NULL REFERENCES story_clusters(id),
 document jsonb NOT NULL CHECK(jsonb_typeof(document)='object'),
 candidate jsonb CHECK(candidate IS NULL OR jsonb_typeof(candidate)='object'),
 PRIMARY KEY(quality_run_id,cluster_id)
);
ALTER TABLE job_runs ADD COLUMN quality_run_id uuid REFERENCES quality_runs(id);
ALTER TABLE job_runs ADD COLUMN lease_expires_at timestamptz;
CREATE INDEX backend_jobs_expiry ON job_runs(user_id,lease_expires_at)
 WHERE status='running' AND job_type IN ('news_ranking','news_digest','backend_news');
CREATE INDEX articles_quality_window ON articles(published_at DESC,id)
 WHERE published_at IS NOT NULL;

ALTER TABLE retrieval_runs ADD COLUMN deadline_at timestamptz;
ALTER TABLE scheduled_collection_batches ADD COLUMN lease_token uuid;
ALTER TABLE scheduled_collection_batches ADD COLUMN lease_expires_at timestamptz;

-- Future web/mobile users need no Telegram identity. Existing linked identities,
-- uniqueness, UUID ownership and all existing Telegram checks are unchanged.
ALTER TABLE users ALTER COLUMN telegram_user_id DROP NOT NULL;

ALTER TABLE ai_usage ADD COLUMN request_deadline_at timestamptz;
ALTER TABLE ai_usage ADD COLUMN attempt_finished_at timestamptz;
ALTER TABLE ai_usage ADD COLUMN accounted_at timestamptz NOT NULL DEFAULT clock_timestamp();
UPDATE ai_usage SET accounted_at=created_at;
CREATE FUNCTION stamp_usage_accounting_time() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 NEW.accounted_at:=clock_timestamp();
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION stamp_usage_accounting_time() FROM PUBLIC;
CREATE TRIGGER usage_accounting_time BEFORE INSERT ON ai_usage
 FOR EACH ROW EXECUTE FUNCTION stamp_usage_accounting_time();
-- Older Brave attempts held their reservation on the retrieval run only.
UPDATE ai_usage u SET reserved_cost_nanodollars=r.reserved_cost_nanodollars
 FROM retrieval_runs r WHERE u.provider='brave' AND r.provider='brave' AND u.operation_id=r.id
 AND u.user_id IS NOT DISTINCT FROM r.user_id AND u.estimated_cost_nanodollars IS NULL
 AND u.reserved_cost_nanodollars=0;

-- Operator-owned account policy: deliberately NO seeded allowances or quotas.
-- These tables contain shared accounting/control state, not messages or queries.
CREATE TABLE provider_resource_policies (
 provider text PRIMARY KEY CHECK(provider IN ('openai','brave')),
 monthly_budget_nanodollars bigint NOT NULL CHECK(monthly_budget_nanodollars>0),
 requests_per_minute integer NOT NULL CHECK(requests_per_minute>0),
 max_in_flight integer NOT NULL CHECK(max_in_flight>0),
 user_max_in_flight integer NOT NULL CHECK(user_max_in_flight>0)
);
CREATE TABLE provider_usage_months (
 provider text NOT NULL,
 month_start date NOT NULL,
 held_nanodollars bigint NOT NULL CHECK(held_nanodollars>=0),
 unknown_unreserved integer NOT NULL CHECK(unknown_unreserved>=0),
 PRIMARY KEY(provider,month_start)
);
CREATE TABLE provider_request_slots (
 usage_id uuid PRIMARY KEY,
 provider text NOT NULL,
 owner_bucket text NOT NULL,
 started_at timestamptz NOT NULL,
 deadline_at timestamptz NOT NULL,
 finished_at timestamptz
);
CREATE INDEX provider_slots_window ON provider_request_slots(provider,started_at);
CREATE INDEX provider_slots_active ON provider_request_slots(provider,deadline_at) WHERE finished_at IS NULL;
CREATE INDEX provider_slots_owner ON provider_request_slots(provider,owner_bucket,deadline_at) WHERE finished_at IS NULL;
REVOKE ALL ON provider_resource_policies,provider_usage_months,provider_request_slots FROM PUBLIC;

-- Bootstrap with the privileged migration role, never a request/runtime role.
INSERT INTO provider_usage_months
 SELECT provider,date_trunc('month',accounted_at AT TIME ZONE 'UTC')::date,
 SUM(COALESCE(estimated_cost_nanodollars,reserved_cost_nanodollars)),
 COUNT(*) FILTER(WHERE estimated_cost_nanodollars IS NULL AND reserved_cost_nanodollars=0)
 FROM ai_usage WHERE provider IN ('openai','brave') GROUP BY 1,2;

CREATE FUNCTION enforce_provider_resources() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
 p public.provider_resource_policies%ROWTYPE;
 total public.provider_usage_months%ROWTYPE;
 old_held bigint:=0;
 old_unknown integer:=0;
 new_held bigint;
 new_unknown integer;
 admission boolean;
 bucket text;
BEGIN
 IF TG_OP='UPDATE' THEN
   IF (NEW.provider,NEW.user_id,NEW.operation_id,NEW.attempt,NEW.created_at,NEW.accounted_at)
     IS DISTINCT FROM (OLD.provider,OLD.user_id,OLD.operation_id,OLD.attempt,OLD.created_at,OLD.accounted_at)
     THEN RAISE EXCEPTION 'USAGE_IDENTITY_IMMUTABLE'; END IF;
   old_held:=COALESCE(OLD.estimated_cost_nanodollars,OLD.reserved_cost_nanodollars);
   old_unknown:=CASE WHEN OLD.estimated_cost_nanodollars IS NULL AND OLD.reserved_cost_nanodollars=0 THEN 1 ELSE 0 END;
 END IF;
 IF NEW.provider NOT IN ('openai','brave') THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('news-provider-'||NEW.provider,0));
 new_held:=COALESCE(NEW.estimated_cost_nanodollars,NEW.reserved_cost_nanodollars);
 new_unknown:=CASE WHEN NEW.estimated_cost_nanodollars IS NULL AND NEW.reserved_cost_nanodollars=0 THEN 1 ELSE 0 END;
 INSERT INTO public.provider_usage_months(provider,month_start,held_nanodollars,unknown_unreserved)
 VALUES(NEW.provider,date_trunc('month',NEW.accounted_at AT TIME ZONE 'UTC')::date,0,0)
 ON CONFLICT(provider,month_start) DO NOTHING;
 UPDATE public.provider_usage_months SET
 held_nanodollars=provider_usage_months.held_nanodollars+new_held-old_held,
 unknown_unreserved=provider_usage_months.unknown_unreserved+new_unknown-old_unknown
 WHERE provider=NEW.provider AND month_start=date_trunc('month',NEW.accounted_at AT TIME ZONE 'UTC')::date
 RETURNING * INTO total;
 admission:=NEW.request_deadline_at IS NOT NULL AND (TG_OP='INSERT' OR OLD.request_deadline_at IS NULL);
 IF admission THEN
   IF NEW.request_deadline_at<=NEW.created_at OR NEW.request_deadline_at>NEW.created_at+interval '1 minute'
     THEN RAISE EXCEPTION 'PROVIDER_DEADLINE_INVALID'; END IF;
   SELECT * INTO p FROM public.provider_resource_policies WHERE provider=NEW.provider FOR SHARE;
   bucket:=COALESCE(md5(NEW.user_id::text),'shared');
   IF FOUND THEN
     IF total.unknown_unreserved>0 OR total.held_nanodollars>p.monthly_budget_nanodollars
       THEN RAISE EXCEPTION 'PROVIDER_ACCOUNT_BUDGET_EXCEEDED'; END IF;
     IF (SELECT count(*) FROM public.provider_request_slots WHERE provider=NEW.provider
       AND started_at>NEW.accounted_at-interval '1 minute' AND started_at<=NEW.accounted_at)>=p.requests_per_minute
       THEN RAISE EXCEPTION 'PROVIDER_RATE_LIMIT'; END IF;
     IF (SELECT count(*) FROM public.provider_request_slots WHERE provider=NEW.provider
       AND finished_at IS NULL AND deadline_at>NEW.accounted_at)>=p.max_in_flight
       THEN RAISE EXCEPTION 'PROVIDER_CONCURRENCY_LIMIT'; END IF;
     IF (SELECT count(*) FROM public.provider_request_slots WHERE provider=NEW.provider AND owner_bucket=bucket
       AND finished_at IS NULL AND deadline_at>NEW.accounted_at)>=p.user_max_in_flight
       THEN RAISE EXCEPTION 'PROVIDER_USER_CONCURRENCY_LIMIT'; END IF;
   END IF;
   INSERT INTO public.provider_request_slots VALUES(NEW.id,NEW.provider,bucket,NEW.accounted_at,
     NEW.accounted_at+(NEW.request_deadline_at-NEW.created_at),NULL);
 END IF;
 IF NEW.attempt_finished_at IS NOT NULL AND NEW.status<>'unknown' THEN
   UPDATE public.provider_request_slots SET finished_at=NEW.attempt_finished_at WHERE usage_id=NEW.id;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_provider_resources() FROM PUBLIC;
CREATE TRIGGER provider_resources AFTER INSERT OR UPDATE ON ai_usage
 FOR EACH ROW EXECUTE FUNCTION enforce_provider_resources();

-- Reveal configuration presence only, never other users' ledger rows or policy
-- amounts. New channel-neutral background entrypoints fail closed without it.
CREATE FUNCTION provider_policy_enabled(wanted text) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.provider_resource_policies WHERE provider=wanted)
$$;
REVOKE ALL ON FUNCTION provider_policy_enabled(text) FROM PUBLIC;
