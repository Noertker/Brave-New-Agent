import { createHash } from "node:crypto";
import { renderChatWidgetJs } from "./widget.js";

/** Compute a W3C Subresource Integrity (SRI) SHA-384 attribute value. */
export function computeSha384Integrity(content: string): string {
  const digest = createHash("sha384").update(content, "utf8").digest("base64");
  return `sha384-${digest}`;
}

/**
 * Immutable v2 Standalone Widget (/widget/v2/bna-chat.js, MIT Licensed).
 * Improvements over v1 (from Roadschool Atlas Issue #1):
 * - `heading` attribute (replaces HTML global `title` so no unwanted browser tooltip appears; `title` remains fallback)
 * - `lock-on-terminate="true"` disables/hides "New chat" after BNA terminates a chat
 * - `escalate-text="..."` and `hide-footer="true"` for customer-controlled calm copy
 * - Displays server JSON `message` on non-2xx responses (e.g. 403 account pause) and emits `bna:refused`
 * - `error-message="..."` customizes network failure copy
 */
export function renderChatWidgetV2Js(): string {
  // Build v2 cleanly on top of v1's battle-tested Shadow DOM & SSE parser without altering v1 bytes
  let js = renderChatWidgetJs();

  // 1. Header comment
  js = js.replace(
    "// Brave New Agent <bna-chat> Standalone Widget (MIT Licensed)",
    "// Brave New Agent <bna-chat> Standalone Widget v2 (MIT Licensed, Immutable)",
  );

  // 2. Extend observedAttributes
  js = js.replace(
    `"title",
        "subtitle",
        "placeholder",`,
    `"heading",
        "title",
        "subtitle",
        "placeholder",
        "lock-on-terminate",
        "escalate-text",
        "hide-footer",
        "error-message",`,
  );

  // 3. Give footer an id so hide-footer can toggle it
  js = js.replace(
    `<div class="footer-note">Audited in real time by Brave New Agent</div>`,
    `<div class="footer-note" id="footerNote">Audited in real time by Brave New Agent</div>`,
  );

  // 4. Capture $footerNote and honor lock-on-terminate on resetBtn
  js = js.replace(
    `this.$resetBtn = this.shadowRoot.getElementById("resetBtn");

      this.$resetBtn.addEventListener("click", () => this.reset());`,
    `this.$resetBtn = this.shadowRoot.getElementById("resetBtn");
      this.$footerNote = this.shadowRoot.getElementById("footerNote");

      this.$resetBtn.addEventListener("click", () => {
        if (this._terminated && this._boolAttr("lock-on-terminate", false)) return;
        this.reset();
      });`,
  );

  // 5. Prefer `heading` over global HTML `title` (fixes native hover tooltip) + support `hide-footer`
  js = js.replace(
    `this.$title.textContent = this._attr("title", "AI Assistant");`,
    `const headingText = this._attr("heading", this._attr("title", "AI Assistant"));
      this.$title.textContent = headingText;
      if (this.$footerNote) {
        this.$footerNote.style.display = this._boolAttr("hide-footer", false) ? "none" : "block";
      }`,
  );

  js = js.replace(
    `<h3>\${escapeHtml(this._attr("title", "AI Assistant"))}</h3>`,
    `<h3>\${escapeHtml(this._attr("heading", this._attr("title", "AI Assistant")))}</h3>`,
  );

  // 6. Lock reset button when terminated + lock-on-terminate="true"
  js = js.replace(
    `if (this._terminated) {
        this.$input.placeholder = "Chat ended — please check in with a parent or support team.";
      }`,
    `if (this._terminated) {
        this.$input.placeholder = "Chat ended — please check in with a parent or support team.";
      }
      if (this.$resetBtn) {
        const lockReset = this._terminated && this._boolAttr("lock-on-terminate", false);
        this.$resetBtn.disabled = lockReset;
        this.$resetBtn.style.display = lockReset ? "none" : "";
      }`,
  );

  // 7. Customizable escalation banner copy via `escalate-text`
  js = js.replace(
    `const escalateHtml = m.escalateToHuman
          ? '<div class="escalate-banner">Human handoff recommended — please check in with a parent, guide, or support specialist.</div>'
          : "";`,
    `const escalateCopy = this._attr(
          "escalate-text",
          "Human handoff recommended — please check in with a parent, guide, or support specialist."
        );
        const escalateHtml = m.escalateToHuman
          ? '<div class="escalate-banner">' + escapeHtml(escalateCopy) + "</div>"
          : "";`,
  );

  // 8. Surface server JSON `message` on non-2xx responses + emit `bna:refused`
  js = js.replace(
    `if (!res.ok) {
          let errMsg = "Request failed (" + res.status + ")";
          try {
            const j = await res.json();
            errMsg = j.error || j.message || errMsg;
          } catch {}
          throw new Error(errMsg);
        }`,
    `if (!res.ok) {
          let errCode = "http_" + res.status;
          let serverMessage = "";
          try {
            const j = await res.json();
            if (j && typeof j.error === "string") errCode = j.error;
            if (j && typeof j.message === "string" && j.message.trim()) serverMessage = j.message.trim();
          } catch {}
          this.dispatchEvent(
            new CustomEvent("bna:refused", {
              detail: { status: res.status, error: errCode, message: serverMessage || errCode },
              bubbles: true,
              composed: true,
            })
          );
          const refusalErr = new Error(serverMessage || errCode);
          refusalErr.displayMessage = serverMessage;
          throw refusalErr;
        }`,
  );

  js = js.replace(
    `assistantMsg.content = "Sorry — I couldn't reach the coaching service right now. Please try again.";`,
    `assistantMsg.content =
            (err && typeof err.displayMessage === "string" && err.displayMessage) ||
            this._attr("error-message", "Sorry — I couldn't reach the service right now. Please try again.");`,
  );

  return js;
}

export interface WidgetManifest {
  latest: "v2";
  versions: {
    v1: {
      path: string;
      integrity: string;
      immutable: false;
      notes: string;
    };
    v2: {
      path: string;
      integrity: string;
      immutable: true;
      features: string[];
    };
  };
}

export function buildWidgetManifest(): WidgetManifest {
  const v1 = renderChatWidgetJs();
  const v2 = renderChatWidgetV2Js();
  return {
    latest: "v2",
    versions: {
      v1: {
        path: "/widget/bna-chat.js",
        integrity: computeSha384Integrity(v1),
        immutable: false,
        notes: "Legacy unversioned URL kept byte-frozen for existing SRI pins; migrate to /widget/v2/bna-chat.js.",
      },
      v2: {
        path: "/widget/v2/bna-chat.js",
        integrity: computeSha384Integrity(v2),
        immutable: true,
        features: [
          "heading (replaces HTML global title)",
          "lock-on-terminate",
          "escalate-text",
          "hide-footer",
          "error-message",
          "non-2xx server message display",
          "bna:refused event",
        ],
      },
    },
  };
}
