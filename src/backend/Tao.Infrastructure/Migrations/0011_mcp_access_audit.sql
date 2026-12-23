-- The history of what other AIs read through Tao's MCP server (ADR 0112, review 2026-12 A7): one row per call to a tool, refused
-- or not. It is a fact about the user's own data, never a copy of it: no argument, no text of the answer, no card.
--   tool        the name of a tool Tao offers (never a name the client sent: unknown tools leave no row)
--   client_id   the client the validated token names (azp / client_id), empty when it names none
--   item_count  how many items the answer held (0 when refused or failed)
--   outcome     ok, consent_required or error
-- Append-only for the API role (it gets INSERT, SELECT and DELETE for the erasure of the account, never UPDATE: see the
-- registry); the retention worker removes rows past expires_at through a SECURITY DEFINER function.
CREATE TABLE public.mcp_access_audit (
    id uuid PRIMARY KEY,
    tenant_id varchar(128) NOT NULL,
    owner_sub varchar(255) NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    tool text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
    client_id text NOT NULL DEFAULT '' CHECK (client_id ~ '^[!-~]{0,128}$'),
    item_count integer NOT NULL DEFAULT 0 CHECK (item_count >= 0),
    outcome text NOT NULL CHECK (outcome IN ('ok', 'consent_required', 'error')),
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '180 days')
);
CREATE INDEX ix_mcp_access_audit_actor ON public.mcp_access_audit (tenant_id, owner_sub, occurred_at DESC, id DESC);
CREATE INDEX ix_mcp_access_audit_expiry ON public.mcp_access_audit (expires_at);

ALTER TABLE public.mcp_access_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mcp_access_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY mcp_access_audit_actor_scope ON public.mcp_access_audit FOR ALL TO PUBLIC
    USING (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''))
    WITH CHECK (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''));

-- The SECURITY DEFINER purge runs as the (possibly non-superuser) owner, which only ever sees the expired rows.
DO $$
BEGIN
    EXECUTE format('CREATE POLICY mcp_access_audit_retention_owner ON public.mcp_access_audit FOR ALL TO %I USING (expires_at <= now())',
        current_user);
END;
$$;

CREATE FUNCTION public.tao_purge_expired_mcp_audit(batch_size integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    affected integer;
BEGIN
    IF batch_size IS NULL OR batch_size < 1 OR batch_size > 500 THEN
        RAISE EXCEPTION 'Invalid retention batch size' USING ERRCODE = '22023';
    END IF;

    DELETE FROM public.mcp_access_audit AS a
    USING (SELECT id FROM public.mcp_access_audit WHERE expires_at <= now()
           ORDER BY expires_at LIMIT batch_size FOR UPDATE SKIP LOCKED) AS c
    WHERE a.id = c.id;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END;
$$;

REVOKE ALL ON FUNCTION public.tao_purge_expired_mcp_audit(integer) FROM PUBLIC;
