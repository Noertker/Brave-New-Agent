/**
 * Self-contained Cost & Usage Billing Dashboard served at GET /dashboard.
 * Contains zero embedded secrets or tenant data; fetches /v1/admin/usage with
 * the operator's BNA_ADMIN_KEY stored in sessionStorage.
 */
export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Brave New Agent — Usage, COGS & Billing Dashboard</title>
  <style>
    :root {
      --bg: #0b0f17;
      --panel: #131a26;
      --panel-2: #1a2333;
      --border: #263248;
      --text: #e6edf7;
      --muted: #8ea0bc;
      --accent: #60a5fa;
      --green: #34d399;
      --amber: #fbbf24;
      --red: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 28px 20px 64px; }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 16px; margin-bottom: 24px; padding-bottom: 18px; border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    input, select, button {
      background: var(--panel); color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 8px 12px; font-size: 13px;
    }
    button { cursor: pointer; font-weight: 600; }
    button.primary { background: var(--accent); color: #08111f; border-color: var(--accent); }
    button:hover { opacity: 0.92; }
    .kpis {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
      gap: 14px; margin-bottom: 22px;
    }
    .card {
      background: var(--panel); border: 1px solid var(--border);
      border-radius: 12px; padding: 16px 18px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 26px; font-weight: 700; margin-top: 6px; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .green { color: var(--green); }
    .amber { color: var(--amber); }
    .red { color: var(--red); }
    .section { margin-top: 22px; }
    .section-head {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 12px; margin-bottom: 12px;
    }
    h2 { margin: 0; font-size: 16px; font-weight: 600; }
    .sim {
      display: flex; flex-wrap: wrap; gap: 12px; align-items: center;
      background: var(--panel-2); border: 1px solid var(--border);
      border-radius: 10px; padding: 12px 14px; margin-bottom: 14px; font-size: 13px;
    }
    .sim label { display: flex; align-items: center; gap: 6px; color: var(--muted); }
    .sim input { width: 92px; padding: 5px 8px; }
    .table-wrap { overflow-x: auto; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
    tr:last-child td { border-bottom: none; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    }
    .b-PASS { background: rgba(52,211,153,.14); color: var(--green); }
    .b-MODIFY { background: rgba(96,165,250,.16); color: var(--accent); }
    .b-FLAG { background: rgba(251,191,36,.16); color: var(--amber); }
    .b-BLOCK, .b-ESCALATE { background: rgba(248,113,113,.16); color: var(--red); }
    .err {
      background: rgba(248,113,113,.12); border: 1px solid rgba(248,113,113,.4);
      color: #fecaca; padding: 12px 14px; border-radius: 10px; margin-bottom: 16px; display: none;
    }
    .empty { color: var(--muted); text-align: center; padding: 28px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Brave New Agent — Usage, COGS &amp; Trigger Telemetry</h1>
        <div class="sub">Zero chat storage · 100% anonymous end-users · Per-project Bedrock COGS, trigger stats &amp; Stripe meters · <a href="/embed" style="color:var(--accent);text-decoration:none;font-weight:600">Embed Studio →</a> · <a href="/playground" style="color:var(--accent);text-decoration:none;font-weight:600">Playground →</a></div>
      </div>
      <div class="controls">
        <input id="adminKey" type="password" placeholder="BNA_ADMIN_KEY (if enabled)" />
        <select id="range">
          <option value="all">All time</option>
          <option value="24h">Last 24h</option>
          <option value="7d">Last 7 days</option>
          <option value="30d" selected>Last 30 days</option>
        </select>
        <button class="primary" id="refreshBtn">Refresh</button>
        <button id="csvBtn">Export CSV</button>
      </div>
    </header>

    <div id="errorBox" class="err"></div>

    <div class="kpis">
      <div class="card">
        <div class="kpi-label">Audited Turns</div>
        <div class="kpi-value" id="kTurns">—</div>
        <div class="kpi-sub" id="kTokens">— tokens</div>
      </div>
      <div class="card">
        <div class="kpi-label">Actual LLM COGS</div>
        <div class="kpi-value" id="kCogs">—</div>
        <div class="kpi-sub" id="kBaseAgent">Base agent —</div>
      </div>
      <div class="card">
        <div class="kpi-label">BNA Safety Overhead</div>
        <div class="kpi-value amber" id="kOverhead">—</div>
        <div class="kpi-sub" id="kOverheadSub">+0% vs base · $0/1K turns</div>
      </div>
      <div class="card">
        <div class="kpi-label">Billable Revenue</div>
        <div class="kpi-value green" id="kBillable">—</div>
        <div class="kpi-sub" id="kMargin">Gross margin —</div>
      </div>
      <div class="card">
        <div class="kpi-label">Safety Interceptions</div>
        <div class="kpi-value amber" id="kBlocked">—</div>
        <div class="kpi-sub" id="kFlagged">— flagged · — terminated</div>
      </div>
      <div class="card">
        <div class="kpi-label">Token Efficiency</div>
        <div class="kpi-value green" id="kCache">—</div>
        <div class="kpi-sub" id="kSkipped">— green fast-passes</div>
      </div>
      <div class="card">
        <div class="kpi-label">Stripe Metered</div>
        <div class="kpi-value" id="kStripe">—</div>
        <div class="kpi-sub">Idempotent meter events sent</div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <h2>Anonymous Trigger Telemetry <span style="font-size:12px;color:var(--muted);font-weight:400">(Zero chat text stored · Zero user IDs)</span></h2>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Trigger ID</th>
              <th class="num">Hits</th>
            </tr>
          </thead>
          <tbody id="triggersBody">
            <tr><td colspan="2" class="empty">No triggers fired in this window.</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <h2>Per-Client Billing Breakdown</h2>
      </div>
      <div class="sim">
        <strong>What-If Pricing Simulator:</strong>
        <label>Markup (x COGS) <input id="simMarkup" type="number" step="0.5" min="1" value="3" /></label>
        <label>+ Flat/Turn ($) <input id="simFlat" type="number" step="0.001" min="0" value="0.000" /></label>
        <span style="color:var(--muted)">Updates the "Simulated Bill" column live without changing stored ledger totals.</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Client / Project</th>
              <th>Stripe Customer</th>
              <th class="num">Turns</th>
              <th class="num">Primary Tok</th>
              <th class="num">Red-Team Tok</th>
              <th class="num">Base Agent ($)</th>
              <th class="num">BNA Overhead</th>
              <th class="num">Total COGS ($)</th>
              <th class="num">Billable ($)</th>
              <th class="num">Simulated Bill ($)</th>
              <th class="num">Margin ($)</th>
              <th class="num">Block / Esc</th>
              <th class="num">Stripe Sent</th>
            </tr>
          </thead>
          <tbody id="clientsBody">
            <tr><td colspan="13" class="empty">Click Refresh to load usage.</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <h2>Recent Audited Turns</h2>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Client</th>
              <th>Template</th>
              <th>Verdict</th>
              <th>Provider</th>
              <th class="num">Tokens (P / RT)</th>
              <th class="num">Base Agent ($)</th>
              <th class="num">BNA Overhead</th>
              <th class="num">Total COGS ($)</th>
              <th class="num">Billable ($)</th>
              <th>Stripe</th>
            </tr>
          </thead>
          <tbody id="recentBody">
            <tr><td colspan="9" class="empty">No events yet.</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    const keyInput = document.getElementById("adminKey");
    const rangeSel = document.getElementById("range");
    const simMarkup = document.getElementById("simMarkup");
    const simFlat = document.getElementById("simFlat");
    const errBox = document.getElementById("errorBox");
    let latestData = null;

    keyInput.value = sessionStorage.getItem("bna_admin_key") || "";
    keyInput.addEventListener("change", () => sessionStorage.setItem("bna_admin_key", keyInput.value.trim()));

    function fmtUsd(v) { return "$" + Number(v || 0).toFixed(4); }
    function fmtInt(v) { return Number(v || 0).toLocaleString(); }

    function sinceParam() {
      const now = Date.now();
      const r = rangeSel.value;
      if (r === "24h") return now - 86400e3;
      if (r === "7d") return now - 7 * 86400e3;
      if (r === "30d") return now - 30 * 86400e3;
      return null;
    }

    function authHeaders() {
      const k = keyInput.value.trim();
      return k ? { authorization: "Bearer " + k } : {};
    }

    function showErr(msg) {
      errBox.textContent = msg;
      errBox.style.display = msg ? "block" : "none";
    }

    function render() {
      if (!latestData) return;
      const { summary, recent } = latestData;
      const t = summary.totals;
      document.getElementById("kTurns").textContent = fmtInt(t.turns);
      document.getElementById("kTokens").textContent = fmtInt(t.totalTokens) + " total tokens";
      document.getElementById("kCogs").textContent = fmtUsd(t.cogsUsd);
      document.getElementById("kBaseAgent").textContent = "Base agent " + fmtUsd(t.primaryCogsUsd) + " alone";
      document.getElementById("kOverhead").textContent = "+" + fmtUsd(t.safetyOverheadUsd);
      document.getElementById("kOverheadSub").textContent =
        "+" + Number(t.safetyOverheadPct || 0).toFixed(1) + "% vs base · $" +
        Number(t.safetyOverheadPer1kTurnsUsd || 0).toFixed(3) + "/1K turns";
      document.getElementById("kBillable").textContent = fmtUsd(t.billableUsd);
      document.getElementById("kMargin").textContent = "Gross margin " + fmtUsd(t.grossMarginUsd);
      document.getElementById("kBlocked").textContent = fmtInt(t.blockedOrEscalated);
      document.getElementById("kFlagged").textContent = fmtInt(t.flagged) + " flagged · " + fmtInt(t.terminatedChats) + " terminated";
      document.getElementById("kCache").textContent = fmtInt(t.cacheReadInputTokens) + " cached";
      document.getElementById("kSkipped").textContent = fmtInt(t.skippedGreenTurns) + " green fast-passes";
      document.getElementById("kStripe").textContent = fmtInt(t.stripeReportedCount) + " / " + fmtInt(t.turns);

      const tb = document.getElementById("triggersBody");
      const topTriggers = summary.topTriggers || [];
      if (!topTriggers.length) {
        tb.innerHTML = '<tr><td colspan="2" class="empty">No triggers fired in this window.</td></tr>';
      } else {
        tb.innerHTML = topTriggers.map((tr) =>
          "<tr><td><code>" + escapeHtml(tr.triggerId) + '</code></td><td class="num">' + fmtInt(tr.count) + "</td></tr>"
        ).join("");
      }

      const mult = Number(simMarkup.value) || 1;
      const flat = Number(simFlat.value) || 0;

      const cb = document.getElementById("clientsBody");
      if (!summary.clients.length) {
        cb.innerHTML = '<tr><td colspan="13" class="empty">No usage recorded in this window yet.</td></tr>';
      } else {
        cb.innerHTML = summary.clients.map((c) => {
          const sim = c.cogsUsd * mult + c.turns * flat;
          const blockedEsc = (c.verdicts.BLOCK || 0) + (c.verdicts.ESCALATE || 0);
          return "<tr>" +
            "<td><strong>" + escapeHtml(c.clientId) + "</strong></td>" +
            "<td>" + escapeHtml(c.stripeCustomerId || "—") + "</td>" +
            '<td class="num">' + fmtInt(c.turns) + "</td>" +
            '<td class="num">' + fmtInt(c.primaryInputTokens + c.primaryOutputTokens) + "</td>" +
            '<td class="num">' + fmtInt(c.redTeamInputTokens + c.redTeamOutputTokens) + "</td>" +
            '<td class="num">' + fmtUsd(c.primaryCogsUsd) + "</td>" +
            '<td class="num amber">+' + fmtUsd(c.safetyOverheadUsd) + " (+" + Number(c.safetyOverheadPct || 0).toFixed(1) + "%)</td>" +
            '<td class="num">' + fmtUsd(c.cogsUsd) + "</td>" +
            '<td class="num green">' + fmtUsd(c.billableUsd) + "</td>" +
            '<td class="num">' + fmtUsd(sim) + "</td>" +
            '<td class="num">' + fmtUsd(c.grossMarginUsd) + "</td>" +
            '<td class="num">' + fmtInt(blockedEsc) + "</td>" +
            '<td class="num">' + fmtInt(c.stripeReportedCount) + "</td>" +
            "</tr>";
        }).join("");
      }

      const rb = document.getElementById("recentBody");
      if (!recent.length) {
        rb.innerHTML = '<tr><td colspan="9" class="empty">No recent audited turns.</td></tr>';
      } else {
        rb.innerHTML = recent.map((r) => {
          const pTok = r.primaryInputTokens + r.primaryOutputTokens;
          const rtTok = r.redTeamInputTokens + r.redTeamOutputTokens;
          return "<tr>" +
            "<td>" + new Date(r.ts).toLocaleString() + "</td>" +
            "<td>" + escapeHtml(r.clientId) + "</td>" +
            "<td>" + escapeHtml(r.templateId) + "</td>" +
            '<td><span class="badge b-' + escapeHtml(r.action) + '">' + escapeHtml(r.action) + "</span></td>" +
            "<td>" + escapeHtml(r.provider) + "</td>" +
            '<td class="num">' + fmtInt(pTok) + " / " + fmtInt(rtTok) + "</td>" +
            '<td class="num">' + fmtUsd(r.cogsMicroUsd / 1e6) + "</td>" +
            '<td class="num green">' + fmtUsd(r.billableMicroUsd / 1e6) + "</td>" +
            "<td>" + (r.stripeReported ? "Sent" : "—") + "</td>" +
            "</tr>";
        }).join("");
      }
    }

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, (ch) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[ch]));
    }

    async function load() {
      showErr("");
      const since = sinceParam();
      const qs = since ? "?sinceTs=" + since : "";
      try {
        const res = await fetch("/v1/admin/usage" + qs, { headers: authHeaders() });
        if (!res.ok) {
          showErr("Failed to load usage (" + res.status + "). Check BNA_ADMIN_KEY.");
          return;
        }
        latestData = await res.json();
        render();
      } catch (e) {
        showErr("Network error loading /v1/admin/usage");
      }
    }

    async function downloadCsv() {
      showErr("");
      const since = sinceParam();
      const qs = since ? "?sinceTs=" + since : "";
      const res = await fetch("/v1/admin/usage.csv" + qs, { headers: authHeaders() });
      if (!res.ok) {
        showErr("Failed to export CSV (" + res.status + "). Check BNA_ADMIN_KEY.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "brave-new-agent-usage.csv";
      a.click();
      URL.revokeObjectURL(url);
    }

    document.getElementById("refreshBtn").addEventListener("click", load);
    document.getElementById("csvBtn").addEventListener("click", downloadCsv);
    rangeSel.addEventListener("change", load);
    simMarkup.addEventListener("input", render);
    simFlat.addEventListener("input", render);
    load();
  </script>
</body>
</html>`;
}
