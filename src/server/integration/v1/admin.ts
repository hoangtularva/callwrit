/** /v1 administration (scope: admin): tool specs and agents. */
import { and, desc, eq, max } from "drizzle-orm";
import { z } from "zod";
import { ToolSpecSchema, compileToolSpec } from "../../../../packages/core/src/tool-spec";
import type { DB } from "@/server/db/client";
import * as s from "@/server/db/schema";
import { writeAudit } from "@/server/enforcement/audit";
import { newId } from "@/server/enforcement/ids";
import { type ApiPrincipal, agentKey } from "../apps";
import { invalidateCatalog } from "../catalog";
import { ApiError, Ref } from "./shared";

export async function listTools(db: DB, principal: ApiPrincipal) {
  const rows = await db
    .select()
    .from(s.toolSpecs)
    .where(and(eq(s.toolSpecs.appId, principal.app.id), eq(s.toolSpecs.active, true)))
    .orderBy(s.toolSpecs.name, desc(s.toolSpecs.version));
  const latest = new Map(rows.map((r) => [r.name, r] as const).reverse());
  return { tools: [...latest.values()].map((r) => ({ name: r.name, version: r.version, spec: r.spec })) };
}

/** Save a new version of a tool spec. Invalid specs are rejected with actionable errors. */
export async function putTool(db: DB, principal: ApiPrincipal, name: string, spec: unknown) {
  const parsed = ToolSpecSchema.safeParse(spec);
  if (!parsed.success)
    throw new ApiError(400, "invalid_tool_spec", "Tool spec is invalid.", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  if (parsed.data.name !== name) throw new ApiError(400, "name_mismatch", "spec.name must equal the path name.");
  try {
    compileToolSpec(parsed.data);
  } catch (err) {
    throw new ApiError(400, "invalid_tool_spec", (err as Error).message);
  }
  const saved = await db.transaction(async (raw) => {
    const tx = raw as unknown as DB;
    const [{ v }] = await tx
      .select({ v: max(s.toolSpecs.version) })
      .from(s.toolSpecs)
      .where(and(eq(s.toolSpecs.appId, principal.app.id), eq(s.toolSpecs.name, name)));
    const version = (v ?? 0) + 1;
    await tx.update(s.toolSpecs).set({ active: false }).where(and(eq(s.toolSpecs.appId, principal.app.id), eq(s.toolSpecs.name, name)));
    await tx.insert(s.toolSpecs).values({ id: newId("ts"), appId: principal.app.id, name, version, spec: parsed.data });
    await writeAudit(tx, { type: "tool_spec.saved", appId: principal.app.id, actorId: `app:${principal.keyId}`, payload: { name, version, kind: parsed.data.kind, risk: parsed.data.risk } });
    return { name, version };
  });
  invalidateCatalog(principal.app.id); // after commit, so no reader re-caches the old version
  return saved;
}

export const PutAgentBody = z.object({
  name: z.string().min(1).max(120),
  /** Upper bound on any mandate: tools this agent may ever request. */
  allowedTools: z.array(z.string().max(64)).max(100),
  active: z.boolean().default(true),
});

export async function putAgent(db: DB, principal: ApiPrincipal, agentRef: string, body: z.infer<typeof PutAgentBody>) {
  const id = agentKey(principal.app.id, Ref.parse(agentRef));
  const values = { id, appId: principal.app.id, name: body.name, allowedTools: body.allowedTools, active: body.active };
  await db.insert(s.agents).values(values).onConflictDoUpdate({ target: s.agents.id, set: { name: values.name, allowedTools: values.allowedTools, active: values.active } });
  await writeAudit(db, { type: "agent.saved", appId: principal.app.id, actorId: `app:${principal.keyId}`, payload: { agentId: agentRef, allowedTools: body.allowedTools, active: body.active } });
  return { agentId: agentRef, allowedTools: body.allowedTools, active: body.active };
}
