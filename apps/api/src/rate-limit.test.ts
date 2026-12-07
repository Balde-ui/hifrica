// Limite de débit de l'API : récepteur de démo (POST /api/demo/webhooks/:projectId, par projet puis par
// IP) et relais console → moteur (X-Forwarded-For écrit par l'API).
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { registerDemoWebhooks, type DemoConfirmationStore } from "./demo-webhooks.js";
import { engineRelayHeaders } from "./platform.js";
import {
  DEFAULT_DEMO_WEBHOOK_IP_CEILING,
  DEFAULT_DEMO_WEBHOOK_PER_PROJECT,
  demoWebhookLimitsFromEnv,
  ipRateLimitHook,
  type DemoWebhookLimits,
} from "./rate-limit.js";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "22222222-2222-4222-8222-222222222222";
const SERVER_IP = "203.0.113.10"; // tous les webhooks de démo viennent du serveur (le moteur)
const store: DemoConfirmationStore = { add: async () => true, list: async () => [] };

async function receiver(limits: DemoWebhookLimits, redis: Redis | null = null): Promise<FastifyInstance> {
  // Même trustProxy que l'API (index.ts) : un seul proxy devant elle.
  const app = Fastify({ logger: false, trustProxy: (_address, hop) => hop === 0 });
  registerDemoWebhooks(app, {
    loadSecret: async () => ({ status: "not_found" }),
    store,
    requireUser: async () => null,
    assertProjectOwner: async () => false,
    rateLimit: { limits, redis },
  });
  await app.ready();
  return app;
}

/** Requête sans signature : 401 invalid_signature (404 pour un identifiant invalide) tant que la limite n'est pas atteinte. */
const post = (app: FastifyInstance, projectId: string, ip = SERVER_IP) =>
  app.inject({
    method: "POST",
    url: `/api/demo/webhooks/${projectId}`,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    payload: "{}",
  });
const status = async (app: FastifyInstance, projectId: string, ip?: string) => (await post(app, projectId, ip)).statusCode;

describe("limite de débit du récepteur de démo", () => {
  const apps: FastifyInstance[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });
  const make = async (limits: DemoWebhookLimits, redis: Redis | null = null) => {
    const app = await receiver(limits, redis);
    apps.push(app);
    return app;
  };

  it("valeurs par défaut (30 par projet, 300 par IP) et variables d'environnement", () => {
    assert.deepEqual([DEFAULT_DEMO_WEBHOOK_PER_PROJECT, DEFAULT_DEMO_WEBHOOK_IP_CEILING], [30, 300]);
    assert.deepEqual(demoWebhookLimitsFromEnv({}), { perProject: 30, ipCeiling: 300 });
    assert.deepEqual(
      demoWebhookLimitsFromEnv({ DEMO_WEBHOOK_RATE_LIMIT_PER_PROJECT: "5", DEMO_WEBHOOK_RATE_LIMIT_IP_CEILING: "-1" }),
      { perProject: 5, ipCeiling: 300 },
    );
  });

  it("par projet : sous la limite → traitement normal ; au-delà → 429 JSON avec Retry-After", async () => {
    const app = await make({ perProject: 2, ipCeiling: 100 });
    for (let i = 0; i < 2; i++) {
      const res = await post(app, PROJECT_A);
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error, "invalid_signature");
      assert.equal(res.headers["x-ratelimit-limit"], "2");
      assert.equal(res.headers["x-ratelimit-remaining"], String(1 - i));
    }
    const res = await post(app, PROJECT_A);
    assert.equal(res.statusCode, 429);
    const retryAfter = Number(res.headers["retry-after"]);
    assert.ok(retryAfter >= 1 && retryAfter <= 60, String(res.headers["retry-after"]));
    assert.deepEqual(res.json(), { error: "too_many_requests", message: `Trop de requêtes, réessayez dans ${retryAfter} s.` });
  });

  it("compteurs séparés par projet, depuis la même IP (celle du serveur)", async () => {
    const app = await make({ perProject: 1, ipCeiling: 100 });
    assert.equal(await status(app, PROJECT_A), 401);
    assert.equal(await status(app, PROJECT_A), 429);
    assert.equal(await status(app, PROJECT_B), 401);
    // Même projet écrit en majuscules : même compteur.
    assert.equal(await status(app, PROJECT_B.toUpperCase()), 429);
  });

  it("plafond par IP, tous projets confondus ; une autre IP n'est pas concernée ; entrée forgée ignorée", async () => {
    const app = await make({ perProject: 100, ipCeiling: 2 });
    assert.equal(await status(app, PROJECT_A), 401);
    assert.equal(await status(app, PROJECT_B), 401);
    assert.equal(await status(app, "33333333-3333-4333-8333-333333333333"), 429);
    assert.equal(await status(app, PROJECT_A, "203.0.113.11"), 401);
    assert.equal(await status(app, PROJECT_A, `198.51.100.1, ${SERVER_IP}`), 429);
  });

  it("identifiant qui n'est pas un UUID : 404, compté seulement dans le plafond par IP", async () => {
    const app = await make({ perProject: 1, ipCeiling: 3 });
    assert.deepEqual([await status(app, "pas-un-uuid"), await status(app, "pas-un-uuid"), await status(app, "autre")], [404, 404, 404]);
    assert.equal(await status(app, "encore"), 429);
  });

  it("la route de lecture des confirmations n'est pas concernée", async () => {
    const app = await make({ perProject: 1, ipCeiling: 1 });
    await post(app, PROJECT_A);
    const read = await app.inject({ url: `/api/projects/${PROJECT_A}/demo/webhooks`, headers: { "x-forwarded-for": SERVER_IP } });
    assert.equal(read.statusCode, 401);
  });

  it("Valkey en panne : les requêtes passent", async () => {
    const down = new Redis("redis://127.0.0.1:1", { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    down.on("error", () => undefined);
    const app = await make({ perProject: 1, ipCeiling: 1 }, down);
    for (let i = 0; i < 4; i++) {
      const res = await post(app, PROJECT_A);
      assert.equal(res.statusCode, 401);
      assert.equal(res.headers["x-ratelimit-limit"], undefined);
    }
  });
});

