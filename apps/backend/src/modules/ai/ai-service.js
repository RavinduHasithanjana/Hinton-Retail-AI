/**
 * Phase 6 — Hinton AI service (spec §21).
 *
 * Conversations, the deterministic question planner, automated reports and
 * the human-approval recommendation queue. All figures come from tools.js;
 * this file orchestrates persistence, audit and (optionally) LLM narration.
 */
import { query } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { runTool, periodFromText, toolCatalogFor, getTool } from './tools.js';
import { narrate } from './llm.js';

/** Planner intents, most specific first — the deterministic "brain". */
const PLANS = [
  { match: /(reorder|restock|order more|what should i order|purchase plan)/i, tool: 'reorder_recommendation' },
  { match: /(forecast|predict|demand|expected sales|will i sell)/i, tool: 'demand_forecast' },
  { match: /(cash[- ]?flow|projection|projected cash|liquidity plan)/i, tool: 'cash_flow_projection' },
  { match: /(cash position|how much cash|money on hand|liquid position|bank balance)/i, tool: 'cash_position' },
  { match: /(simulat|what if|what-if)/i, tool: 'business_simulation' },
  { match: /(risk|problem|alert|issue|attention|worried)/i, tool: 'risk_alerts' },
  { match: /(profit|margin|earnings|net income|gross)/i, tool: 'profit_summary' },
  { match: /(expense|spent|spending|overhead|costs this|costs last)/i, tool: 'expense_summary' },
  { match: /(we owe|payable|creditor|supplier bill|supplier balance|supplier outstanding|suppliers? insight)/i, tool: 'payables_summary' },
  { match: /(owe(s)? me|receivable|collect|debtor|credit outstanding|outstanding credit)/i, tool: 'receivables_summary' },
  { match: /(top products|best[- ]selling|best sellers?|top sellers?|fast[- ]moving|top items?)/i, tool: 'top_products' },
  { match: /(top customers?|best customers?|customer insights?|customer base)/i, tool: 'customer_insights' },
  { match: /(promotion|discount campaign|bundle offer)/i, tool: 'promotion_effectiveness' },
  { match: /(low stock|below minimum|stock alert|running out|out of stock)/i, tool: 'low_stock_list' },
  { match: /(stock|inventory|how many|on hand|available)/i, tool: 'stock_status' },
  { match: /(sales|revenue|income|turnover|how much did)/i, tool: 'sales_summary' },
];

const CAPABILITY_ANSWER =
  'I can answer questions about your business using live data. Try asking:\n' +
  '• “How were sales today / this month?”\n' +
  '• “What are my top products?” or “Top customers this month”\n' +
  '• “What should I reorder?” — files proposals for your approval\n' +
  '• “How much do customers owe me?” / “What do we owe suppliers?”\n' +
  '• “Cash position” or “Cash flow for the next 30 days”\n' +
  '• “Forecast demand for the next 14 days”\n' +
  '• “Profit this month” or “Expenses this month”\n' +
  '• “Any risks?” or “What if I raise prices by 10%?”\n' +
  'Every figure I quote is computed from your own records — never estimated.';

