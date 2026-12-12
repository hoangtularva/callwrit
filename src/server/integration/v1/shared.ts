/** Shared pieces of the /v1 use cases: errors, the composition root and request-scoped checks. */
import { z } from "zod";
import { type DecisionTokenPayload, signDecisionToken, signDecisionTokenEd25519 } from "../../../../packages/core/src/decision-token";
import { hashCanonical, sha256 } from "@/server/core/canonical";
import type { DB } from "@/server/db/client";
import * as s from "@/server/db/schema";
import { newId } from "@/server/enforcement/ids";
import { dbPolicyResolver } from "@/server/enforcement/policy-store";
import type { DecisionTokenIssuer, EnforcementDeps } from "@/server/enforcement/ports";
import { type ApiPrincipal, agentKey, ed25519For, tokenAlgOf, tokenKeyFor } from "../apps";
import { resourceResolverFor, toolCatalogFor } from "../catalog";

/** Short on purpose: a token authorizes one imminent call, not a future one. */
export const DECISION_TOKEN_TTL_SECONDS = 60;

/** A use-case failure the controller maps to an HTTP status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const tokenIssuer = (principal: ApiPrincipal, now: () => Date): DecisionTokenIssuer => ({
  async issue(tx, call) {
    const iat = Math.floor(now().getTime() / 1000);
    const payload: DecisionTokenPayload = {
      jti: newId("dt"),
      app: call.appId,
      agent: call.agentId,
      call: call.toolCallId,
      tool: call.tool,
      ah: hashCanonical(call.args),
      iat,
      exp: iat + DECISION_TOKEN_TTL_SECONDS,
    };
    const expiresAt = new Date(payload.exp * 1000);
    await tx.insert(s.decisionTokens).values({ id: payload.jti, appId: call.appId, toolCallId: call.toolCallId, argsHash: payload.ah, expiresAt });
    const token =
      tokenAlgOf(principal.app) === "ed25519"
        ? signDecisionTokenEd25519(ed25519For(principal.app).privateKey, payload)
        : signDecisionToken(tokenKeyFor(principal.app), payload);
    return { token, expiresAt };
  },
});

/** Composition root for an API request: the app's catalogs, no runner, token issuer, tenant scope. */
export async function depsFor(db: DB, principal: ApiPrincipal, now: () => Date = () => new Date()): Promise<EnforcementDeps> {
  return {
    db,
    tools: await toolCatalogFor(db, principal.app.id),
    resources: await resourceResolverFor(db, principal.app.id, principal.app.settings),
    tokens: tokenIssuer(principal, now),
    resolvePolicy: dbPolicyResolver(db),
    clock: { now },
    appId: principal.app.id,
    limits: { maxSinkCallsPerSession: Number(principal.app.settings.maxSinkCallsPerSession) || undefined },
  };
}

export const Ref = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:@-]+$/, "letters, digits and _ . : @ -");

/** Signal names sent by SDKs (sources and results). */
export const Signal = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** A key bound to one agent may only act as that agent. */
export function actingAgent(principal: ApiPrincipal, agentRef: string): string {
  const id = agentKey(principal.app.id, agentRef);
  if (principal.agentId && principal.agentId !== id) throw new ApiError(403, "agent_mismatch", "This API key is bound to a different agent.");
  return id;
}

/**
 * Agent-bound keys (audit finding F1): every operation on an existing session, call or approval
 * must stay within that agent's own work. Anything else answers 404, like an unknown id, so a
 * bound key learns nothing about other agents' activity.
 */
export function boundTo(principal: ApiPrincipal, agentId: string, what: string, code: string) {
  if (principal.agentId && principal.agentId !== agentId) throw new ApiError(404, code, `${what} not found.`);
}

/** External end users are identified by the app; Callwrit keeps a pseudonymous row per (app, user). */
export async function externalUser(db: DB, appId: string, userRef: string): Promise<string> {
  const h = sha256(`${appId}\u0000${userRef}`).slice(0, 24);
  const id = `ext_${h}`;
  await db
    .insert(s.users)
    .values({ id, name: userRef.slice(0, 80), email: `${h}@${appId}.apps.callwrit.invalid`, role: "member" })
    .onConflictDoNothing();
  return id;
}
