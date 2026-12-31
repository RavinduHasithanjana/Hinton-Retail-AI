-- Hinton Retail — Phase 6: Hinton AI.
-- Conversations & messages (with answer_kind separating actuals/forecast/
-- recommendation/explanation), the full tool-call audit log, and the
-- human-approval recommendation queue. All FORCE RLS.
-- PostgreSQL >= 12 compatible.

-- ============ AI conversations ============
CREATE TABLE ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid REFERENCES users (id),          -- creator; NULL = system (reports)
  title text NOT NULL DEFAULT 'New conversation',
  is_system boolean NOT NULL DEFAULT false,    -- system-generated report threads
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_conversations_org_idx ON ai_conversations (organization_id, updated_at DESC);

-- ============ AI messages ============
CREATE TABLE ai_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  conversation_id uuid NOT NULL REFERENCES ai_conversations (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  -- What the answer contains (spec §21): actuals from tools vs forecasts vs
  -- recommendations vs plain explanations — the UI labels each accordingly.
  answer_kind text NOT NULL DEFAULT 'explanation'
    CHECK (answer_kind IN ('actuals', 'forecast', 'recommendation', 'explanation')),
  tool_calls jsonb NOT NULL DEFAULT '[]',       -- [{tool, arguments, rowCount, latencyMs}]
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_messages_conversation_idx ON ai_messages (conversation_id, created_at);

-- ============ Tool-call audit (spec §21: every tool call logged with rows/latency) ============
CREATE TABLE ai_tool_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid REFERENCES users (id),
  conversation_id uuid REFERENCES ai_conversations (id) ON DELETE SET NULL,
  message_id uuid REFERENCES ai_messages (id) ON DELETE SET NULL,
  tool_name text NOT NULL,
  arguments jsonb NOT NULL DEFAULT '{}',
  row_count int NOT NULL DEFAULT 0,
  latency_ms int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_tool_logs_org_idx ON ai_tool_logs (organization_id, created_at DESC);
CREATE INDEX ai_tool_logs_tool_idx ON ai_tool_logs (organization_id, tool_name, created_at DESC);

-- ============ Recommendations (proposals awaiting human approval) ============
CREATE TABLE ai_recommendations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  kind text NOT NULL CHECK (kind IN ('reorder', 'price_change', 'followup', 'cash_alert', 'stock_alert')),
  payload jsonb NOT NULL,                      -- tool-computed evidence (product, qty, reasoning)
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  proposed_by_tool text,
  acted_by uuid REFERENCES users (id),
  acted_at timestamptz,
  acted_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_recommendations_org_idx ON ai_recommendations (organization_id, status, created_at DESC);

-- ============ Row-level security ============
ALTER TABLE ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_conversations_tenant ON ai_conversations
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE ai_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_messages_tenant ON ai_messages
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE ai_tool_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_tool_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_tool_logs_tenant ON ai_tool_logs
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE ai_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_recommendations FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_recommendations_tenant ON ai_recommendations
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ============ Down ============
-- DROP TABLE IF EXISTS ai_recommendations, ai_tool_logs, ai_messages, ai_conversations CASCADE;