class AiService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  /* ---------------- conversations ---------------- */

  async listConversations({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT c.*,
              (SELECT count(*)::int FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count
         FROM ai_conversations c
        WHERE c.organization_id = $1
          AND (c.is_system OR c.user_id IS NULL OR c.user_id = $2)
        ORDER BY c.updated_at DESC
        LIMIT 100`,
      [ctx.organizationId, ctx.userId],
    );
    return rows;
  }

  async createConversation({ auth, title }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `INSERT INTO ai_conversations (organization_id, user_id, title)
       VALUES ($1, $2, $3) RETURNING *`,
      [ctx.organizationId, ctx.userId, title ?? 'New conversation'],
    );
    return rows[0];
  }

  async getConversation({ auth, conversationId, includeSystem = true }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT * FROM ai_conversations
        WHERE organization_id = $1 AND id = $2
          AND (is_system OR user_id IS NULL OR user_id = $3 OR $4)`,
      [ctx.organizationId, conversationId, ctx.userId, includeSystem],
    );
    if (!rows[0]) throw notFound('Conversation not found');
    const messages = await query(
      ctx,
      `SELECT id, role, content, answer_kind, tool_calls, created_at
         FROM ai_messages WHERE conversation_id = $1 ORDER BY created_at`,
      [conversationId],
    );
    return { ...rows[0], messages: messages.rows };
  }

  /* ---------------- chat ---------------- */

  /**
   * Deterministic planner: text → { tool, args } or a capability explanation.
   * No model involvement — the tool set IS the intelligence boundary.
   */
  #plan(text) {
    const plan = PLANS.find((p) => p.match.test(text));
    if (!plan) return null;

    const args = {};
    const horizon = text.match(/next\s+(\d{1,2})\s*days?/i);
    if (plan.tool === 'cash_flow_projection') {
      args.horizonDays = horizon ? Math.min(Math.max(Number(horizon[1]), 7), 90) : 30;
    }
    if (plan.tool === 'demand_forecast') {
      args.horizonDays = horizon ? Math.min(Math.max(Number(horizon[1]), 7), 30) : 14;
      const sku = text.match(/sku\s+([A-Z0-9-]{3,})/i);
      if (sku) args.sku = sku[1];
    }
    if (plan.tool === 'business_simulation') {
      const price = text.match(/price[s]?\D{0,14}(-?\d+(?:\.\d+)?)\s*%/i);
      const volume = text.match(/volume|sales|quantity\D{0,14}(-?\d+(?:\.\d+)?)\s*%/i);
      const cost = text.match(/cost[s]?\D{0,14}(-?\d+(?:\.\d+)?)\s*%/i);
      args.priceChangePct = price ? Number(price[1]) : /raise|increase|hike/i.test(text) ? 5 : 0;
      args.volumeChangePct = volume ? Number(volume[1]) : 0;
      args.costChangePct = cost ? Number(cost[1]) : 0;
    }
    const timed = ['sales_summary', 'top_products', 'profit_summary', 'expense_summary', 'customer_insights'];
    if (timed.includes(plan.tool)) args.period = periodFromText(text);
    return { tool: plan.tool, args };
  }

  /**
   * One chat turn: persist the user message, plan, run tools, persist the
   * assistant message and return everything the UI needs.
   */
  async chat({ auth, conversationId, content, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const conversation = await this.#requireConversation(ctx, conversationId, auth);

    const userMsg = await this.#insertMessage(ctx, conversation.id, 'user', content, 'explanation', []);

    const plan = this.#plan(content);
    if (!plan) {
      const answer = CAPABILITY_ANSWER;
      const assistant = await this.#insertMessage(ctx, conversation.id, 'assistant', answer, 'explanation', []);
      await this.#touch(ctx, conversation.id);
      return { userMessage: userMsg, assistantMessage: assistant, toolCalls: [] };
    }

    const def = getTool(plan.tool);
    const permissions = auth?.permissions instanceof Set ? auth.permissions : null;
    if (def && permissions && !permissions.has(def.permission)) {
      const answer =
        `I understood you're asking about ${def.description.split('.')[0].toLowerCase()}, ` +
        `but that needs the “${def.permission}” permission which your account doesn't have. ` +
        `Ask the owner or a manager to run it, or request the permission from an administrator.`;
      const assistant = await this.#insertMessage(ctx, conversation.id, 'assistant', answer, 'explanation', []);
      await this.#touch(ctx, conversation.id);
      return { userMessage: userMsg, assistantMessage: assistant, toolCalls: [] };
    }

    const toolResult = await runTool({ ctx, auth, toolName: plan.tool, args: plan.args, conversationId: conversation.id });

    // Optional narration layer; figures are already final in toolResult.answer.
    const finalAnswer = await narrate(toolResult.answer);

    const toolCalls = [{ tool: toolResult.tool, arguments: plan.args, rowCount: toolResult.rowCount, latencyMs: toolResult.latencyMs }];
    const assistant = await this.#insertMessage(
      ctx, conversation.id, 'assistant', finalAnswer, toolResult.answerKind, toolCalls,
    );
    // Attach the message id to the tool log row (logged before the message existed).
    await query(
      ctx,
      `UPDATE ai_tool_logs SET message_id = $3
        WHERE organization_id = $1 AND conversation_id = $2 AND message_id IS NULL`,
      [ctx.organizationId, conversation.id, assistant.id],
    );
    await this.#touch(ctx, conversation.id);

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'ai.chat', entityType: 'ai_conversation', entityId: conversation.id,
      requestId, ip, after: { tool: toolResult.tool, rowCount: toolResult.rowCount },
    });

    return { userMessage: userMsg, assistantMessage: assistant, toolCalls };
  }

  /* ---------------- direct tool execution ---------------- */

  async executeTool({ auth, toolName, args, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await runTool({ ctx, auth, toolName: toolName, args });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'ai.tool.execute', entityType: 'ai_tool', entityId: toolName,
      requestId, ip, after: { rowCount: result.rowCount },
    });
    return result;
  }

  /* ---------------- recommendations ---------------- */

  async listRecommendations({ auth, status, kind, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `organization_id = $1`;
    if (status) { params.push(status); where += ` AND status = $${params.length}`; }
    if (kind) { params.push(kind); where += ` AND kind = $${params.length}`; }
    params.push(pageSize, (page - 1) * pageSize);
    const { rows } = await query(
      ctx,
      `SELECT *, count(*) OVER() AS total_count
         FROM ai_recommendations WHERE ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = rows[0]?.total_count ?? 0;
    return { rows: rows.map((r) => { delete r.total_count; return r; }), total };
  }

  /** Human decision on a proposal — the ONLY path that mutates business state. */
  async decideRecommendation({ auth, recommendationId, decision, note, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT * FROM ai_recommendations
        WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
      [ctx.organizationId, recommendationId],
    );
    const rec = rows[0];
    if (!rec) throw notFound('Recommendation not found');
    if (rec.status !== 'pending') {
      throw conflict(`Recommendation is already ${rec.status}`);
    }
    const upd = await query(
      ctx,
      `UPDATE ai_recommendations
          SET status = $3, acted_by = $4, acted_at = now(), acted_note = $5
        WHERE organization_id = $1 AND id = $2
        RETURNING *`,
      [ctx.organizationId, recommendationId, decision, ctx.userId, note ?? null],
    );
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: decision === 'approved' ? 'ai.recommendation.approved' : 'ai.recommendation.rejected',
      entityType: 'ai_recommendation', entityId: recommendationId,
      requestId, ip,
      before: { status: 'pending' }, after: { status: decision, note: note ?? null },
    });
    return upd.rows[0];
  }

  /* ---------------- automated reports ---------------- */

  /**
   * Deterministic business report: runs the section tools the user may access
   * and stores the result as a system conversation message.
   */
  async generateReport({ auth, period, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const now = new Date();
    const colomboDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(now);
    const title =
      period === 'daily' ? `Daily Report — ${colomboDay}`
      : period === 'weekly' ? `Weekly Report — week of ${colomboDay}`
      : `Monthly Report — ${colomboDay}`;

    // Find or create today's system conversation for this period.
    const existing = await query(
      ctx,
      `SELECT id FROM ai_conversations
        WHERE organization_id = $1 AND is_system AND title = $2`,
      [ctx.organizationId, title],
    );
    let conversationId = existing.rows[0]?.id;
    if (!conversationId) {
      const created = await query(
        ctx,
        `INSERT INTO ai_conversations (organization_id, user_id, title, is_system)
         VALUES ($1, $2, $3, true) RETURNING id`,
        [ctx.organizationId, ctx.userId, title],
      );
      conversationId = created.rows[0].id;
    }

    const salesPeriod = period === 'daily' ? 'today' : period === 'weekly' ? '7d' : 'mtd';
    const sections = [
      ['sales_summary', { period: salesPeriod }],
      ['top_products', { period: salesPeriod, limit: 5 }],
      ['receivables_summary', { limit: 5 }],
      ['cash_position', {}],
      ['low_stock_list', { limit: 10 }],
      ['expense_summary', { period: salesPeriod }],
    ];

    const permissions = auth?.permissions instanceof Set ? auth.permissions : null;
    const parts = [];
    const toolCalls = [];
    for (const [toolName, args] of sections) {
      const def = getTool(toolName);
      if (!def) continue;
      if (permissions && !permissions.has(def.permission)) continue; // RBAC-trimmed sections
      const result = await runTool({ ctx, auth, toolName, args, conversationId });
      parts.push(result.answer);
      toolCalls.push({ tool: toolName, arguments: args, rowCount: result.rowCount, latencyMs: result.latencyMs });
    }

    const content = parts.length
      ? `${title}\n\n${parts.join('\n\n')}`
      : `${title}\n\nYour account doesn't have access to any report sections yet.`;
    const message = await this.#insertMessage(ctx, conversationId, 'assistant', content, 'actuals', toolCalls);
    await query(
      ctx,
      `UPDATE ai_conversations SET updated_at = now() WHERE id = $1`,
      [conversationId],
    );
    await query(
      ctx,
      `UPDATE ai_tool_logs SET message_id = $3
        WHERE organization_id = $1 AND conversation_id = $2 AND message_id IS NULL`,
      [ctx.organizationId, conversationId, message.id],
    );

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'ai.report.generated', entityType: 'ai_conversation', entityId: conversationId,
      requestId, ip, after: { period },
    });
    return { conversationId, title, message };
  }

  async listReports({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT c.id, c.title, c.updated_at,
              (SELECT content FROM ai_messages m WHERE m.conversation_id = c.id
                ORDER BY created_at DESC LIMIT 1) AS summary,
              (SELECT answer_kind FROM ai_messages m WHERE m.conversation_id = c.id
                ORDER BY created_at DESC LIMIT 1) AS answer_kind
         FROM ai_conversations c
        WHERE c.organization_id = $1 AND c.is_system
        ORDER BY c.updated_at DESC
        LIMIT 60`,
      [ctx.organizationId],
    );
    return rows;
  }

  /* ---------------- tool catalog ---------------- */

  catalog(auth) {
    const permissions = auth?.permissions instanceof Set ? auth.permissions : null;
    return toolCatalogFor(permissions);
  }

  /* ---------------- internals ---------------- */

  async #requireConversation(ctx, conversationId, _auth) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM ai_conversations
        WHERE organization_id = $1 AND id = $2
          AND (is_system = false OR user_id = $3)`,
      [ctx.organizationId, conversationId, ctx.userId],
    );
    if (!rows[0]) throw notFound('Conversation not found');
    if (rows[0].is_system) {
      throw conflict('System report threads are read-only — start a new conversation to chat');
    }
    return rows[0];
  }

  async #insertMessage(ctx, conversationId, role, content, answerKind, toolCalls) {
    const { rows } = await query(
      ctx,
      `INSERT INTO ai_messages (organization_id, conversation_id, role, content, answer_kind, tool_calls)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
      [ctx.organizationId, conversationId, role, content, answerKind, JSON.stringify(toolCalls ?? [])],
    );
    return rows[0];
  }

  async #touch(ctx, conversationId) {
    await query(ctx, `UPDATE ai_conversations SET updated_at = now() WHERE id = $1`, [conversationId]);
  }
}

export { AiService };
