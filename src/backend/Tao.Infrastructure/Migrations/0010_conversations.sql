-- Persisted conversations (issue #281, ADR 0114 amendment, docs/conversations.md): the text lines of the chat, kept only
-- with the dedicated consent `assistant.conversations`, sealed by the application (title and text), actor-scoped with
-- FORCE RLS. This migration also widens ck_consent_purpose: it lists every purpose accepted so far plus the new one.
ALTER TABLE public.consent_grants DROP CONSTRAINT ck_consent_purpose;
ALTER TABLE public.consent_grants ADD CONSTRAINT ck_consent_purpose
    CHECK (purpose IN ('memory.capture', 'assistant.briefing', 'assistant.agents', 'assistant.conversations',
                       'speech.browser', 'mcp.access', 'notifications.push'));

CREATE TABLE public.conversations (
    id uuid PRIMARY KEY,
    tenant_id varchar(128) NOT NULL,
    owner_sub varchar(255) NOT NULL,
    sealed_title bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- The time of the last line: the retention window runs from here. A rename does not move it.
    updated_at timestamptz NOT NULL DEFAULT now(),
    message_count integer NOT NULL DEFAULT 0 CHECK (message_count BETWEEN 0 AND 500),
    -- Lets a message point at a conversation of the SAME actor only (foreign key checks bypass row level security).
    CONSTRAINT uq_conversations_actor_row UNIQUE (id, tenant_id, owner_sub)
);
CREATE INDEX ix_conversations_actor ON public.conversations (tenant_id, owner_sub, updated_at DESC, id DESC);
CREATE INDEX ix_conversations_updated ON public.conversations (updated_at);

-- A line is immutable: the application only inserts and deletes it, `seq` (1-based, assigned under the conversation row
-- lock) is its order. The rows leave with their conversation.
CREATE TABLE public.conversation_messages (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL,
    tenant_id varchar(128) NOT NULL,
    owner_sub varchar(255) NOT NULL,
    seq integer NOT NULL CHECK (seq BETWEEN 1 AND 500),
    role varchar(16) NOT NULL CHECK (role IN ('user', 'assistant')),
    provenance varchar(16) NOT NULL CHECK (provenance IN ('user', 'script', 'ai', 'agent')),
    agent_id varchar(64),
    sealed_text bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_conversation_message_role CHECK ((role = 'user') = (provenance = 'user')),
    CONSTRAINT uq_conversation_message_seq UNIQUE (conversation_id, seq),
    CONSTRAINT fk_conversation_message_conversation FOREIGN KEY (conversation_id, tenant_id, owner_sub)
        REFERENCES public.conversations (id, tenant_id, owner_sub) ON DELETE CASCADE
);

ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY conversations_actor_scope ON public.conversations FOR ALL TO PUBLIC
    USING (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''))
    WITH CHECK (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''));

ALTER TABLE public.conversation_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY conversation_messages_actor_scope ON public.conversation_messages FOR ALL TO PUBLIC
    USING (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''))
    WITH CHECK (tenant_id = NULLIF(current_setting('tao.tenant_id', true), '')
           AND owner_sub = NULLIF(current_setting('tao.owner_sub', true), ''));

-- The SECURITY DEFINER purge runs as the (possibly non-superuser) owner. The window is an argument of the function,
-- so the owner's policy admits only rows older than the cutoff the function itself sets for its own transaction.
DO $$
BEGIN
    EXECUTE format('CREATE POLICY conversations_retention_owner ON public.conversations FOR ALL TO %I USING (updated_at < NULLIF(current_setting(''tao.conversation_purge_before'', true), '''')::timestamptz)',
        current_user);
END;
$$;

-- Conversations whose last line is older than the window; their lines go with them (ON DELETE CASCADE).
CREATE FUNCTION public.tao_purge_stale_conversations(batch_size integer, retention_days integer)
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
    IF retention_days IS NULL OR retention_days < 1 OR retention_days > 3650 THEN
        RAISE EXCEPTION 'Invalid retention window' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('tao.conversation_purge_before', (now() - make_interval(days => retention_days))::text, true);

    DELETE FROM public.conversations AS c
    USING (SELECT id FROM public.conversations
           WHERE updated_at < now() - make_interval(days => retention_days)
           ORDER BY updated_at LIMIT batch_size FOR UPDATE SKIP LOCKED) AS x
    WHERE c.id = x.id;
    GET DIAGNOSTICS affected = ROW_COUNT;

    PERFORM set_config('tao.conversation_purge_before', '', true);
    RETURN affected;
END;
$$;

REVOKE ALL ON FUNCTION public.tao_purge_stale_conversations(integer, integer) FROM PUBLIC;
