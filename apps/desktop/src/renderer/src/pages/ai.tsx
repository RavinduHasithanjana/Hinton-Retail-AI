import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Brain,
  CheckCircle2,
  ClipboardCheck,
  FileBarChart,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react';
import { API_URL, api, getAccessToken } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { formatBusinessDateTime } from '@hinton/shared-utils';
import { Badge, Button, Card, Input, Skeleton } from '@/components/ui';

interface ToolCall {
  tool: string;
  arguments: Record<string, unknown>;
  rowCount: number;
  latencyMs: number;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  answerKind?: string;
  toolCalls?: ToolCall[];
  createdAt?: string;
}

interface ConversationRow {
  id: string;
  title: string;
  isSystem: boolean;
  messageCount: number;
  updatedAt: string;
}

interface RecommendationRow {
  id: string;
  kind: string;
  status: 'pending' | 'approved' | 'rejected';
  payload: {
    productName?: string;
    sku?: string;
    proposedQty?: string | number;
    rationale?: string;
    [key: string]: unknown;
  };
  actedByName?: string | null;
  actedAt?: string | null;
  actedNote?: string | null;
  createdAt: string;
}

interface ReportRow {
  id: string;
  title: string;
  summary: string | null;
  answerKind: string | null;
  updatedAt: string;
}

interface ToolCatalogEntry {
  name: string;
  description: string;
  permission: string;
}

type AiTab = 'chat' | 'recommendations' | 'reports';

const KIND_BADGE: Record<string, string> = {
  actuals: 'border-blue-300 text-blue-600',
  forecast: 'border-violet-300 text-violet-600',
  recommendation: 'border-amber-300 text-amber-600',
  explanation: 'border-border text-muted',
};

/**
 * Consume the SSE chat endpoint with fetch (EventSource cannot POST or send
 * the Authorization header). Events arrive as `event: <name>` + `data: <json>`
 * pairs; we render the user echo, tool activity and the final answer as they
 * land.
 */
