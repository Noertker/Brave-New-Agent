/**
 * Standalone, zero-dependency Shadow-DOM Web Component (<bna-chat>) and
 * interactive /embed studio served directly from Brave New Agent.
 *
 * Customers can embed <bna-chat> via a single <script src=".../widget/bna-chat.js">
 * pointing at either their own secure backend proxy (recommended) or directly at
 * BNA's POST /v1/turn/stream endpoint for demos.
 */

export function renderChatWidgetJs(): string {
  return `// SPDX-License-Identifier: MIT
// Brave New Agent <bna-chat> Standalone Widget (MIT Licensed)
(() => {
  if (customElements.get("bna-chat")) return;

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderSafeMarkdown(raw) {
    const text = String(raw || "");
    const lines = text.split(/\\r?\\n/);
    const out = [];
    let inUl = false;
    let inOl = false;
    let inCode = false;
    let codeLines = [];

    const closeLists = () => {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (inOl) { out.push("</ol>"); inOl = false; }
    };

    const formatInline = (s) => {
      let h = escapeHtml(s);
      // Inline code
      h = h.replace(/\`([^\`]+)\`/g, "<code>$1</code>");
      // Bold
      h = h.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
      // Italic
      h = h.replace(/(^|[^*])\\*([^*]+)\\*(?!\\*)/g, "$1<em>$2</em>");
      // Markdown links [label](https://...)
      h = h.replace(
        /\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
      );
      // Bare https URLs not already inside an attribute or tag
      h = h.replace(
        /(^|[\\s(])(https?:\\/\\/[^\\s<)"']+)/g,
        '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>'
      );
      return h;
    };

    for (const line of lines) {
      if (line.trim().startsWith("\`\`\`")) {
        closeLists();
        if (!inCode) {
          inCode = true;
          codeLines = [];
        } else {
          out.push("<pre><code>" + escapeHtml(codeLines.join("\\n")) + "</code></pre>");
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeLines.push(line);
        continue;
      }
      const ulMatch = line.match(/^\\s*[-*]\\s+(.+)$/);
      if (ulMatch) {
        if (inOl) { out.push("</ol>"); inOl = false; }
        if (!inUl) { out.push("<ul>"); inUl = true; }
        out.push("<li>" + formatInline(ulMatch[1]) + "</li>");
        continue;
      }
      const olMatch = line.match(/^\\s*\\d+\\.\\s+(.+)$/);
      if (olMatch) {
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (!inOl) { out.push("<ol>"); inOl = true; }
        out.push("<li>" + formatInline(olMatch[1]) + "</li>");
        continue;
      }
      closeLists();
      if (!line.trim()) {
        out.push('<div class="bna-spacer"></div>');
      } else {
        out.push("<p>" + formatInline(line) + "</p>");
      }
    }
    if (inCode) {
      out.push("<pre><code>" + escapeHtml(codeLines.join("\\n")) + "</code></pre>");
    }
    closeLists();
    return out.join("");
  }

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  function formatFullTime(ts) {
    try {
      return new Date(ts).toLocaleString();
    } catch {
      return String(ts);
    }
  }

  function formatDuration(ms) {
    if (ms == null || !Number.isFinite(ms)) return "";
    if (ms < 1000) return Math.round(ms) + "ms";
    return (ms / 1000).toFixed(1) + "s";
  }

  function parseStarterPrompts(raw) {
    if (!raw) return [];
    const trimmed = String(raw).trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
      } catch {
        return [];
      }
    }
    return trimmed.split("|").map((s) => s.trim()).filter(Boolean);
  }

  const STYLES = \`
    :host {
      --bna-accent: #2563eb;
      --bna-accent-soft: rgba(37, 99, 235, 0.12);
      --bna-bg: #ffffff;
      --bna-surface: #f8fafc;
      --bna-surface-2: #f1f5f9;
      --bna-border: #e2e8f0;
      --bna-text: #0f172a;
      --bna-muted: #64748b;
      --bna-user-bg: var(--bna-accent);
      --bna-user-text: #ffffff;
      --bna-ok: #16a34a;
      --bna-warn: #d97706;
      --bna-danger: #dc2626;
      --bna-radius: 16px;
      display: block;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      color: var(--bna-text);
    }
    :host([theme="dark"]) {
      --bna-accent: #60a5fa;
      --bna-accent-soft: rgba(96, 165, 250, 0.14);
      --bna-bg: #0b1020;
      --bna-surface: #121a30;
      --bna-surface-2: #192340;
      --bna-border: #253254;
      --bna-text: #e6ecff;
      --bna-muted: #93a3c7;
      --bna-user-bg: #2563eb;
      --bna-user-text: #ffffff;
      --bna-ok: #4ade80;
      --bna-warn: #fbbf24;
      --bna-danger: #f87171;
    }
    * { box-sizing: border-box; }
    .shell {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 460px;
      background: var(--bna-bg);
      border: 1px solid var(--bna-border);
      border-radius: var(--bna-radius);
      overflow: hidden;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px;
      background: var(--bna-surface);
      border-bottom: 1px solid var(--bna-border);
    }
    .header-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: var(--bna-ok);
      box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.16);
      flex: 0 0 auto;
    }
    .dot.busy {
      background: var(--bna-accent);
      animation: bna-pulse 1.2s ease-in-out infinite;
    }
    @keyframes bna-pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.25); opacity: 0.65; }
    }
    .title {
      font-size: 14px;
      font-weight: 650;
      margin: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .subtitle {
      font-size: 12px;
      color: var(--bna-muted);
      margin: 2px 0 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .icon-btn {
      background: transparent;
      border: 1px solid var(--bna-border);
      color: var(--bna-muted);
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
      transition: background 0.15s, color 0.15s;
      flex: 0 0 auto;
    }
    .icon-btn:hover { background: var(--bna-surface-2); color: var(--bna-text); }
    .messages {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      scroll-behavior: smooth;
    }
    .empty {
      margin: auto;
      text-align: center;
      max-width: 420px;
      padding: 18px 8px;
    }
    .empty h3 { margin: 0 0 6px; font-size: 16px; font-weight: 650; }
    .empty p { margin: 0 0 14px; font-size: 13px; color: var(--bna-muted); line-height: 1.5; }
    .chips {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 8px;
    }
    .chip {
      background: var(--bna-surface);
      border: 1px solid var(--bna-border);
      color: var(--bna-text);
      border-radius: 999px;
      padding: 7px 12px;
      font-size: 12px;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .chip:hover { border-color: var(--bna-accent); background: var(--bna-accent-soft); }
    .row { display: flex; flex-direction: column; max-width: 86%; }
    .row.user { align-self: flex-end; align-items: flex-end; }
    .row.assistant { align-self: flex-start; align-items: flex-start; }
    .thinking-card {
      margin-bottom: 6px;
      background: var(--bna-surface);
      border: 1px solid var(--bna-border);
      border-radius: 12px;
      font-size: 12px;
      color: var(--bna-muted);
      max-width: 100%;
    }
    .thinking-card summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      user-select: none;
    }
    .thinking-card summary::-webkit-details-marker { display: none; }
    .spinner {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      border: 2px solid var(--bna-border);
      border-top-color: var(--bna-accent);
      animation: bna-spin 0.8s linear infinite;
      flex: 0 0 auto;
    }
    @keyframes bna-spin { to { transform: rotate(360deg); } }
    .check { color: var(--bna-ok); font-weight: 700; }
    .check.warn { color: var(--bna-warn); }
    .check.danger { color: var(--bna-danger); }
    .stage-list {
      border-top: 1px solid var(--bna-border);
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .stage-item {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      font-size: 11px;
    }
    .stage-time {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--bna-muted);
      flex: 0 0 auto;
    }
    .bubble {
      padding: 11px 14px;
      border-radius: 14px;
      font-size: 14px;
      line-height: 1.55;
      word-break: break-word;
    }
    .row.user .bubble {
      background: var(--bna-user-bg);
      color: var(--bna-user-text);
      border-bottom-right-radius: 4px;
    }
    .row.assistant .bubble {
      background: var(--bna-surface);
      border: 1px solid var(--bna-border);
      border-bottom-left-radius: 4px;
    }
    .bubble p { margin: 0 0 6px; }
    .bubble p:last-child { margin-bottom: 0; }
    .bubble ul, .bubble ol { margin: 4px 0 8px; padding-left: 20px; }
    .bubble li { margin-bottom: 3px; }
    .bubble code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      padding: 1px 5px;
      border-radius: 5px;
      background: var(--bna-surface-2);
    }
    .bubble pre {
      margin: 6px 0;
      padding: 10px;
      border-radius: 8px;
      background: var(--bna-surface-2);
      overflow-x: auto;
    }
    .bubble pre code { padding: 0; background: transparent; }
    .bubble a { color: var(--bna-accent); text-decoration: underline; }
    .bna-spacer { height: 6px; }
    .cursor {
      display: inline-block;
      width: 7px;
      height: 14px;
      margin-left: 3px;
      vertical-align: text-bottom;
      background: var(--bna-accent);
      border-radius: 2px;
      animation: bna-blink 0.9s steps(2, start) infinite;
    }
    @keyframes bna-blink { to { visibility: hidden; } }
    .meta {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 4px;
      font-size: 11px;
      color: var(--bna-muted);
    }
    .badge {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--bna-border);
      background: var(--bna-surface-2);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .badge.PASS { color: var(--bna-ok); }
    .badge.MODIFY, .badge.FLAG, .badge.ESCALATE { color: var(--bna-warn); }
    .badge.BLOCK { color: var(--bna-danger); }
    .escalate-banner {
      margin-top: 6px;
      padding: 8px 10px;
      border-radius: 10px;
      background: rgba(217, 119, 6, 0.12);
      border: 1px solid rgba(217, 119, 6, 0.35);
      color: var(--bna-text);
      font-size: 12px;
    }
    .composer {
      display: flex;
      align-items: flex-end;
      gap: 8px;
      padding: 12px 14px;
      background: var(--bna-surface);
      border-top: 1px solid var(--bna-border);
    }
    textarea {
      flex: 1 1 auto;
      resize: none;
      min-height: 40px;
      max-height: 120px;
      padding: 9px 12px;
      border-radius: 12px;
      border: 1px solid var(--bna-border);
      background: var(--bna-bg);
      color: var(--bna-text);
      font: inherit;
      font-size: 14px;
      line-height: 1.4;
      outline: none;
    }
    textarea:focus { border-color: var(--bna-accent); }
    .send-btn {
      height: 40px;
      padding: 0 16px;
      border-radius: 12px;
      border: none;
      background: var(--bna-accent);
      color: #ffffff;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      transition: opacity 0.15s;
      flex: 0 0 auto;
    }
    .send-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .send-btn.stop { background: var(--bna-danger); }
    .footer-note {
      text-align: center;
      font-size: 11px;
      color: var(--bna-muted);
      padding: 0 14px 8px;
      background: var(--bna-surface);
    }
  \`;

  class BnaChatElement extends HTMLElement {
    static get observedAttributes() {
      return [
        "endpoint",
        "api-key",
        "template-id",
        "title",
        "subtitle",
        "placeholder",
        "theme",
        "show-audit",
        "show-timestamps",
        "starter-prompts",
      ];
    }

    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._messages = [];
      this._context = undefined;
      this._headers = undefined;
      this._chatSessionId =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : "chat-" + Math.random().toString(36).slice(2);
      this._chatStatus = "active";
      this._terminated = false;
      this._streaming = false;
      this._abort = null;
      this._timer = null;
      this._renderShell();
    }

    get context() { return this._context; }
    set context(val) { this._context = val; }

    get headers() { return this._headers; }
    set headers(val) { this._headers = val; }

    get messages() { return this._messages.slice(); }

    connectedCallback() {
      this._syncHeaderAndEmpty();
    }

    attributeChangedCallback() {
      if (this.shadowRoot) this._syncHeaderAndEmpty();
    }

    reset() {
      if (this._abort) this._abort.abort();
      this._streaming = false;
      this._terminated = false;
      this._chatStatus = "active";
      this._chatSessionId =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : "chat-" + Math.random().toString(36).slice(2);
      this._clearTimer();
      this._messages = [];
      this._renderMessages();
      this._syncBusy();
    }

    _attr(name, fallback) {
      const v = this.getAttribute(name);
      return v !== null && v !== "" ? v : fallback;
    }

    _boolAttr(name, fallback) {
      const v = this.getAttribute(name);
      if (v === null) return fallback;
      return v !== "false" && v !== "0";
    }

    _renderShell() {
      this.shadowRoot.innerHTML = \`
        <style>\${STYLES}</style>
        <div class="shell">
          <div class="header">
            <div class="header-left">
              <span class="dot" id="dot"></span>
              <div style="min-width:0">
                <h2 class="title" id="title"></h2>
                <p class="subtitle" id="subtitle"></p>
              </div>
            </div>
            <button class="icon-btn" id="resetBtn" type="button">New chat</button>
          </div>
          <div class="messages" id="messages"></div>
          <div class="composer">
            <textarea id="input" rows="1"></textarea>
            <button class="send-btn" id="sendBtn" type="button">Send</button>
          </div>
          <div class="footer-note">Audited in real time by Brave New Agent</div>
        </div>
      \`;

      this.$dot = this.shadowRoot.getElementById("dot");
      this.$title = this.shadowRoot.getElementById("title");
      this.$subtitle = this.shadowRoot.getElementById("subtitle");
      this.$messages = this.shadowRoot.getElementById("messages");
      this.$input = this.shadowRoot.getElementById("input");
      this.$sendBtn = this.shadowRoot.getElementById("sendBtn");
      this.$resetBtn = this.shadowRoot.getElementById("resetBtn");

      this.$resetBtn.addEventListener("click", () => this.reset());
      this.$sendBtn.addEventListener("click", () => {
        if (this._streaming) {
          if (this._abort) this._abort.abort();
        } else {
          this.sendMessage(this.$input.value);
        }
      });
      this.$input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (!this._streaming) this.sendMessage(this.$input.value);
        }
      });
      this.$input.addEventListener("input", () => {
        this.$input.style.height = "auto";
        this.$input.style.height = Math.min(this.$input.scrollHeight, 120) + "px";
      });
    }

    _syncHeaderAndEmpty() {
      if (!this.$title) return;
      this.$title.textContent = this._attr("title", "AI Assistant");
      const sub = this._attr("subtitle", "Real-time safety & policy audited");
      this.$subtitle.textContent = sub;
      this.$subtitle.style.display = sub ? "block" : "none";
      this.$input.placeholder = this._attr("placeholder", "Ask a question…");
      this._renderMessages();
    }

    _syncBusy() {
      if (!this.$dot) return;
      this.$dot.classList.toggle("busy", this._streaming);
      this.$sendBtn.textContent = this._streaming ? "Stop" : "Send";
      this.$sendBtn.classList.toggle("stop", this._streaming);
      this.$input.disabled = this._terminated;
      this.$sendBtn.disabled = this._terminated;
      if (this._terminated) {
        this.$input.placeholder = "Chat ended — please check in with a parent or support team.";
      }
    }

    _clearTimer() {
      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
      }
    }

    _renderMessages() {
      if (!this.$messages) return;
      const showTimestamps = this._boolAttr("show-timestamps", true);
      const showAudit = this._boolAttr("show-audit", true);

      if (this._messages.length === 0) {
        const chips = parseStarterPrompts(this.getAttribute("starter-prompts"));
        const chipsHtml = chips
          .map((c, idx) => '<button class="chip" type="button" data-chip="' + idx + '">' + escapeHtml(c) + "</button>")
          .join("");
        this.$messages.innerHTML = \`
          <div class="empty">
            <h3>\${escapeHtml(this._attr("title", "AI Assistant"))}</h3>
            <p>\${escapeHtml(this._attr("subtitle", "Ask anything within your project scope."))}</p>
            \${chipsHtml ? '<div class="chips">' + chipsHtml + "</div>" : ""}
          </div>
        \`;
        this.$messages.querySelectorAll("[data-chip]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const idx = Number(btn.getAttribute("data-chip"));
            if (chips[idx]) this.sendMessage(chips[idx]);
          });
        });
        return;
      }

      const html = this._messages.map((m) => {
        if (m.role === "user") {
          return \`
            <div class="row user">
              <div class="bubble">\${escapeHtml(m.content).replace(/\\n/g, "<br>")}</div>
              \${showTimestamps ? '<div class="meta"><span title="' + escapeHtml(formatFullTime(m.ts)) + '">' + escapeHtml(formatTime(m.ts)) + "</span></div>" : ""}
            </div>
          \`;
        }

        let thinkingHtml = "";
        if (showAudit && (m.streaming || (m.stages && m.stages.length > 0))) {
          const latest = m.stages && m.stages.length > 0 ? m.stages[m.stages.length - 1] : null;
          const elapsed = m.streaming
            ? formatDuration(Date.now() - m.startedAt)
            : formatDuration(m.timings ? m.timings.totalMs : (latest ? latest.elapsedMs : 0));
          const summaryIcon = m.streaming
            ? '<span class="spinner"></span>'
            : m.action === "BLOCK"
              ? '<span class="check danger">!</span>'
              : m.action === "ESCALATE" || m.action === "MODIFY"
                ? '<span class="check warn">✓</span>'
                : '<span class="check">✓</span>';
          const summaryText = m.streaming
            ? (latest ? latest.label : "Thinking…") + (elapsed ? " (" + elapsed + ")" : "")
            : "Thought for " + (elapsed || "0.1s") + (latest ? " · " + latest.label : "");
          const stagesHtml = (m.stages || [])
            .map((s) =>
              '<div class="stage-item"><span>' +
              escapeHtml(s.label) +
              (s.detail ? " — <em>" + escapeHtml(s.detail) + "</em>" : "") +
              '</span><span class="stage-time">' +
              escapeHtml(formatDuration(s.elapsedMs)) +
              " · " +
              escapeHtml(formatTime(s.ts)) +
              "</span></div>"
            )
            .join("");
          thinkingHtml = \`
            <details class="thinking-card" \${m.streaming ? "open" : ""}>
              <summary>\${summaryIcon}<span>\${escapeHtml(summaryText)}</span></summary>
              \${stagesHtml ? '<div class="stage-list">' + stagesHtml + "</div>" : ""}
            </details>
          \`;
        }

        const bubbleBody = m.content
          ? renderSafeMarkdown(m.content) + (m.streaming ? '<span class="cursor"></span>' : "")
          : m.streaming
            ? '<span style="color:var(--bna-muted)">Preparing verified response…</span>'
            : "";

        const escalateHtml = m.escalateToHuman
          ? '<div class="escalate-banner">Human handoff recommended — please check in with a parent, guide, or support specialist.</div>'
          : "";

        const metaParts = [];
        if (showTimestamps && !m.streaming) {
          metaParts.push('<span title="' + escapeHtml(formatFullTime(m.ts)) + '">' + escapeHtml(formatTime(m.ts)) + "</span>");
        }
        if (showAudit && m.action && !m.streaming) {
          metaParts.push('<span class="badge ' + escapeHtml(m.action) + '">' + escapeHtml(m.action) + "</span>");
        }

        return \`
          <div class="row assistant">
            \${thinkingHtml}
            \${bubbleBody ? '<div class="bubble">' + bubbleBody + "</div>" : ""}
            \${escalateHtml}
            \${metaParts.length ? '<div class="meta">' + metaParts.join("") + "</div>" : ""}
          </div>
        \`;
      }).join("");

      this.$messages.innerHTML = html;
      this.$messages.scrollTop = this.$messages.scrollHeight;
    }

    async sendMessage(rawText) {
      const text = String(rawText || "").trim();
      if (!text || this._streaming) return;

      const endpoint = this._attr("endpoint", "/v1/turn/stream");
      const templateId = this._attr("template-id", "roadschool-coach");
      const apiKey = this._attr("api-key", "");

      const history = this._messages
        .filter((m) => !m.streaming && m.content)
        .slice(-20)
        .map((m) => ({ role: m.role, content: m.content }));

      const now = Date.now();
      this._messages.push({ role: "user", content: text, ts: now });
      const assistantMsg = {
        role: "assistant",
        content: "",
        ts: now,
        startedAt: now,
        streaming: true,
        stages: [{ stage: "grounding", label: "Connecting…", ts: now, elapsedMs: 0 }],
        action: null,
        escalateToHuman: false,
        timings: null,
      };
      this._messages.push(assistantMsg);

      this.$input.value = "";
      this.$input.style.height = "auto";
      this._streaming = true;
      this._abort = new AbortController();
      this._syncBusy();
      this._renderMessages();

      this._clearTimer();
      this._timer = setInterval(() => {
        if (this._streaming) this._renderMessages();
      }, 250);

      try {
        const headers = Object.assign(
          { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
          this._headers || {}
        );
        if (apiKey) headers["Authorization"] = "Bearer " + apiKey;

        const payload = {
          templateId,
          userMessage: text,
          history,
          context: this._context,
          chatSessionId: this._chatSessionId,
        };

        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: this._abort.signal,
        });

        if (!res.ok) {
          let errMsg = "Request failed (" + res.status + ")";
          try {
            const j = await res.json();
            errMsg = j.error || j.message || errMsg;
          } catch {}
          throw new Error(errMsg);
        }

        const ctype = (res.headers.get("content-type") || "").toLowerCase();
        if (ctype.includes("text/event-stream") && res.body) {
          await this._consumeSse(res.body, assistantMsg);
        } else {
          const data = await res.json();
          assistantMsg.content = data.finalReply || "";
          assistantMsg.action = data.action || "PASS";
          assistantMsg.escalateToHuman = Boolean(data.escalateToHuman);
          assistantMsg.timings = data.timings || null;
          assistantMsg.ts = data.completedAt || (data.auditEvent && data.auditEvent.ts) || Date.now();
          if (data.chatStatus) this._chatStatus = data.chatStatus;
          if (data.shouldTerminate || data.chatStatus === "terminated") {
            this._terminated = true;
            this.dispatchEvent(new CustomEvent("bna:terminate", { detail: data, bubbles: true, composed: true }));
          }
          this.dispatchEvent(new CustomEvent("bna:turn", { detail: data, bubbles: true, composed: true }));
          if (assistantMsg.escalateToHuman) {
            this.dispatchEvent(new CustomEvent("bna:escalate", { detail: data, bubbles: true, composed: true }));
          }
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          if (!assistantMsg.content) assistantMsg.content = "(Response stopped)";
        } else {
          assistantMsg.content = "Sorry — I couldn't reach the coaching service right now. Please try again.";
          assistantMsg.action = "BLOCK";
          this.dispatchEvent(
            new CustomEvent("bna:error", {
              detail: { message: err instanceof Error ? err.message : String(err) },
              bubbles: true,
              composed: true,
            })
          );
        }
      } finally {
        assistantMsg.streaming = false;
        if (!assistantMsg.ts) assistantMsg.ts = Date.now();
        this._streaming = false;
        this._abort = null;
        this._clearTimer();
        this._syncBusy();
        this._renderMessages();
      }
    }

    async _consumeSse(stream, assistantMsg) {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let firstStageReceived = false;

      const handleBlock = (block) => {
        const lines = block.split(/\\r?\\n/);
        let eventName = "message";
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) return;
        let payload;
        try {
          payload = JSON.parse(dataLines.join("\\n"));
        } catch {
          return;
        }

        const kind = payload.event || eventName;
        if (kind === "stage") {
          if (!firstStageReceived) {
            assistantMsg.stages = [];
            firstStageReceived = true;
          }
          assistantMsg.stages.push(payload);
          this._renderMessages();
        } else if (kind === "delta") {
          assistantMsg.content += payload.text || "";
          this._renderMessages();
        } else if (kind === "done" && payload.response) {
          const r = payload.response;
          assistantMsg.content = r.finalReply || assistantMsg.content;
          assistantMsg.action = r.action || "PASS";
          assistantMsg.escalateToHuman = Boolean(r.escalateToHuman);
          assistantMsg.timings = r.timings || null;
          assistantMsg.ts = r.completedAt || (r.auditEvent && r.auditEvent.ts) || Date.now();
          if (r.chatStatus) this._chatStatus = r.chatStatus;
          if (r.shouldTerminate || r.chatStatus === "terminated") {
            this._terminated = true;
            this.dispatchEvent(new CustomEvent("bna:terminate", { detail: r, bubbles: true, composed: true }));
          }
          this.dispatchEvent(new CustomEvent("bna:turn", { detail: r, bubbles: true, composed: true }));
          if (assistantMsg.escalateToHuman) {
            this.dispatchEvent(new CustomEvent("bna:escalate", { detail: r, bubbles: true, composed: true }));
          }
        } else if (kind === "error") {
          assistantMsg.content = payload.message || "Unable to complete response safely.";
          assistantMsg.action = "BLOCK";
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\\n\\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (block.trim()) handleBlock(block);
        }
      }
      if (buffer.trim()) handleBlock(buffer);
    }
  }

  customElements.define("bna-chat", BnaChatElement);
})();
`;
}

