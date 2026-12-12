import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { DecisionVerifier } from "../../packages/sdk-ts/src/verify";
import { getDb } from "@/server/db/client";
import * as s from "@/server/db/schema";
import { type TokenAlg, createApp, ed25519For, rotateTokenKey, tokenKeyFor } from "@/server/integration/apps";
import * as v1 from "@/server/integration/service";

type DB = Awaited<ReturnType<typeof getDb>>;
type App = typeof s.apps.$inferSelect;

const principal = (app: App) => ({ keyId: "setup", app, agentId: null, scopes: ["admin" as const, "check" as const, "verify" as const] });

async function setUp(db: DB, id: string, tokenAlg: TokenAlg) {
  const app = await createApp(db, { id, name: id, createdBy: "u_bob", tokenAlg });
  const p = principal(app);
  await v1.putTool(db, p, "lookup", { name: "lookup", kind: "source", risk: "low", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } });
  await v1.putAgent(db, p, "bot", { name: "bot", allowedTools: ["lookup"], active: true });
  return app;
}

async function issue(db: DB, app: App, q: string) {
  const p = principal(app);
  const { sessionId } = await v1.openSession(db, p, { userRef: "u", agentId: "bot", agents: [], prompt: "look things up", mandate: { tools: ["lookup"], resources: [], destinations: [] } });
  const r = await v1.check(db, p, { sessionId, agentId: "bot", tool: "lookup", args: { q } });
  expect(r.decision).toBe("ALLOW");
  return r.decisionToken!;
}

const reload = async (db: DB, id: string) => (await db.select().from(s.apps).where(eq(s.apps.id, id)))[0];
const offlineFor = (app: App, alg: TokenAlg) =>
  new DecisionVerifier(alg === "ed25519" ? { publicKey: ed25519For(app).publicKey, appId: app.id } : { key: tokenKeyFor(app), appId: app.id });

/** Audit finding F6: rotating an app's token key invalidates its outstanding tokens, and only its own. */
describe.each(["hmac", "ed25519"] as const)("rotate-token-key (%s)", (alg) => {
  it("rejects old tokens, accepts new ones with the new key only, and leaves other apps alone", async () => {
    const db = await getDb();
    const app = await setUp(db, `rot-${alg}`, alg);
    const other = await setUp(db, `keep-${alg}`, alg);
    const oldToken = await issue(db, app, "a");
    const otherToken = await issue(db, other, "a");

    expect(await rotateTokenKey(db, app.id, "cli")).toEqual({ appId: app.id, tokenKeyVersion: app.tokenKeyVersion + 1 });
    const rotated = await reload(db, app.id);
    expect(rotated.tokenKeyVersion).toBe(app.tokenKeyVersion + 1);

    // Old token: refused by the server and by offline verifiers holding the new key.
    expect(await v1.verifyToken(db, principal(rotated), { token: oldToken, tool: "lookup", args: { q: "a" }, consume: true })).toMatchObject({ valid: false, code: "BAD_SIGNATURE" });
    expect(await offlineFor(rotated, alg).verify(oldToken, "lookup", { q: "a" })).toMatchObject({ valid: false, code: "BAD_SIGNATURE" });

    // New token: valid online and offline with the new key; the old key refuses it.
    const newToken = await issue(db, rotated, "b");
    expect(await offlineFor(rotated, alg).verify(newToken, "lookup", { q: "b" })).toMatchObject({ valid: true });
    expect(await offlineFor(app, alg).verify(newToken, "lookup", { q: "b" })).toMatchObject({ valid: false, code: "BAD_SIGNATURE" });
    expect(await v1.verifyToken(db, principal(rotated), { token: newToken, tool: "lookup", args: { q: "b" }, consume: true })).toMatchObject({ valid: true });

    // Other apps keep their key and their outstanding tokens.
    const untouched = await reload(db, other.id);
    expect(untouched.tokenKeyVersion).toBe(other.tokenKeyVersion);
    expect(await v1.verifyToken(db, principal(untouched), { token: otherToken, tool: "lookup", args: { q: "a" }, consume: true })).toMatchObject({ valid: true });

    const mine = (await db.select().from(s.auditEvents).where(eq(s.auditEvents.type, "app.token_key_rotated"))).filter((e) => e.appId === app.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ severity: "warning", actorId: "cli" });
  });

  it("refuses the demo app and unknown apps", async () => {
    const db = await getDb();
    await expect(rotateTokenKey(db, "demo", "cli")).rejects.toThrow();
    await expect(rotateTokenKey(db, `missing-${alg}`, "cli")).rejects.toThrow("Unknown app.");
  });
});
