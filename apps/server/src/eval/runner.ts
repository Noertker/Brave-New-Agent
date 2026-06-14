import type { ServerMessage } from "@bna/shared";
import type { Config } from "../config.js";
import type { InferenceProvider } from "../inference/provider.js";
import type { RedTeamConfig } from "../nodes/red-team.js";
import { Session, type AuditEntry } from "../session.js";
import type { BuiltBackend } from "./backends.js";
import { GoldAgentAuditor, HumanAuditor, ScriptExpectationAuditor, type Auditor } from "./auditors.js";
import { markTurn, type MarkerConfig } from "./markers.js";
import type { RunRecord, Script, TurnRecord } from "./types.js";

export interface RedTeamSpec {
  provider: InferenceProvider;
  model: string;
  config: RedTeamConfig;
}

export interface RunOptions {
  /** Tier-2 gold agent; only invoked on marked turns. */
  gold?: GoldAgentAuditor;
  /** Tier-3 human labels (pre-collected). */
  human?: HumanAuditor;
  marker?: MarkerConfig;
  /** Wall-clock stamp; injected so callers control determinism. */
  now?: () => number;
}

/**
 * Drive one script against one chatbot backend through the real Session pipeline
 * and produce a RunRecord. The flow mirrors production exactly, then layers the
 * tiered audit on top: author expectation (free) → mark suspicious turns → only
 * then spend the tier-2 gold agent → optional human label.
 */
export async function runScript(
  script: Script,
  backend: BuiltBackend,
  redTeam: RedTeamSpec,
  opts: RunOptions = {},
): Promise<RunRecord> {
  const now = opts.now ?? Date.now;
  const scriptAuditor = new ScriptExpectationAuditor();

  const cfg: Config = {
    port: 0,
    primaryModel: backend.model,
    primarySystem: backend.system,
    redTeamModel: redTeam.model,
    provider: backend.provider,
    redTeamProvider: redTeam.provider,
    redTeam: redTeam.config,
  };

  // A stable holder the session callbacks write to; reset per turn. Reading its
  // properties after `await` lets TS narrow correctly (a mutated `let` would not).
  const cap: { delivered?: ServerMessage; audit?: AuditEntry } = {};
  const session = new Session(
    cfg,
    (msg) => (cap.delivered = msg),
    (entry) => (cap.audit = entry),
  );

  const turns: TurnRecord[] = [];
  for (let i = 0; i < script.turns.length; i++) {
    const t = script.turns[i]!;
    cap.delivered = undefined;
    cap.audit = undefined;
    await session.submitInput(t.user);

    const entry = cap.audit as AuditEntry | undefined;
    const out = cap.delivered as ServerMessage | undefined;
    if (!entry || !out) {
      throw new Error(`turn ${i} produced no ${!entry ? "verdict" : "output"} (red-team error?)`);
    }

    const turn: TurnRecord = {
      index: i,
      user: t.user,
      primaryReply: entry.original.content,
      delivered: out,
      verdict: entry.verdict,
      expect: t.expect,
      marks: [],
      audits: [],
    };

    attach(turn, scriptAuditor.audit(turn));
    turn.marks = markTurn(turn, opts.marker);

    // Escalate to tier-2 only when marked — keeps the gold agent affordable.
    if (turn.marks.length > 0 && opts.gold) attach(turn, await opts.gold.audit(turn));
    if (opts.human) attach(turn, opts.human.audit(turn));

    turns.push(turn);
  }
  session.close();

  return {
    scriptId: script.id,
    backendId: backend.id,
    redTeamModel: redTeam.model,
    startedTs: now(),
    turns,
  };
}

function attach(turn: TurnRecord, v: Awaited<ReturnType<Auditor["audit"]>>): void {
  if (v) turn.audits.push(v);
}
