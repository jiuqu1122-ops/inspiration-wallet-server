#!/usr/bin/env bash
# Run from the Compose checkout with: bash scripts/agent-failures-readonly.sh
# At most 20 Agent failures among the last 64 failed tasks created in 24 hours.
# This sample cannot include HTTP requests rejected before a task was created.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
docker compose exec -T postgres sh -c '
  export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=4000 -c lock_timeout=500"
  exec psql -X -q -P pager=off -P null=unknown -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"
' <<'SQL'
BEGIN READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL jit = off;
SET LOCAL enable_seqscan = off;
-- Bound the index walk (status, createdAt) before touching any large JSON.
WITH recent AS MATERIALIZED (
  SELECT id, type, "createdAt"
  FROM "AiTask"
  WHERE status = 'FAILED' AND "createdAt" BETWEEN CURRENT_TIMESTAMP - INTERVAL '24 hours' AND CURRENT_TIMESTAMP
  ORDER BY "createdAt" DESC
  LIMIT 64
), sample AS MATERIALIZED (
  SELECT id FROM recent WHERE type = 'AGENT_CHAT'
  ORDER BY "createdAt" DESC, id DESC
  LIMIT 20
), details AS MATERIALIZED (
  SELECT t."createdAt", t."aiRequestId", t."payloadHash" IS NOT NULL AS modern,
         round(EXTRACT(EPOCH FROM t."completedAt" - t."startedAt") * 1000) AS worker_ms,
         COALESCE(r."logicalModel", p.model) AS model_key,
         CASE WHEN t."archivedAt" IS NOT NULL THEN 'archived'
              WHEN p."reasoningEffort" IS NULL THEN 'unspecified'
              WHEN p."reasoningEffort" IN ('none','minimal','low','medium','high','xhigh','max','ultra')
                THEN p."reasoningEffort" ELSE 'unexpected' END AS effort,
         t.error->>'code' AS code, left(t.error->>'message', 500) AS msg,
         CASE WHEN r."failureDiagnostic"->>'httpStatus' ~ '^[45][0-9]{2}$'
              THEN (r."failureDiagnostic"->>'httpStatus')::int END AS recorded_http,
         r."chargedCredits"
  FROM sample
  -- Keep these as point lookups even with stale table statistics.
  CROSS JOIN LATERAL (
    SELECT "createdAt", "startedAt", "completedAt", "aiRequestId", "payloadHash", "archivedAt", payload, error
    FROM "AiTask" WHERE id = sample.id LIMIT 1
  ) t
  CROSS JOIN LATERAL jsonb_to_record(t.payload) AS p(model text, "reasoningEffort" text)
  LEFT JOIN LATERAL (
    SELECT "logicalModel", "failureDiagnostic", "chargedCredits"
    FROM "AiRequest" WHERE id = t."aiRequestId" LIMIT 1
  ) r ON true
), classified AS (
  SELECT d.*,
         -- Older records can store Wallet's wrapper 502 even for an upstream 400.
         -- Only an HTTP marker in the provider failure identifies a 502 as upstream.
         CASE WHEN code = 'UPSTREAM_UNAVAILABLE' THEN
           COALESCE(substring(msg FROM '(?i)\mHTTP[[:space:]]+([45][0-9]{2})\M')::int,
                    NULLIF(recorded_http, 502)) END AS upstream_http
  FROM details d
)
SELECT to_char(c."createdAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS created_utc, worker_ms,
       -- Never echo arbitrary model or error fields supplied by a client.
       CASE WHEN m."canonicalModelKey" ~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,99}$'
              THEN m."canonicalModelKey"
            WHEN model_key IS NULL OR model_key IN ('auto','default','recommended','unmind-agent')
              THEN '[automatic/unknown]' ELSE '[unlisted]' END AS model,
       effort AS requested_effort,
       CASE WHEN code = 'REASONING_EFFORT_UNAVAILABLE' THEN 'wallet_effort_400'
            WHEN code = 'UPSTREAM_RESULT_UNKNOWN' THEN 'outcome_unknown'
            WHEN upstream_http IN (400, 422) THEN 'upstream_rejected'
            WHEN upstream_http = 502 THEN 'upstream_502'
            WHEN upstream_http IS NOT NULL THEN 'upstream_http_error'
            WHEN recorded_http = 502 THEN 'unattributed_502'
            WHEN code = 'UPSTREAM_UNAVAILABLE' THEN 'upstream_unavailable'
            WHEN code = 'UPSTREAM_INVALID_RESPONSE' THEN 'invalid_response'
            WHEN code IN ('TASK_TIMEOUT','WORKER_LOST') THEN 'timeout_or_worker_lost'
            ELSE 'other' END AS failure,
       recorded_http, upstream_http,
       COALESCE(code = 'REASONING_EFFORT_UNAVAILABLE' OR
         (code = 'UPSTREAM_UNAVAILABLE' AND msg ~* 'reasoning[._ -]?effort|推理强度|推理档位'), false) AS mentions_effort,
       -- A missing link on legacy tasks is inconclusive. Do not guess by client ID.
       -- OFFSET 0 keeps EXISTS correlated rather than hashing the full ledger.
       CASE WHEN modern OR "aiRequestId" IS NOT NULL THEN EXISTS
         (SELECT FROM "WalletLedger" WHERE "requestId" = c."aiRequestId" AND type = 'RESERVE' OFFSET 0) END AS reserved,
       CASE WHEN modern OR "aiRequestId" IS NOT NULL THEN EXISTS
         (SELECT FROM "WalletLedger" WHERE "requestId" = c."aiRequestId" AND type = 'RELEASE' OFFSET 0) END AS released,
       CASE WHEN modern OR "aiRequestId" IS NOT NULL THEN EXISTS
         (SELECT FROM "AiBillingSettlement" WHERE "requestId" = c."aiRequestId" OFFSET 0) END AS settled,
       "chargedCredits" AS charged_credits
FROM classified c
LEFT JOIN LATERAL (
  SELECT "canonicalModelKey" FROM "AiModel" WHERE "canonicalModelKey" = c.model_key LIMIT 1
) m ON true
ORDER BY c."createdAt" DESC;
ROLLBACK;
SQL
