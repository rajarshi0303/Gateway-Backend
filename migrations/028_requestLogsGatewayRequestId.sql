-- =========================================
-- request_logs: store the gateway-issued request id.
--
--   gateway_request_id — the `req_<uuid>` minted at request entry, threaded
--                        through every structured log line for this request,
--                        returned to the caller as the `x-gateway-request-id`
--                        response header, and shared with guardrail_violations
--                        for the same request. Lets an operator pivot from a log
--                        line (or a customer-quoted header) straight to the row.
--
-- Nullable with no backfill — rows written before this column existed simply
-- carry null. Indexed for direct lookup by id.
-- =========================================
alter table public.request_logs
  add column if not exists gateway_request_id text;

create index if not exists request_logs_gateway_request_id_idx
  on public.request_logs (gateway_request_id);
