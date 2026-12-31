/**
 * Phase 6 — Hinton AI routes (spec §21).
 *
 * /ai        → conversations, SSE chat, tool catalog & execution,
 *              automated reports and the recommendation approval queue.
 *
 * Security: `ai.use` gates every route; each tool additionally enforces its
 * own business permission at execution time (tools.js → runTool).
 */
import { Router } from 'express';
import {
  chatMessageSchema,
  createConversationSchema,
  idParamSchema,
  recommendationDecisionSchema,
  recommendationQuerySchema,
  reportGenerateSchema,
  toolExecuteSchema,
  toolNameParamSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { llmConfigured } from './llm.js';
import { AiService } from './ai-service.js';

/** SSE event helper — explicit camelCase payload (no envelope serializer). */
function sse(res, event, payload) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export function buildAiRouter() {
  const service = new AiService();
  const router = Router();
  router.use(authenticate);

  /* ---------- capability catalog ---------- */
  router.get(
    '/tools',
    requirePermission('ai.use'),
    async (req, res) => {
      res.json({ data: service.catalog(req.auth), meta: { llmNarration: llmConfigured() } });
    },
  );

  /* ---------- conversations ---------- */
  router.get(
    '/conversations',
    requirePermission('ai.use'),
    async (req, res, next) => {
      try { res.json({ data: await service.listConversations({ auth: req.auth }) }); }
      catch (err) { next(err); }
    },
  );

  router.post(
    '/conversations',
    requirePermission('ai.use'),
    validate('body', createConversationSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({ data: await service.createConversation({ auth: req.auth, title: req.body.title }) });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/conversations/:id',
    requirePermission('ai.use'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getConversation({ auth: req.auth, conversationId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  /* ---------- chat (SSE) ---------- */
  router.post(
    '/conversations/:id/messages',
    requirePermission('ai.use'),
    validate('params', idParamSchema),
    validate('body', chatMessageSchema),
    async (req, res, next) => {
      // Server-Sent Events so the desktop can render the user message, tool
      // activity and the final answer as they happen.
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      try {
        const result = await service.chat({
          auth: req.auth,
          conversationId: req.params.id,
          content: req.body.content,
          requestId: req.requestId,
          ip: req.ip,
        });
        sse(res, 'user', { message: result.userMessage });
        for (const call of result.toolCalls) sse(res, 'tool', call);
        sse(res, 'answer', { message: result.assistantMessage });
        sse(res, 'done', {});
      } catch (err) {
        // Errors inside the stream still reach the client as events.
        sse(res, 'error', {
          code: err.code ?? 'INTERNAL',
          message: err.status ? err.message : 'Something went wrong',
        });
        if (!err.status) next(err); // centralized logger picks up 500s
      } finally {
        res.end();
      }
    },
  );

  /* ---------- direct tool execution ---------- */
  router.post(
    '/tools/:name/execute',
    requirePermission('ai.use'),
    validate('params', toolNameParamSchema),
    validate('body', toolExecuteSchema),
    async (req, res, next) => {
      try {
        const result = await service.executeTool({
          auth: req.auth,
          toolName: req.params.name,
          args: req.body.arguments,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) { next(err); }
    },
  );

  /* ---------- recommendations (human-approval queue) ---------- */
  router.get(
    '/recommendations',
    requirePermission('ai.use'),
    validate('query', recommendationQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, total } = await service.listRecommendations({
          auth: req.auth,
          status: req.query.status,
          kind: req.query.kind,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination: { page: req.query.page, pageSize: req.query.pageSize, total, totalPages: Math.ceil(total / req.query.pageSize) } } });
      } catch (err) { next(err); }
    },
  );

  const decide = (decision) => [
    requirePermission('ai.actions.approve'),
    validate('params', idParamSchema),
    validate('body', recommendationDecisionSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.decideRecommendation({
            auth: req.auth,
            recommendationId: req.params.id,
            decision,
            note: req.body.note,
            requestId: req.requestId,
            ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  ];
  router.post('/recommendations/:id/approve', ...decide('approved'));
  router.post('/recommendations/:id/reject', ...decide('rejected'));

  /* ---------- automated reports ---------- */
  router.post(
    '/reports/generate',
    requirePermission('ai.use'),
    validate('body', reportGenerateSchema),
    async (req, res, next) => {
      try {
        res.status(201).json({
          data: await service.generateReport({
            auth: req.auth,
            period: req.body.period,
            requestId: req.requestId,
            ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/reports',
    requirePermission('ai.use'),
    async (req, res, next) => {
      try { res.json({ data: await service.listReports({ auth: req.auth }) }); }
      catch (err) { next(err); }
    },
  );

  return router;
}
