// Limite de débit des routes de simulateur : moteur réel (buildApp), sans base, compteurs en mémoire,
// et un client Valkey injoignable pour vérifier que la limite ne bloque jamais le service.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { DEFAULT_IP_CEILING, DEFAULT_PER_IP, DEFAULT_PER_KEY, rateLimitsFromEnv, type EngineRateLimits } from "./rate-limit.js";
import { loadSimulators } from "./simulators.js";

const SIMULATORS_DIR = fileURLToPath(new URL("../../../simulators", import.meta.url));
const simulators = loadSimulators(SIMULATORS_DIR, () => undefined);
const CHECKOUT = "/paiement-mobile-generique/v1/checkout/abc";

const keyHeader = (c: string) => ({ authorization: `Bearer sk_test_${c.repeat(43)}` });
/** IP du client vue par le moteur : la dernière entrée de X-Forwarded-For, ajoutée par le proxy. */
const fromIp = (ip: string) => ({ "x-forwarded-for": ip });

async function engine(limits: EngineRateLimits, redis: Redis | null = null): Promise<FastifyInstance> {
  const app = buildApp({ simulators, env: {}, logger: false, rateLimit: { limits, redis } });
  await app.ready();
  return app;
}

describe("limite de débit du moteur", () => {
  const apps: FastifyInstance[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });
  const make = async (limits: EngineRateLimits, redis: Redis | null = null) => {
    const app = await engine(limits, redis);
    apps.push(app);
    return app;
  };

  it("valeurs par défaut et variables d'environnement (entiers > 0 seulement)", () => {
    assert.deepEqual(rateLimitsFromEnv({}), { perKey: DEFAULT_PER_KEY, perIp: DEFAULT_PER_IP, ipCeiling: DEFAULT_IP_CEILING });
    assert.deepEqual(
      rateLimitsFromEnv({ ENGINE_RATE_LIMIT_PER_KEY: "10", ENGINE_RATE_LIMIT_PER_IP: "0", ENGINE_RATE_LIMIT_IP_CEILING: "abc" }),
      { perKey: 10, perIp: DEFAULT_PER_IP, ipCeiling: DEFAULT_IP_CEILING },
    );
  });

  it("par clé : sous la limite → réponse normale, au-delà → 429 JSON avec Retry-After", async () => {
    const app = await make({ perKey: 3, perIp: 100, ipCeiling: 100 });
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ url: CHECKOUT, headers: { ...keyHeader("a"), ...fromIp("203.0.113.1") } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["x-ratelimit-limit"], "3");
      assert.equal(res.headers["x-ratelimit-remaining"], String(2 - i));
    }
    const res = await app.inject({ url: CHECKOUT, headers: { ...keyHeader("a"), ...fromIp("203.0.113.1") } });
    assert.equal(res.statusCode, 429);
    const retryAfter = Number(res.headers["retry-after"]);
    assert.ok(retryAfter >= 1 && retryAfter <= 60, String(res.headers["retry-after"]));
    assert.deepEqual(res.json(), { error: "too_many_requests", retryAfter });
  });

  it("compteurs séparés par clé (même IP) et par IP (sans clé)", async () => {
    const app = await make({ perKey: 2, perIp: 2, ipCeiling: 100 });
    const call = (headers: Record<string, string>) => app.inject({ url: CHECKOUT, headers }).then((r) => r.statusCode);
    const ip = fromIp("203.0.113.2");
    assert.deepEqual([await call({ ...keyHeader("b"), ...ip }), await call({ ...keyHeader("b"), ...ip })], [200, 200]);
    assert.equal(await call({ ...keyHeader("b"), ...ip }), 429);
    // Autre clé, même IP : compteur neuf.
    assert.equal(await call({ ...keyHeader("c"), ...ip }), 200);
    // Sans clé (401, mais compté) : par IP, indépendamment des clés.
    assert.deepEqual([await call(ip), await call(ip)], [401, 401]);
    assert.equal(await call(ip), 429);
    // Autre IP : compteur neuf. Une clé mal formée est comptée par IP, comme une requête sans clé
    // (sans base, le bouchon local l'accepte quand même : 200).
    const other = { ...fromIp("203.0.113.3"), authorization: "Bearer sk_test_court" };
    assert.deepEqual([await call(other), await call(other)], [200, 200]);
    assert.equal(await call(other), 429);
  });

  it("l'IP est celle du client (X-Forwarded-For), pas celle du proxy ; une entrée forgée par le client est ignorée", async () => {
    const app = await make({ perKey: 100, perIp: 1, ipCeiling: 100 });
    const call = (xff: string) => app.inject({ url: CHECKOUT, headers: { "x-forwarded-for": xff } }).then((r) => r.statusCode);
    assert.equal(await call("203.0.113.4"), 401);
    assert.equal(await call("198.51.100.9, 203.0.113.4"), 429); // même client réel malgré l'entrée forgée
    assert.equal(await call("203.0.113.5"), 401); // autre client derrière le même proxy
  });

  it("route USSD limitée elle aussi ; /health ne l'est pas", async () => {
    const app = await make({ perKey: 1, perIp: 100, ipCeiling: 100 });
    const ussd = () =>
      app.inject({ method: "POST", url: "/mobile-money-ussd/ussd", headers: { ...keyHeader("d"), "content-type": "application/json" }, payload: {} });
    assert.notEqual((await ussd()).statusCode, 429);
    const limited = await ussd();
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error, "too_many_requests");
    for (let i = 0; i < 3; i++) assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
  });

  it("plafond par IP : des clés différentes depuis une même IP finissent par être refusées", async () => {
    const app = await make({ perKey: 100, perIp: 100, ipCeiling: 3 });
    const codes: number[] = [];
    for (const c of ["e", "f", "g", "h"]) {
      codes.push((await app.inject({ url: CHECKOUT, headers: { ...keyHeader(c), ...fromIp("203.0.113.6") } })).statusCode);
    }
    assert.deepEqual(codes, [200, 200, 200, 429]);
    // Une autre IP n'est pas concernée.
    assert.equal((await app.inject({ url: CHECKOUT, headers: { ...keyHeader("e"), ...fromIp("203.0.113.7") } })).statusCode, 200);
  });

  it("relais de l'API (même IP de conteneur) : avec X-Forwarded-For, compteurs séparés par utilisateur", async () => {
    // Toutes les requêtes de la console arrivent depuis le conteneur de l'API ; plafond par IP à 1.
    const app = await make({ perKey: 100, perIp: 100, ipCeiling: 1 });
    const fromApi = (c: string, clientIp?: string) =>
      app
        .inject({ url: CHECKOUT, remoteAddress: "172.18.0.5", headers: { ...keyHeader(c), ...(clientIp ? fromIp(clientIp) : {}) } })
        .then((r) => r.statusCode);
    // engineRelayHeaders (API) envoie l'IP du client : deux utilisateurs, deux plafonds.
    assert.equal(await fromApi("j", "203.0.113.60"), 200);
    assert.equal(await fromApi("k", "203.0.113.61"), 200);
    assert.equal(await fromApi("j", "203.0.113.60"), 429);
    // Sans l'en-tête (ancien relais), tous les utilisateurs partageraient le plafond du conteneur.
    assert.equal(await fromApi("l"), 200);
    assert.equal(await fromApi("m"), 429);
  });

  it("Valkey en panne : les requêtes passent, sans en-têtes de limite trompeurs", async () => {
    // Port fermé, aucune reconnexion, aucune file hors ligne : chaque commande échoue immédiatement.
    const down = new Redis("redis://127.0.0.1:1", { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    down.on("error", () => undefined);
    const app = await make({ perKey: 1, perIp: 1, ipCeiling: 1 }, down);
    try {
      for (let i = 0; i < 5; i++) {
        const res = await app.inject({ url: CHECKOUT, headers: { ...keyHeader("i"), ...fromIp("203.0.113.8") } });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["x-ratelimit-limit"], undefined);
      }
      assert.equal((await app.inject({ url: CHECKOUT, headers: fromIp("203.0.113.8") })).statusCode, 401);
      assert.equal((await app.inject({ url: CHECKOUT, headers: fromIp("203.0.113.8") })).statusCode, 401);
    } finally {
      down.disconnect();
    }
  });
});