export function renderEmbedPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Brave New Agent — Standalone Customer Chat UX</title>
  <script src="/widget/bna-chat.js"></script>
  <style>
    :root {
      --bg: #0b1020; --card: #121a30; --border: #253254;
      --text: #e6ecff; --muted: #93a3c7; --accent: #60a5fa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    body.widget-only { background: transparent; height: 100vh; padding: 0; }
    body.widget-only .studio { display: none; }
    body.widget-only #fullWidget { display: block; height: 100vh; }
    #fullWidget { display: none; }
    header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; padding: 16px 24px; border-bottom: 1px solid var(--border);
      background: #0e1529;
    }
    h1 { margin: 0; font-size: 18px; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 2px; }
    nav a { color: var(--accent); text-decoration: none; font-size: 13px; margin-left: 14px; }
    .grid {
      display: grid;
      grid-template-columns: minmax(340px, 430px) 1fr;
      gap: 18px;
      padding: 20px 24px;
      max-width: 1420px;
      margin: 0 auto;
    }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
    }
    label { display: block; font-size: 12px; color: var(--muted); margin: 10px 0 4px; }
    input, select, textarea {
      width: 100%;
      background: #0b1020;
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 13px;
      font-family: inherit;
    }
    textarea { min-height: 76px; resize: vertical; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .btn {
      margin-top: 12px;
      background: #2563eb;
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 9px 14px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .btn.secondary { background: #1e293b; border: 1px solid var(--border); }
    pre {
      background: #0b1020;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      font-size: 12px;
      overflow-x: auto;
      line-height: 1.5;
      color: #cbd5f5;
    }
    .preview-wrap { height: 640px; }
    bna-chat { height: 100%; }
  </style>
</head>
<body>
  <div id="fullWidget"></div>
  <div class="studio">
    <header>
      <div>
        <h1>Brave New Agent — Customer Chat UX &amp; Embed Studio</h1>
        <div class="sub">Zero-dependency &lt;bna-chat&gt; streaming widget with thinking timeline, timestamps, and real-time guardrails</div>
      </div>
      <nav>
        <a href="/playground">Playground</a>
        <a href="/dashboard">Cost Dashboard</a>
        <a href="/widget/bna-chat.js" target="_blank">bna-chat.js</a>
      </nav>
    </header>

    <div class="grid">
      <div class="card">
        <h2 style="margin:0 0 6px;font-size:15px">Configure as a Customer</h2>
        <div class="sub">Test your exact scope &amp; UX live, then copy the drop-in embed snippet.</div>

        <label for="apiKey">Client API Key (stored in sessionStorage only)</label>
        <input id="apiKey" type="password" placeholder="bna_rs_... or bna_voc_..." />

        <div class="row">
          <div>
            <label for="templateId">Template</label>
            <select id="templateId">
              <option value="roadschool-coach">roadschool-coach</option>
              <option value="voc-saas">voc-saas</option>
              <option value="voc-ecommerce">voc-ecommerce</option>
              <option value="voc-local">voc-local</option>
            </select>
          </div>
          <div>
            <label for="theme">Widget Theme</label>
            <select id="theme">
              <option value="light">Light</option>
              <option value="dark" selected>Dark</option>
            </select>
          </div>
        </div>

        <div class="row">
          <div>
            <label for="title">Chat Title</label>
            <input id="title" value="Roadschool Atlas Project Coach" />
          </div>
          <div>
            <label for="accent">Accent Color</label>
            <input id="accent" value="#2563eb" />
          </div>
        </div>

        <label for="subtitle">Subtitle</label>
        <input id="subtitle" value="Scoped to Desert Ecology Journal &amp; related Roadschool Atlas projects" />

        <label for="starters">Starter Prompts (| separated)</label>
        <input id="starters" value="Help me plan step 1|What materials do I need?|Show related projects" />

        <label for="excerpt">Current &amp; Related Project Context (approvedExcerpts)</label>
        <textarea id="excerpt">CURRENT PROJECT: Desert Ecology Field Journal (Grades 5-7). Observe 3 native desert plants and 2 animal tracks during your Southwest trip, sketch adaptations, and write a 1-page reflection.
RELATED ROADSCHOOL ATLAS PROJECTS:
1. Night Sky Constellation Map (Southwest Dark Skies)
2. National Park Junior Ranger Geology Lab</textarea>

        <label for="rules">Customer Policy Rules (one per line)</label>
        <textarea id="rules">SCOPE: Only discuss the current Roadschool Atlas project and related Roadschool Atlas projects listed in approvedExcerpts.
OFF-TOPIC REDIRECT: Warmly decline anything outside Roadschool Atlas (video games, pop culture, unrelated homework, external sites) and steer back to the project.
SOCRATIC COACHING: Ask guiding questions and never write the finished journal or essay for the student.</textarea>

        <label for="urls">Allowed URLs (one per line, optional)</label>
        <textarea id="urls" style="min-height:48px">https://roadschoolatlas.com/projects/desert-ecology</textarea>

        <button class="btn" id="applyBtn" type="button">Apply to Live Widget</button>
        <button class="btn secondary" id="copyBtn" type="button">Copy Embed Snippet</button>

        <label>Drop-in HTML Embed Snippet (Proxy-First)</label>
        <pre id="snippet"></pre>
      </div>

      <div class="card">
        <div class="preview-wrap">
          <bna-chat
            id="demoChat"
            endpoint="/v1/turn/stream"
            template-id="roadschool-coach"
            theme="dark"
            show-audit="true"
            show-timestamps="true"
          ></bna-chat>
        </div>
      </div>
    </div>
  </div>

  <script>
    const params = new URLSearchParams(location.search);
    if (params.get("mode") === "widget") {
      document.body.classList.add("widget-only");
      const el = document.createElement("bna-chat");
      el.setAttribute("endpoint", params.get("endpoint") || "/v1/turn/stream");
      el.setAttribute("template-id", params.get("template") || "roadschool-coach");
      el.setAttribute("title", params.get("title") || "Project Coach");
      el.setAttribute("subtitle", params.get("subtitle") || "Real-time audited assistant");
      el.setAttribute("theme", params.get("theme") || "light");
      el.setAttribute("show-audit", params.get("showAudit") || "true");
      el.setAttribute("show-timestamps", params.get("showTimestamps") || "true");
      if (params.get("starters")) el.setAttribute("starter-prompts", params.get("starters"));
      document.getElementById("fullWidget").appendChild(el);
    } else {
      const $ = (id) => document.getElementById(id);
      const chat = $("demoChat");
      const savedKey = sessionStorage.getItem("bna_embed_client_key");
      if (savedKey) $("apiKey").value = savedKey;

      function apply() {
        const key = $("apiKey").value.trim();
        if (key) sessionStorage.setItem("bna_embed_client_key", key);
        chat.setAttribute("api-key", key);
        chat.setAttribute("template-id", $("templateId").value);
        chat.setAttribute("theme", $("theme").value);
        chat.setAttribute("title", $("title").value);
        chat.setAttribute("subtitle", $("subtitle").value);
        chat.setAttribute("starter-prompts", $("starters").value);
        chat.style.setProperty("--bna-accent", $("accent").value || "#2563eb");

        const urls = $("urls").value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const rules = $("rules").value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const excerptText = $("excerpt").value.trim();
        chat.context = {
          approvedExcerpts: excerptText
            ? [{ revisionId: "embed-1", title: $("title").value || "Active Context", body: excerptText, url: urls[0] }]
            : undefined,
          allowedUrls: urls.length ? urls : undefined,
          policyRules: rules.length ? rules : undefined,
        };

        const origin = location.origin;
        const tpl = $("templateId").value;
        const snippet = [
          '<!-- 1. Include BNA standalone chat widget once -->',
          '<script src="' + origin + '/widget/bna-chat.js" defer><\\/script>',
          '',
          '<!-- 2. Drop anywhere in HTML / React / Webflow / Shopify -->',
          '<bna-chat',
          '  endpoint="/api/bna/coach-stream"',
          '  template-id="' + tpl + '"',
          '  title="' + $("title").value.replace(/"/g, "&quot;") + '"',
          '  subtitle="' + $("subtitle").value.replace(/"/g, "&quot;") + '"',
          '  theme="' + $("theme").value + '"',
          '  show-audit="true"',
          '  show-timestamps="true"',
          '  starter-prompts="' + $("starters").value.replace(/"/g, "&quot;") + '"',
          '></bna-chat>',
        ].join("\\n");
        $("snippet").textContent = snippet;
      }

      $("applyBtn").addEventListener("click", apply);
      $("copyBtn").addEventListener("click", async () => {
        await navigator.clipboard.writeText($("snippet").textContent || "");
        $("copyBtn").textContent = "Copied!";
        setTimeout(() => { $("copyBtn").textContent = "Copy Embed Snippet"; }, 1400);
      });
      apply();
    }
  </script>
</body>
</html>`;
}
