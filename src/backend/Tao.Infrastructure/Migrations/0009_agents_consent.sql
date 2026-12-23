-- The room of agents (a small team of AI voices that deliberate on one card of the day) is a separate,
-- revocable purpose, distinct from the daily briefing. No new table: the grant lives in the consent ledger.
ALTER TABLE public.consent_grants DROP CONSTRAINT ck_consent_purpose;
ALTER TABLE public.consent_grants ADD CONSTRAINT ck_consent_purpose
    CHECK (purpose IN ('memory.capture', 'assistant.briefing', 'assistant.agents', 'speech.browser', 'mcp.access', 'notifications.push'));
