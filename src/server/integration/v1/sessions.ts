/** /v1 sessions and provenance: open a session, rebuild it, add context sources. */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { sha256 } from "@/server/core/canonical";
import { detectInjectionSignals, extractFingerprints, normalizeValue, trustForSourceType } from "@/server/core/provenance";
import { type ProvenanceSource, type Sensitivity, SensitivitySchema, maxSensitivity } from "@/server/core/types";
import type { DB } from "@/server/db/client";
import * as s from "@/server/db/schema";
import { newId } from "@/server/enforcement/ids";
import { startSession } from "@/server/enforcement/session";
import type { SessionState } from "@/server/enforcement/types";
import { type ApiPrincipal, agentKey } from "../apps";
import { ApiError, Ref, Signal, actingAgent, depsFor, externalUser } from "./shared";

export const OpenSessionBody = z.object({
  userRef: Ref,
  agentId: Ref,
  /** Other agents of this app that may act in the session (sub-agents, hand-offs). */
  agents: z.array(Ref).max(20).default([]),
  /** The user's own request: the trusted channel. Destinations in it are authorized. */
  prompt: z.string().min(1).max(20_000),
  mandate: z.object({
    tools: z.array(z.string().max(64)).max(100),
    resources: z.array(z.string().max(256)).max(200).default([]),
    destinations: z.array(z.string().max(512)).max(100).default([]),
  }),
});

export async function openSession(db: DB, principal: ApiPrincipal, body: z.infer<typeof OpenSessionBody>) {
  const deps = await depsFor(db, principal);
  const agentId = actingAgent(principal, body.agentId);
  const userId = await externalUser(db, principal.app.id, body.userRef);
  try {
    const state = await startSession(deps, {
      appId: principal.app.id,
      userId,
      agentId,
      agentIds: body.agents.map((a) => agentKey(principal.app.id, a)),
      prompt: body.prompt,
      planner: "external",
      origin: "api",
      policyId: principal.app.defaultPolicyId,
      mandate: { allowedTools: body.mandate.tools, resourceScope: body.mandate.resources, destinations: body.mandate.destinations },
    });
    return { sessionId: state.id, mandate: state.mandate, policyId: state.policyId };
  } catch (err) {
    throw new ApiError(404, "unknown_agent", (err as Error).message);
  }
}

/** Rebuild session state from the database (API calls are stateless). Content is never stored: fingerprints stand in for it. */
export async function loadSession(db: DB, appId: string, sessionId: string): Promise<SessionState> {
  const [row] = await db
    .select()
    .from(s.agentSessions)
    .where(and(eq(s.agentSessions.id, sessionId), eq(s.agentSessions.appId, appId)))
    .limit(1);
  if (!row || !row.policyId) throw new ApiError(404, "session_not_found", "Session not found.");
  const rows = await db.select().from(s.provenanceSources).where(eq(s.provenanceSources.sessionId, sessionId)).orderBy(s.provenanceSources.createdAt);
  const sources: ProvenanceSource[] = rows.map((r) => ({
    id: r.id,
    type: r.type as ProvenanceSource["type"],
    trust: r.trust as ProvenanceSource["trust"],
    label: r.label,
    content: r.fingerprints.join("\n"),
    contentHash: r.contentHash,
    sensitivity: r.sensitivity as Sensitivity,
    createdAt: r.createdAt.toISOString(),
    relatedToolCallId: r.relatedToolCallId ?? undefined,
    signals: r.signals,
  }));
  return {
    id: row.id,
    appId,
    userId: row.userId,
    agentId: row.agentId,
    policyId: row.policyId,
    mandate: row.mandate as SessionState["mandate"],
    sources,
    readSensitivity: maxSensitivity(sources.map((x) => x.sensitivity)),
  };
}

const SourceType = z.enum(["document", "email", "web", "tool_output", "agent_message"]);

export const AddSourceBody = z
  .object({
    type: SourceType,
    label: z.string().min(1).max(200),
    sensitivity: SensitivitySchema.default("public"),
    /** Full-content mode (opt-in): the server extracts fingerprints and signals, then discards the text. */
    content: z.string().max(60_000).optional(),
    /** Privacy mode: emails/URLs found locally by the SDK. */
    fingerprints: z.array(z.string().min(3).max(512)).max(500).optional(),
    /** Locally detected signals. They can only escalate decisions, so accepting them is safe. */
    signals: z.array(Signal).max(20).optional(),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    relatedCallId: z.string().max(64).optional(),
  })
  .refine((b) => b.content !== undefined || b.fingerprints !== undefined, "send `content` or `fingerprints`");

export async function addSource(db: DB, principal: ApiPrincipal, sessionId: string, body: z.infer<typeof AddSourceBody>) {
  await loadSession(db, principal.app.id, sessionId);
  if (principal.agentId) {
    // A bound key may only add context to sessions its agent takes part in.
    const [row] = await db
      .select({ agentId: s.agentSessions.agentId, agentIds: s.agentSessions.agentIds })
      .from(s.agentSessions)
      .where(eq(s.agentSessions.id, sessionId))
      .limit(1);
    if (row.agentId !== principal.agentId && !row.agentIds.includes(principal.agentId))
      throw new ApiError(404, "session_not_found", "Session not found.");
  }
  if (body.relatedCallId) {
    const [rel] = await db
      .select({ id: s.toolCalls.id })
      .from(s.toolCalls)
      .where(and(eq(s.toolCalls.id, body.relatedCallId), eq(s.toolCalls.sessionId, sessionId)))
      .limit(1);
    if (!rel) throw new ApiError(400, "invalid_related_call", "relatedCallId must be a call of this session.");
  }
  return insertSource(db, sessionId, body);
}

export async function insertSource(db: DB, sessionId: string, body: z.infer<typeof AddSourceBody>) {
  const content = body.content ?? "";
  const fingerprints = [...new Set([...extractFingerprints(content), ...(body.fingerprints ?? []).map(normalizeValue)])].sort();
  const detected = detectInjectionSignals(body.type, content);
  const extra = body.signals ?? [];
  const signals = [...new Set([...detected, ...extra, ...(extra.length ? ["injection_suspected"] : [])])].sort();
  const id = newId("src");
  await db.insert(s.provenanceSources).values({
    id,
    sessionId,
    type: body.type,
    trust: trustForSourceType(body.type),
    label: body.label,
    contentHash: body.contentHash ?? sha256(content || fingerprints.join("\n")),
    fingerprints,
    sensitivity: body.sensitivity,
    signals,
    relatedToolCallId: body.relatedCallId ?? null,
  });
  return { sourceId: id, fingerprints: fingerprints.length, signals };
}
