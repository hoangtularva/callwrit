/** /v1 tool-side verification of decision tokens. */
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { verifyDecisionToken } from "../../../../packages/core/src/decision-token";
import type { DB } from "@/server/db/client";
import * as s from "@/server/db/schema";
import { writeAudit } from "@/server/enforcement/audit";
import { type ApiPrincipal, ed25519For, tokenKeyFor } from "../apps";

export const VerifyBody = z.object({
  token: z.string().min(10).max(4096),
  tool: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()),
  /** Mark the token used (default). A second verification of the same token then fails. */
  consume: z.boolean().default(true),
});

export async function verifyToken(db: DB, principal: ApiPrincipal, body: z.infer<typeof VerifyBody>) {
  const v = verifyDecisionToken(body.token, {
    key: tokenKeyFor(principal.app),
    publicKey: ed25519For(principal.app).publicKey,
    tool: body.tool,
    args: body.args,
    appId: principal.app.id,
  });
  let result: { valid: boolean; code?: string; message?: string; callId?: string };
  if (!v.ok) result = { valid: false, code: v.code, message: v.message };
  // A bound key may only verify (and so consume) its own agent's tokens.
  else if (principal.agentId && v.payload.agent !== principal.agentId)
    result = { valid: false, code: "WRONG_AGENT", message: "Token was issued to another agent." };
  else if (!body.consume) result = { valid: true, callId: v.payload.call };
  else {
    const used = await db
      .update(s.decisionTokens)
      .set({ consumedAt: new Date() })
      .where(and(eq(s.decisionTokens.id, v.payload.jti), eq(s.decisionTokens.appId, principal.app.id), isNull(s.decisionTokens.consumedAt)))
      .returning({ id: s.decisionTokens.id });
    result = used.length === 1 ? { valid: true, callId: v.payload.call } : { valid: false, code: "REPLAYED", message: "Token was already used." };
  }
  await writeAudit(db, {
    type: "decision_token.verified",
    appId: principal.app.id,
    severity: result.valid ? "info" : "critical",
    toolCallId: result.callId ?? (v.ok ? v.payload.call : null),
    actorId: `app:${principal.keyId}`,
    decision: result.valid ? "ALLOW" : "BLOCK",
    reasonCodes: result.code ? [result.code] : [],
    payload: { tool: body.tool, consume: body.consume },
  });
  return result;
}
