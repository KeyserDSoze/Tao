-- The persistent roster of agents (issue #300, ADR 0115, docs/agent-roster.md): one agent per card of the user's day, kept only
-- with the dedicated consent `assistant.roster`. The key of the card and the line the model wrote are sealed by the application;
-- the seed of the avatar and the kind of the card are not personal data. Actor-scoped with FORCE RLS.
-- This migration also widens ck_consent_purpose: it lists every purpose accepted so far plus the new one.
ALTER TABLE public.consent_grants DROP CONSTRAINT ck_consent_purpose;
ALTER TABLE public.consent_grants ADD CONSTRAINT ck_consent_purpose
    CHECK (purpose IN ('memory.capture', 'assistant.briefing', 'assistant.agents', 'assistant.conversations', 'assistant.roster',
                       'speech.browser', 'mcp.access', 'notifications.push'));

CREATE TABLE public.agents (
    id uuid PRIMARY KEY,
    tenant_id varchar(128) NOT NULL,
    owner_sub varchar(255) NOT NULL,
    seed varchar(16) NOT NULL CHECK (seed ~ '^[0-9a-f]{16}$'),
    subject_kind varchar(8) NOT NULL CHECK (subject_kind IN ('event', 'mail', 'task', 'chat')),
    sealed_subject bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- The last use (creation, or a line written): the idle retention runs from here.
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- A request that is writing the line keeps the agent to itself for a couple of minutes (one model call per agent per day).
    line_claimed_at timestamptz,
    -- Lets a line point at an agent of the SAME actor only (foreign key checks bypass row level security).
    CONSTRAINT uq_agents_actor_row UNIQUE (id, tenant_id, owner_sub)
);
CREATE INDEX ix_agents_actor ON public.agents (tenant_id, owner_sub, created_at, id);
CREATE INDEX ix_agents_updated ON public.agents (updated_at);

-- One line per agent: the next one replaces it. The row leaves with its agent.
CREATE TABLE public.agent_lines (
    agent_id uuid PRIMARY KEY,
    tenant_id varchar(128) NOT NULL,
    owner_sub varchar(255) NOT NULL,
    sealed_text bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_agent_line_agent FOREIGN KEY (agent_id, tenant_id, owner_sub)
        REFERENCES public.agents (id, tenant_id, owner_sub) ON DELETE CASCADE
);
CREATE INDEX ix_agent_lines_created ON public.agent_lines (created_at);

ALTER TABLE public.agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agents FORCE ROW LEVEL SECURITY;
CREATE POLICY agents_actor_scope ON public.agents FOR ALL TO PUBLIC
    USING (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''))
    WITH CHECK (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''));

ALTER TABLE public.agent_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_lines_actor_scope ON public.agent_lines FOR ALL TO PUBLIC
    USING (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''))
    WITH CHECK (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''));

-- The SECURITY DEFINER purge runs as the (possibly non-superuser) owner. Each window is an argument of the function, so the
-- owner's policy admits only the rows older than the cutoff the function itself sets for its own transaction.
DO $$
BEGIN
    EXECUTE format('CREATE POLICY agents_retention_owner ON public.agents FOR ALL TO %I USING (updated_at < NULLIF(current_setting(''tao.agent_purge_before'', true), '''')::timestamptz)',
        current_user);
    EXECUTE format('CREATE POLICY agent_lines_retention_owner ON public.agent_lines FOR ALL TO %I USING (created_at < NULLIF(current_setting(''tao.agent_line_purge_before'', true), '''')::timestamptz)',
        current_user);
END;
$$;

-- Lines older than their window, and agents nobody used for longer than theirs (their line goes with them, ON DELETE CASCADE).
-- Returns the rows removed in this batch (lines and agents together).
CREATE FUNCTION public.tao_purge_stale_agents(batch_size integer, idle_days integer, line_days integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    removed integer := 0;
    affected integer;
BEGIN
    IF batch_size IS NULL OR batch_size < 1 OR batch_size > 500 THEN
        RAISE EXCEPTION 'Invalid retention batch size' USING ERRCODE = '22023';
    END IF;
    IF idle_days IS NULL OR idle_days < 1 OR idle_days > 3650 OR line_days IS NULL OR line_days < 1 OR line_days > 3650 THEN
        RAISE EXCEPTION 'Invalid retention window' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('tao.agent_purge_before', (now() - make_interval(days => idle_days))::text, true);
    PERFORM set_config('tao.agent_line_purge_before', (now() - make_interval(days => line_days))::text, true);

    DELETE FROM public.agent_lines AS l
    USING (SELECT agent_id FROM public.agent_lines
           WHERE created_at < now() - make_interval(days => line_days)
           ORDER BY created_at LIMIT batch_size FOR UPDATE SKIP LOCKED) AS x
    WHERE l.agent_id = x.agent_id;
    GET DIAGNOSTICS affected = ROW_COUNT;
    removed := removed + affected;

    DELETE FROM public.agents AS a
    USING (SELECT id FROM public.agents
           WHERE updated_at < now() - make_interval(days => idle_days)
           ORDER BY updated_at LIMIT batch_size FOR UPDATE SKIP LOCKED) AS x
    WHERE a.id = x.id;
    GET DIAGNOSTICS affected = ROW_COUNT;
    removed := removed + affected;

    PERFORM set_config('tao.agent_purge_before', '', true);
    PERFORM set_config('tao.agent_line_purge_before', '', true);
    RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION public.tao_purge_stale_agents(integer, integer, integer) FROM PUBLIC;
