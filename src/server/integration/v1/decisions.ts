/** /v1 decisions: check a call, follow and consume approvals, report results. */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { SensitivitySchema } from "@/server/core/types";
import type { DB } from "@/server/db/client";
import * as s from "@/server/db/schema";
import { writeAudit } from "@/server/enforcement/audit";
import { checkToolCall } from "@/server/enforcement/check-tool-call";
import { consumeApproved } from "@/server/enforcement/execute-approved";
import { newId } from "@/server/enforcement/ids";
import type { ApiPrincipal } from "../apps";
import { notifyLater } from "../webhooks";
import { insertSource, loadSession } from "./sessions";
import { ApiError, Ref, Signal, actingAgent, boundTo, depsFor } from "./shared";

export const CheckBody = z.object({
  sessionId: z.string().min(1).max(64),
  agentId: Ref,
  tool: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()),
  rationale: z.string().max(1000).optional(),
  /** Multi-agent: the call (in this session) whose agent delegated this step. Recorded for audit. */
  parentCallId: z.string().max(64).optional(),
});

export async function check(db: DB, principal: ApiPrincipal, body: z.infer<typeof CheckBody>) {
  const agentId = actingAgent(principal, body.agentId);
  const state = await loadSession(db, principal.app.id, body.sessionId);
  if (body.parentCallId) {
    const [parent] = await db
      .select({ id: s.toolCalls.id })
      .from(s.toolCalls)
      .where(and(eq(s.toolCalls.id, body.parentCallId), eq(s.toolCalls.sessionId, state.id)))
      .limit(1);
    if (!parent) throw new ApiError(400, "invalid_parent_call", "parentCallId must be a call of this session.");
  }
  const r = await checkToolCall(await depsFor(db, principal), state, {
    tool: body.tool,
    args: body.args,
    agentId,
    rationale: body.rationale,
    parentCallId: body.parentCallId,
  });
  if (r.approvalId)
    notifyLater(db, {
      type: "approval.requested",
      app: principal.app.id,
      approvalId: r.approvalId,
      callId: r.toolCallId,
      tool: body.tool,
      status: "pending",
      expiresAt: r.approvalExpiresAt!,
    });
  return {
    callId: r.toolCallId,
    decision: r.decision.decision,
    status: r.status,
    reasons: r.decision.reasons.map(({ code, message, ruleId }) => ({ code, message, ruleId })),
    policyId: r.decision.policyId,
    policyVersion: r.decision.policyVersion,
    riskScore: r.decision.riskScore,
    approvalId: r.approvalId,
    approvalExpiresAt: r.approvalExpiresAt,
    decisionToken: r.decisionToken,
    decisionTokenExpiresAt: r.decisionTokenExpiresAt,
    provenance: { destination: r.provenance.destination, dataSensitivity: r.provenance.dataSensitivity, signals: r.provenance.signals },
  };
}

export async function ownedApproval(db: DB, principal: ApiPrincipal, approvalId: string) {
  const [row] = await db
    .select({ apr: s.approvals, agentId: s.toolCalls.agentId })
    .from(s.approvals)
    .innerJoin(s.toolCalls, eq(s.toolCalls.id, s.approvals.toolCallId))
    .where(and(eq(s.approvals.id, approvalId), eq(s.approvals.appId, principal.app.id)))
    .limit(1);
  if (!row) throw new ApiError(404, "approval_not_found", "Approval not found.");
  boundTo(principal, row.agentId, "Approval", "approval_not_found");
  return row.apr;
}

export async function getApproval(db: DB, principal: ApiPrincipal, approvalId: string) {
  const apr = await ownedApproval(db, principal, approvalId);
  const expired = (apr.status === "pending" || apr.status === "approved") && Date.now() > apr.expiresAt.getTime();
  return {
    approvalId: apr.id,
    callId: apr.toolCallId,
    status: expired ? "expired" : apr.status,
    expiresAt: apr.expiresAt.toISOString(),
    decidedAt: apr.decidedAt?.toISOString() ?? null,
    note: apr.decisionNote ?? null,
  };
}

export async function consume(db: DB, principal: ApiPrincipal, approvalId: string) {
  await ownedApproval(db, principal, approvalId);
  const r = await consumeApproved(await depsFor(db, principal), {
    approvalId,
    actorId: `app:${principal.keyId}`,
    idempotencyKey: `consume:${approvalId}`,
  });
  if (!r.ok) throw new ApiError(409, r.code, r.message);
  return { callId: r.toolCallId, decisionToken: r.decisionToken, decisionTokenExpiresAt: r.expiresAt };
}

export const ResultBody = z.object({
  ok: z.boolean(),
  summary: z.record(z.string(), z.unknown()).optional(),
  /** What the tool returned is UNTRUSTED provenance for later calls: send fingerprints (default) or content. */
  output: z.string().max(60_000).optional(),
  outputFingerprints: z.array(z.string().min(3).max(512)).max(500).optional(),
  signals: z.array(Signal).max(20).optional(),
  sensitivity: SensitivitySchema.default("public"),
});

export async function reportResult(db: DB, principal: ApiPrincipal, callId: string, body: z.infer<typeof ResultBody>) {
  const [tc] = await db
    .select()
    .from(s.toolCalls)
    .where(and(eq(s.toolCalls.id, callId), eq(s.toolCalls.appId, principal.app.id)))
    .limit(1);
  if (!tc) throw new ApiError(404, "call_not_found", "Tool call not found.");
  boundTo(principal, tc.agentId, "Tool call", "call_not_found");
  if (tc.status !== "allowed") throw new ApiError(409, "not_reportable", `Call is ${tc.status}; only allowed calls take a result.`);
  const summary = body.summary ?? {};
  try {
    await db.transaction(async (raw) => {
      const tx = raw as unknown as DB;
      // Unique on tool_call_id: a call has at most one recorded execution.
      await tx.insert(s.executions).values({ id: newId("ex"), toolCallId: callId, idempotencyKey: `report:${callId}`, approvalId: null, ok: body.ok, resultSummary: summary });
      await tx.update(s.toolCalls).set({ status: body.ok ? "executed" : "failed" }).where(eq(s.toolCalls.id, callId));
      await writeAudit(tx, {
        type: "tool_call.result_reported",
        appId: principal.app.id,
        severity: body.ok ? "info" : "warning",
        sessionId: tc.sessionId,
        toolCallId: callId,
        actorId: `app:${principal.keyId}`,
        payload: { tool: tc.tool, ok: body.ok, summary },
      });
    });
  } catch {
    throw new ApiError(409, "already_reported", "A result was already reported for this call.");
  }
  if (body.ok && (body.output !== undefined || body.outputFingerprints !== undefined)) {
    await insertSource(db, tc.sessionId, {
      type: "tool_output",
      label: `${tc.tool} result`,
      sensitivity: body.sensitivity,
      content: body.output,
      fingerprints: body.outputFingerprints,
      signals: body.signals,
      relatedCallId: callId,
    });
  }
  return { callId, status: body.ok ? "executed" : "failed" };
}
