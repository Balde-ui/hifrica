// Limite de débit par IP des routes publiques de l'API, avec @fastify/rate-limit.
//
// - IP du client : req.ip, lue dans X-Forwarded-For grâce à trustProxy (un seul proxy, Caddy ou nginx),
//   regroupée par /64 en IPv6.
// - Compteurs dans Valkey (survivent aux redémarrages), via un client dédié sans file hors ligne : si Valkey
//   est arrêté, la commande échoue vite et la requête passe (skipOnError). Sans VALKEY_URL : en mémoire.
// - Au-delà : 429 { error: "too_many_requests", message } et l'en-tête Retry-After.
import rateLimit, { normalizeIP } from "@fastify/rate-limit";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Redis } from "ioredis";

type Env = Record<string, string | undefined>;

export const RATE_WINDOW_MS = 60_000;
/** Récepteur de démo (POST /api/demo/webhooks/:projectId) : requêtes par minute et par IP. */
export const DEFAULT_DEMO_WEBHOOK_PER_IP = 30;

const ERROR_LOG_INTERVAL_MS = 30_000;

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function demoWebhookLimitFromEnv(env: Env): number {
  return positiveInt(env.DEMO_WEBHOOK_RATE_LIMIT_PER_IP, DEFAULT_DEMO_WEBHOOK_PER_IP);
}

/** Client Valkey réservé aux compteurs (null sans VALKEY_URL). Erreurs de connexion loguées au plus toutes les 30 s. */
export function limiterValkey(env: Env, log: Pick<FastifyBaseLogger, "error">): Redis | null {
  const url = env.VALKEY_URL;
  if (!url) return null;
  const client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 500 });
  let last = 0;
  client.on("error", (err: Error & { code?: string }) => {
    const now = Date.now();
    if (now - last < ERROR_LOG_INTERVAL_MS) return;
    last = now;
    log.error({ source: "rate-limit", code: err.code, reason: err.message }, "Valkey injoignable");
  });
  return client;
}

export interface IpRateLimitOptions {
  /** Requêtes par minute et par IP. */
  perMinute: number;
  /** Préfixe des compteurs (un par route limitée). */
  name: string;
  /** Client Valkey ; null : compteurs en mémoire. Fermé avec l'instance. */
  redis: Redis | null;
}

/**
 * Enregistre @fastify/rate-limit sur `scope` (plugin encapsulé de préférence) et renvoie le crochet
 * onRequest à poser sur les routes à limiter.
 */
export function ipRateLimitHook(scope: FastifyInstance, opts: IpRateLimitOptions) {
  const { redis } = opts;
  void scope.register(rateLimit, {
    global: false,
    skipOnError: true,
    ...(redis ? { redis, nameSpace: "hifrica-rl-api:" } : {}),
  });
  if (redis) scope.addHook("onClose", async () => redis.disconnect());

  // Créé au premier appel : le décorateur createRateLimit n'existe qu'une fois le plugin chargé.
  let limiter: ReturnType<FastifyInstance["createRateLimit"]> | undefined;
  return async (req: FastifyRequest, reply: FastifyReply) => {
    limiter ??= scope.createRateLimit({
      timeWindow: RATE_WINDOW_MS,
      skipOnError: true,
      max: opts.perMinute,
      keyGenerator: (r) => `${opts.name}:${normalizeIP(r.ip)}`,
    });
    const result = await limiter(req);
    if (result.isAllowed) return;
    if (result.isExceeded) {
      const retryAfter = Math.max(1, result.ttlInSeconds);
      return reply
        .code(429)
        .header("Retry-After", String(retryAfter))
        .send({ error: "too_many_requests", message: `Trop de requêtes, réessayez dans ${retryAfter} s.` });
    }
    // ttl nul : compteur indisponible (Valkey en panne, requête acceptée), pas d'en-têtes trompeurs.
    if (result.ttl > 0) {
      reply.header("X-RateLimit-Limit", String(result.max));
      reply.header("X-RateLimit-Remaining", String(result.remaining));
      reply.header("X-RateLimit-Reset", String(result.ttlInSeconds));
    }
  };
}