describe("relais console → moteur : la limite du moteur compte par IP client réelle", () => {
  // Faux moteur sur un vrai port : trustProxy à un saut (comme le moteur), compteur par IP (1 par minute),
  // et une API minimale qui relaie avec engineRelayHeaders, exactement comme POST /api/projects/:id/send.
  let engine: FastifyInstance;
  let api: FastifyInstance;
  const seen: string[] = [];

  before(async () => {
    engine = Fastify({ logger: false, trustProxy: (_address, hop) => hop === 0 });
    const limit = ipRateLimitHook(engine, { perMinute: 1, name: "relay-test", redis: null });
    engine.get("/sim/x", { onRequest: limit }, async (req) => {
      seen.push(req.ip);
      return { ok: true };
    });
    await engine.listen({ host: "127.0.0.1", port: 0 });
    const { port } = engine.server.address() as AddressInfo;

    api = Fastify({ logger: false, trustProxy: (_address, hop) => hop === 0 });
    api.get("/relay", async (req) => {
      const headers = engineRelayHeaders({ clientIp: req.ip, key: `sk_test_${"a".repeat(43)}`, json: false });
      const res = await fetch(`http://127.0.0.1:${port}/sim/x`, { headers });
      return { status: res.status };
    });
    await api.ready();
  });
  after(async () => {
    await api?.close();
    await engine?.close();
  });

  const relay = async (xff: string) => (await api.inject({ url: "/relay", headers: { "x-forwarded-for": xff } })).json().status as number;

  it("deux utilisateurs avec des IP différentes → compteurs séparés", async () => {
    assert.equal(await relay("203.0.113.20"), 200);
    assert.equal(await relay("203.0.113.21"), 200);
    assert.deepEqual(seen, ["203.0.113.20", "203.0.113.21"]);
    assert.equal(await relay("203.0.113.20"), 429);
  });

  it("un client ne peut pas usurper une IP : l'API écrit l'en-tête, elle ne relaie pas celui du client", async () => {
    // Le client forge « 203.0.113.30 » devant sa vraie IP : l'API garde sa vraie IP (dernier saut).
    assert.equal(await relay("203.0.113.30, 203.0.113.21"), 429);
    assert.equal(seen.includes("203.0.113.30"), false);
    const headers = engineRelayHeaders({ clientIp: "203.0.113.40", key: "k", scenario: "echec", json: true });
    assert.deepEqual(headers, {
      authorization: "Bearer k",
      "x-forwarded-for": "203.0.113.40",
      "x-hifrica-scenario": "echec",
      "content-type": "application/json",
    });
  });
});
