-- =========================================
-- request_log_payloads (full request/response bodies, 1:1 with request_logs)
--   Separated from request_logs so the hot analytics table stays lean and so
--   payloads can be retained / purged independently. Only written when the
--   request's org has organizations.log_payloads = true (see 011).
--     request_body  — original client request body (OpenAI-shaped: messages,
--                     prompt, params, caller metadata). May be large (vision
--                     images are base64-inlined).
--     response_body — non-streaming: the OpenAI-shaped response JSON.
--                     streaming: { "stream": true, "body": "<raw SSE text>" }
--                       (plus "truncated": true when the stream exceeded the
--                       backend's payload-capture cap and was clipped).
--                     errors: { "error": "<upstream/gateway error text>" }.
--   PK = FK with on delete cascade: deleting a request_logs row removes its
--   payload automatically.
-- =========================================
create table if not exists public.request_log_payloads (
  request_log_id uuid        primary key
                 references public.request_logs(id) on delete cascade,
  request_body   jsonb,
  response_body  jsonb,
  created_at     timestamptz not null default now()
);

alter table public.request_log_payloads enable row level security;
