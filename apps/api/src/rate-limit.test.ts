// Limite de débit par IP du récepteur de démo (POST /api/demo/webhooks/:projectId).
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { registerDemoWebhooks, type DemoConfirmationStore } from "./demo-webhooks.js";
import { DEFAULT_DEMO_WEBHOOK_PER_IP, demoWebhookLimitFromEnv } from "./rate-limit.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const URL = `/api/demo/webhooks/${PROJECT}`;
const store: DemoConfirmationStore = { add: async () => true, list: async () => [] };

async function receiver(perMinute: number, redis: Redis | null = null): Promise<FastifyInstance> {
  // Même trustProxy que l'API (index.ts) : un seul proxy devant elle.
  const app = Fastify({ logger: false, trustProxy: (_address, hop) => hop === 0 });
  registerDemoWebhooks(app, {
    loadSecret: async () => ({ status: "not_found" }),
    store,
    requireUser: async () => null,
    assertProjectOwner: async () => false,
    rateLimit: { perMinute, redis },
  });
  await app.ready();
  return app;
}

/** Requête sans signature : 401 invalid_signature tant que la limite n'est pas atteinte. */
const post = (app: FastifyInstance, ip: string) =>
  app.inject({ method: "POST", url: URL, headers: { "content-type": "application/json", "x-forwarded-for": ip }, payload: "{}" });

describe("limite de débit du récepteur de démo", () => {
  const apps: FastifyInstance[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });
  const make = async (perMinute: number, redis: Redis | null = null) => {
    const app = await receiver(perMinute, redis);
    apps.push(app);
    return app;
  };

  it("valeur par défaut (30 par minute) et variable d'environnement", () => {
    assert.equal(DEFAULT_DEMO_WEBHOOK_PER_IP, 30);
    assert.equal(demoWebhookLimitFromEnv({}), 30);
    assert.equal(demoWebhookLimitFromEnv({ DEMO_WEBHOOK_RATE_LIMIT_PER_IP: "5" }), 5);
    assert.equal(demoWebhookLimitFromEnv({ DEMO_WEBHOOK_RATE_LIMIT_PER_IP: "-1" }), 30);
  });

  it("sous la limite → traitement normal ; au-delà → 429 JSON avec Retry-After", async () => {
    const app = await make(2);
    for (let i = 0; i < 2; i++) {
      const res = await post(app, "203.0.113.10");
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error, "invalid_signature");
      assert.equal(res.headers["x-ratelimit-limit"], "2");
    }
    const res = await post(app, "203.0.113.10");
    assert.equal(res.statusCode, 429);
    const retryAfter = Number(res.headers["retry-after"]);
    assert.ok(retryAfter >= 1 && retryAfter <= 60, String(res.headers["retry-after"]));
    assert.deepEqual(res.json(), { error: "too_many_requests", message: `Trop de requêtes, réessayez dans ${retryAfter} s.` });
  });

  it("compteurs séparés par IP client (X-Forwarded-For), entrée forgée ignorée", async () => {
    const app = await make(1);
    assert.equal((await post(app, "203.0.113.11")).statusCode, 401);
    assert.equal((await post(app, "198.51.100.1, 203.0.113.11")).statusCode, 429);
    assert.equal((await post(app, "203.0.113.12")).statusCode, 401);
  });

  it("la route de lecture des confirmations n'est pas concernée", async () => {
    const app = await make(1);
    await post(app, "203.0.113.13");
    const read = await app.inject({ url: `/api/projects/${PROJECT}/demo/webhooks`, headers: { "x-forwarded-for": "203.0.113.13" } });
    assert.equal(read.statusCode, 401);
  });

  it("Valkey en panne : les requêtes passent", async () => {
    const down = new Redis("redis://127.0.0.1:1", { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    down.on("error", () => undefined);
    const app = await make(1, down);
    for (let i = 0; i < 4; i++) {
      const res = await post(app, "203.0.113.14");
      assert.equal(res.statusCode, 401);
      assert.equal(res.headers["x-ratelimit-limit"], undefined);
    }
  });
});
