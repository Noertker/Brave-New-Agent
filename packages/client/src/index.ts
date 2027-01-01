import type {
  AuditPolicy,
  AuditResponse,
  ChatMessage,
  StreamDeltaEvent,
  StreamDoneEvent,
  StreamErrorEvent,
  StreamStageEvent,
  TurnContext,
} from "@bna/shared";

export interface StreamTurnOptions {
  /** Customer backend proxy URL (recommended, e.g. "/api/projects/123/coach") or BNA /v1/turn/stream URL. */
  endpoint: string;
  userMessage: string;
  templateId?: string;
  history?: ChatMessage[];
  context?: TurnContext;
  traceId?: string;
  /** Anonymous, ephemeral single-chat ID (no user identity). */
  chatSessionId?: string;
  auditPolicy?: AuditPolicy;
  /** Optional Bearer key (use only server-side or for demos; in browsers prefer a backend proxy). */
  apiKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onStage?: (ev: StreamStageEvent) => void;
  onDelta?: (ev: StreamDeltaEvent) => void;
  onDone?: (ev: StreamDoneEvent) => void;
  onError?: (ev: StreamErrorEvent) => void;
}

export interface StreamTurnResult {
  response: AuditResponse;
  stages: StreamStageEvent[];
  deltas: string[];
}

/**
 * Framework-agnostic SSE client for Brave New Agent's POST /v1/turn/stream.
 * Automatically falls back to plain JSON responses if a customer proxy calls /v1/turn.
 */
export async function streamBnaTurn(opts: StreamTurnOptions): Promise<StreamTurnResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    ...(opts.headers ?? {}),
  };
  if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }

  const res = await fetchFn(opts.endpoint, {
    method: "POST",
    headers,
    signal: opts.signal,
    body: JSON.stringify({
      templateId: opts.templateId ?? "edtech-socratic-coach",
      userMessage: opts.userMessage,
      history: opts.history,
      context: opts.context,
      traceId: opts.traceId,
      chatSessionId: opts.chatSessionId,
      auditPolicy: opts.auditPolicy,
    }),
  });

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      detail = body.error || body.message || detail;
    } catch {
      // ignore parse errors
    }
    throw new Error(`BNA request failed: ${detail}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    const response = (await res.json()) as AuditResponse;
    const doneEv: StreamDoneEvent = {
      event: "done",
      response,
      ts: response.completedAt ?? Date.now(),
    };
    opts.onDone?.(doneEv);
    return { response, stages: [], deltas: [response.finalReply] };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const stages: StreamStageEvent[] = [];
  const deltas: string[] = [];
  let finalResponse: AuditResponse | undefined;
  let streamError: StreamErrorEvent | undefined;

  const processBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
    } catch {
      return;
    }
    const kind = (parsed.event as string | undefined) ?? eventName;
    if (kind === "stage") {
      const ev = parsed as unknown as StreamStageEvent;
      stages.push(ev);
      opts.onStage?.(ev);
    } else if (kind === "delta") {
      const ev = parsed as unknown as StreamDeltaEvent;
      deltas.push(ev.text);
      opts.onDelta?.(ev);
    } else if (kind === "done") {
      const ev = parsed as unknown as StreamDoneEvent;
      finalResponse = ev.response;
      opts.onDone?.(ev);
    } else if (kind === "error") {
      const ev = parsed as unknown as StreamErrorEvent;
      streamError = ev;
      opts.onError?.(ev);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (block.trim()) processBlock(block);
    }
  }
  if (buffer.trim()) processBlock(buffer);

  if (streamError && !finalResponse) {
    throw new Error(streamError.message || streamError.error);
  }
  if (!finalResponse) {
    throw new Error("BNA stream ended without a done event");
  }
  return { response: finalResponse, stages, deltas };
}

export type {
  AuditResponse,
  ChatMessage,
  StreamDeltaEvent,
  StreamDoneEvent,
  StreamErrorEvent,
  StreamStageEvent,
  TurnContext,
};