async function streamChat(
  conversationId: string,
  content: string,
  onEvent: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const res = await fetch(`${API_URL}/ai/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(getAccessToken() ? { Authorization: `Bearer ${getAccessToken()}` } : {}),
    },
    body: JSON.stringify({ content }),
  });
  if (!res.ok || !res.body) {
    let code = 'NETWORK';
    let message = 'Chat failed';
    try {
      const errBody = (await res.json()) as { error?: { code?: string; message?: string } };
      code = errBody.error?.code ?? code;
      message = errBody.error?.message ?? message;
    } catch {
      /* non-JSON */
    }
    onEvent('error', { code, message });
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let event = 'message';
      let data = '{}';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      try {
        onEvent(event, JSON.parse(data) as Record<string, unknown>);
      } catch {
        /* malformed frame — skip */
      }
    }
  }
}

/** Phase 6 — Hinton AI: chat assistant, recommendation approvals, reports. */
export function AiPage(): React.JSX.Element {
  const [tab, setTab] = useState<AiTab>('chat');
  const { hasPermission } = useAuthStore();
  const canApprove = hasPermission('ai.actions.approve');
  const queryClient = useQueryClient();

  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [thinking, setThinking] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [pendingTools, setPendingTools] = useState<ToolCall[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  const conversationsQ = useQuery({
    queryKey: ['ai', 'conversations'],
    queryFn: () => api<ConversationRow[]>('/ai/conversations'),
  });
  const toolsQ = useQuery({
    queryKey: ['ai', 'tools'],
    queryFn: () => api<ToolCatalogEntry[]>('/ai/tools'),
  });

  const detailQ = useQuery({
    queryKey: ['ai', 'conversation', activeId],
    queryFn: () => api<{ messages: ChatMessage[] }>(`/ai/conversations/${activeId}`),
    enabled: Boolean(activeId) && tab === 'chat',
  });

  useEffect(() => {
    if (tab === 'chat' && detailQ.data?.data) {
      setMessages(detailQ.data.data.messages ?? []);
    }
  }, [detailQ.data, tab]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, pendingTools]);

  const createConversationMut = useMutation({
    mutationFn: (title?: string) =>
      api<ConversationRow>('/ai/conversations', { method: 'POST', body: { title } }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] });
      setMessages([]);
      setPendingTools([]);
      setStreamError(null);
      setActiveId(res.data.id);
    },
  });

  const send = async () => {
    const content = draft.trim();
    if (!content || thinking) return;
    let conversationId = activeId;
    if (!conversationId) {
      const created = await api<ConversationRow>('/ai/conversations', {
        method: 'POST',
        body: { title: content.slice(0, 60) },
      });
      conversationId = created.data.id;
      setActiveId(conversationId);
      void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] });
    }
    setDraft('');
    setStreamError(null);
    setPendingTools([]);
    setMessages((m) => [
      ...m,
      { id: `local-${Date.now()}`, role: 'user', content },
    ]);
    setThinking(true);
    await streamChat(conversationId, content, (event, data) => {
      if (event === 'user') {
        const msg = (data as { message?: ChatMessage }).message;
        if (msg) {
          setMessages((m) => [
            ...m.filter((x) => !x.id.startsWith('local-')),
            msg,
          ]);
        }
      } else if (event === 'tool') {
        setPendingTools((t) => [...t, data as unknown as ToolCall]);
      } else if (event === 'answer') {
        const msg = (data as { message?: ChatMessage }).message;
        if (msg) {
          setMessages((m) => [...m, msg]);
          setPendingTools([]);
        }
      } else if (event === 'error') {
        setStreamError(String(data.message ?? 'Something went wrong'));
      }
    });
    setThinking(false);
    void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] });
  };

  const llmNarration = toolsQ.data?.meta?.llmNarration ?? false;
  const catalog = toolsQ.data?.data ?? [];
  const conversations = conversationsQ.data?.data ?? [];
  const activeTitle = conversations.find((c) => c.id === activeId)?.title ?? 'New conversation';

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <Brain className="h-5 w-5 text-primary" aria-hidden /> Hinton AI
          </h1>
          <p className="text-sm text-muted">
            Every figure is computed from your own records — forecasts and proposals are clearly
            labelled, and nothing changes without your approval
            {llmNarration ? ' (narration layer active)' : ''}.
          </p>
        </div>
        <div className="flex gap-1">
          {(
            [
              ['chat', 'Chat', <MessageSquare key="c" className="h-4 w-4" />],
              ['recommendations', 'Recommendations', <ClipboardCheck key="r" className="h-4 w-4" />],
              ['reports', 'Reports', <FileBarChart key="f" className="h-4 w-4" />],
            ] as const
          ).map(([key, label, icon]) => (
            <Button key={key} size="sm" variant={tab === key ? 'default' : 'ghost'} onClick={() => setTab(key)}>
              {icon} {label}
            </Button>
          ))}
        </div>
      </div>

      {tab === 'chat' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_1fr]">
          {/* Conversation list */}
          <Card className="flex max-h-[70vh] flex-col p-2">
            <div className="flex items-center justify-between px-2 py-1">
              <span className="text-xs font-semibold uppercase text-muted">Conversations</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => createConversationMut.mutate(undefined)}
                aria-label="New conversation"
              >
                <Plus className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto">
              {conversationsQ.isLoading && <div className="p-2"><Skeleton className="h-14 w-full" /></div>}
              {conversations
                .filter((c) => !c.isSystem)
                .map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => { setActiveId(c.id); setStreamError(null); }}
                    className={`w-full truncate rounded-md px-2 py-2 text-left text-xs ${
                      c.id === activeId ? 'bg-primary/10 font-medium text-primary' : 'text-muted hover:bg-background'
                    }`}
                  >
                    <div className="truncate">{c.title}</div>
                    <div className="text-[10px] opacity-70">{c.messageCount} msg · {c.updatedAt?.slice(0, 10)}</div>
                  </button>
                ))}
            </div>
          </Card>

          {/* Chat panel */}
          <Card className="flex max-h-[70vh] flex-col">
            <div className="border-b border-border px-4 py-2 text-sm font-semibold">{activeTitle}</div>
            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {messages.length === 0 && !thinking && (
                <div className="flex flex-col items-center gap-2 py-10 text-center text-muted">
                  <Brain className="h-8 w-8" aria-hidden />
                  <p className="max-w-md text-sm">
                    Ask anything about your business: “How were sales today?”, “What should I
                    reorder?”, “Cash flow for the next 30 days”, “Any risks?”
                  </p>
                  <div className="mt-2 flex max-w-lg flex-wrap justify-center gap-1">
                    {catalog.slice(0, 8).map((t) => (
                      <Badge key={t.name} className="max-w-48 truncate" title={t.description}>
                        {t.name}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
              {messages.map((m) => (
                <div key={m.id} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
                  <div
                    className={`max-w-[85%] rounded-lg px-3 py-2 text-sm ${
                      m.role === 'user'
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-border bg-card'
                    }`}
                  >
                    {m.role === 'assistant' && m.answerKind && (
                      <div className="mb-1">
                        <Badge className={KIND_BADGE[m.answerKind] ?? ''}>{m.answerKind}</Badge>
                      </div>
                    )}
                    <p className="whitespace-pre-wrap">{m.content}</p>
                    {m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {m.toolCalls?.map((t, i) => (
                          <span key={i} className="rounded bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted">
                            {t.tool} · {t.rowCount} rows · {t.latencyMs}ms
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {pendingTools.map((t, i) => (
                <div key={`pending-${i}`} className="flex items-center gap-2 text-xs text-muted">
                  <RefreshCw className="h-3 w-3 animate-spin" aria-hidden />
                  Running {t.tool}…
                </div>
              ))}
              {thinking && (
                <div className="flex items-center gap-2 text-xs text-muted">
                  <RefreshCw className="h-3 w-3 animate-spin" aria-hidden /> Hinton is thinking…
                </div>
              )}
              {streamError && (
                <p className="flex items-center gap-1 text-xs text-red-500">
                  <ShieldAlert className="h-3.5 w-3.5" aria-hidden /> {streamError}
                </p>
              )}
              <div ref={bottomRef} />
            </div>
            <form
              className="flex gap-2 border-t border-border p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Ask about sales, stock, cash, customers…"
                disabled={thinking}
                aria-label="Message"
              />
              <Button type="submit" size="icon" disabled={thinking || !draft.trim()} aria-label="Send">
                <Send className="h-4 w-4" />
              </Button>
            </form>
          </Card>
        </div>
      )}

      {tab === 'recommendations' && <RecommendationsTab canApprove={canApprove} />}
      {tab === 'reports' && <ReportsTab />}
    </div>
  );
}

function RecommendationsTab({ canApprove }: { canApprove: boolean }): React.JSX.Element {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected'>('pending');

  const recsQ = useQuery({
    queryKey: ['ai', 'recommendations', status],
    queryFn: () => api<RecommendationRow[]>(`/ai/recommendations?status=${status}&pageSize=50`),
  });

  const decideMut = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approved' | 'rejected' }) =>
      api(`/ai/recommendations/${id}/${decision === 'approved' ? 'approve' : 'reject'}`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['ai', 'recommendations'] }),
  });

  const rows = recsQ.data?.data ?? [];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <div className="flex gap-1">
          {(['pending', 'approved', 'rejected'] as const).map((s) => (
            <Button key={s} size="sm" variant={status === s ? 'default' : 'ghost'} onClick={() => setStatus(s)}>
              {s}
            </Button>
          ))}
        </div>
      </div>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Proposal</th>
                <th className="px-4 py-2 font-medium">Evidence</th>
                <th className="px-4 py-2 font-medium">Raised</th>
                {status === 'pending' && canApprove && <th className="px-4 py-2 text-right font-medium">Decision</th>}
              </tr>
            </thead>
            <tbody>
              {recsQ.isLoading && (
                <tr><td colSpan={4} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
              )}
              {rows.map((r) => (
                <tr key={r.id} className="border-b border-border/60">
                  <td className="px-4 py-2">
                    <Badge className={r.kind === 'reorder' ? 'border-amber-300 text-amber-600' : ''}>{r.kind}</Badge>
                    <div className="mt-1 font-medium">
                      {r.payload.productName ?? r.kind}
                      {r.payload.proposedQty !== undefined && (
                        <span className="text-muted"> — order {String(r.payload.proposedQty)}</span>
                      )}
                    </div>
                  </td>
                  <td className="max-w-72 px-4 py-2 text-xs text-muted">{r.payload.rationale ?? '—'}</td>
                  <td className="px-4 py-2 text-xs text-muted">{formatBusinessDateTime(r.createdAt)}</td>
                  {status === 'pending' && canApprove && (
                    <td className="px-4 py-2 text-right">
                      <div className="flex justify-end gap-1">
                        <Button size="sm" onClick={() => decideMut.mutate({ id: r.id, decision: 'approved' })}>
                          <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                        </Button>
                        <Button size="sm" variant="destructive" onClick={() => decideMut.mutate({ id: r.id, decision: 'rejected' })}>
                          <X className="h-3.5 w-3.5" /> Reject
                        </Button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {!recsQ.isLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-muted">
                    No {status} recommendations. Ask “What should I reorder?” in chat to generate proposals.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function ReportsTab(): React.JSX.Element {
  const queryClient = useQueryClient();
  const reportsQ = useQuery({
    queryKey: ['ai', 'reports'],
    queryFn: () => api<ReportRow[]>('/ai/reports'),
  });
  const [openId, setOpenId] = useState<string | null>(null);

  const detailQ = useQuery({
    queryKey: ['ai', 'conversation', openId, 'report'],
    queryFn: () => api<{ messages: ChatMessage[] }>(`/ai/conversations/${openId}`),
    enabled: Boolean(openId),
  });

  const generateMut = useMutation({
    mutationFn: (period: 'daily' | 'weekly' | 'monthly') =>
      api('/ai/reports/generate', { method: 'POST', body: { period } }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['ai', 'reports'] });
      const conv = (res.data as { conversationId?: string }).conversationId;
      if (conv) setOpenId(conv);
    },
  });

  const reports = reportsQ.data?.data ?? [];

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[300px_1fr]">
      <Card className="flex max-h-[70vh] flex-col p-2">
        <div className="grid grid-cols-3 gap-1 p-1">
          {(['daily', 'weekly', 'monthly'] as const).map((p) => (
            <Button
              key={p}
              size="sm"
              variant="outline"
              disabled={generateMut.isPending}
              onClick={() => generateMut.mutate(p)}
            >
              {generateMut.isPending && generateMut.variables === p ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : (
                <Plus className="h-3.5 w-3.5" aria-hidden />
              )}
              {p}
            </Button>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto">
          {reportsQ.isLoading && <div className="p-2"><Skeleton className="h-12 w-full" /></div>}
          {reports.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setOpenId(r.id)}
              className={`w-full rounded-md px-2 py-2 text-left text-xs ${
                r.id === openId ? 'bg-primary/10 font-medium text-primary' : 'text-muted hover:bg-background'
              }`}
            >
              <div className="truncate font-medium">{r.title}</div>
              <div className="text-[10px] opacity-70">{r.updatedAt?.slice(0, 16).replace('T', ' ')}</div>
            </button>
          ))}
          {reports.length === 0 && !reportsQ.isLoading && (
            <p className="p-3 text-center text-xs text-muted">
              No reports yet — generate a daily, weekly or monthly report.
            </p>
          )}
        </div>
      </Card>
      <Card className="max-h-[70vh] overflow-y-auto p-4">
        {!openId && <p className="py-10 text-center text-sm text-muted">Select a report to view it.</p>}
        {openId && detailQ.isLoading && <Skeleton className="h-40 w-full" />}
        {openId && detailQ.data?.data && (
          <div className="space-y-2">
            {(detailQ.data.data.messages ?? []).map((m) => (
              <div key={m.id}>
                {m.answerKind && <Badge className={KIND_BADGE[m.answerKind] ?? ''}>{m.answerKind}</Badge>}
                <p className="mt-1 whitespace-pre-wrap text-sm">{m.content}</p>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
