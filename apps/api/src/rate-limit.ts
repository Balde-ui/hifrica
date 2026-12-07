// Limite de débit des routes publiques de l'API, avec @fastify/rate-limit.
//
// - IP du client : req.ip, lue dans X-Forwarded-For grâce à trustProxy (un seul proxy, Caddy ou nginx),
//   regroupée par /64 en IPv6.
// - Compteurs dans Valkey (survivent aux redémarrages), via un client dédié sans file hors ligne : si Valkey
//   est arrêté, la commande échoue vite et la requête passe (skipOnError). Sans VALKEY_URL : en mémoire.
// - Au-delà : 429 { error: "too_many_requests", message } et l'en-tête Retry-After.
import rateLimit, { normalizeIP } from "@fastify/rate-limit";
import { isUuid } from "@hifrica/db";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Redis } from "ioredis";

type Env = Record<string, string | undefined>;

export const RATE_WINDOW_MS = 60_000;
/** Récepteur de démo (POST /api/demo/webhooks/:projectId) : requêtes par minute et par projet. */
export const DEFAULT_DEMO_WEBHOOK_PER_PROJECT = 30;
/**
 * Récepteur de démo : plafond par minute et par IP, tous projets confondus. Plus large que la limite par
 * projet : les webhooks de démo sont envoyés par le moteur et arrivent tous avec l'IP du serveur.
 */
export const DEFAULT_DEMO_WEBHOOK_IP_CEILING = 300;

const ERROR_LOG_INTERVAL_MS = 30_000;

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export interface DemoWebhookLimits {
  perProject: number;
  ipCeiling: number;
}

export function demoWebhookLimitsFromEnv(env: Env): DemoWebhookLimits {
  return {
    perProject: positiveInt(env.DEMO_WEBHOOK_RATE_LIMIT_PER_PROJECT, DEFAULT_DEMO_WEBHOOK_PER_PROJECT),
    ipCeiling: positiveInt(env.DEMO_WEBHOOK_RATE_LIMIT_IP_CEILING, DEFAULT_DEMO_WEBHOOK_IP_CEILING),
  };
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

/** IP du client (trustProxy : un seul proxy), regroupée par /64 en IPv6 comme le fait @fastify/rate-limit. */
export function clientIp(req: FastifyRequest): string {
  return normalizeIP(req.ip);
}

/** Un compteur : son nom pour la requête (null = ne s'applique pas) et son maximum par minute. */
export interface RateRule {
  key: (req: FastifyRequest) => string | null;
  max: number;
}

/**
 * Enregistre @fastify/rate-limit sur `scope` (plugin encapsulé de préférence) et renvoie le crochet
 * onRequest à poser sur les routes à limiter. Les règles sont vérifiées dans l'ordre : la première
 * dépassée répond 429 ; les en-têtes X-RateLimit-* sont ceux de la première règle appliquée.
 */
export function rateLimitHook(scope: FastifyInstance, opts: { rules: RateRule[]; redis: Redis | null; nameSpace: string }) {
  const { redis } = opts;
  void scope.register(rateLimit, {
    global: false,
    skipOnError: true,
    ...(redis ? { redis, nameSpace: opts.nameSpace } : {}),
  });
  if (redis) scope.addHook("onClose", async () => redis.disconnect());

  // Créés au premier appel : le décorateur createRateLimit n'existe qu'une fois le plugin chargé.
  let limiters: ReturnType<FastifyInstance["createRateLimit"]>[] | undefined;
  return async (req: FastifyRequest, reply: FastifyReply) => {
    limiters ??= opts.rules.map((rule) =>
      scope.createRateLimit({
        timeWindow: RATE_WINDOW_MS,
        skipOnError: true,
        max: rule.max,
        keyGenerator: (r) => rule.key(r) ?? "",
        // Règle sans objet pour cette requête : rien n'est compté.
        allowList: (r) => rule.key(r) === null,
      }),
    );
    let headersSet = false;
    for (const limiter of limiters) {
      const result = await limiter(req);
      if (result.isAllowed) continue;
      if (result.isExceeded) {
        const retryAfter = Math.max(1, result.ttlInSeconds);
        return reply
          .code(429)
          .header("Retry-After", String(retryAfter))
          .send({ error: "too_many_requests", message: `Trop de requêtes, réessayez dans ${retryAfter} s.` });
      }
      // ttl nul : compteur indisponible (Valkey en panne, requête acceptée), pas d'en-têtes trompeurs.
      if (!headersSet && result.ttl > 0) {
        headersSet = true;
        reply.header("X-RateLimit-Limit", String(result.max));
        reply.header("X-RateLimit-Remaining", String(result.remaining));
        reply.header("X-RateLimit-Reset", String(result.ttlInSeconds));
      }
    }
  };
}

/** Un seul compteur par IP. */
export function ipRateLimitHook(scope: FastifyInstance, opts: { perMinute: number; name: string; redis: Redis | null }) {
  return rateLimitHook(scope, {
    rules: [{ key: (req) => `${opts.name}:ip:${clientIp(req)}`, max: opts.perMinute }],
    redis: opts.redis,
    nameSpace: "hifrica-rl-api:",
  });
}

/**
 * Récepteur de démo : par projet (identifiant validé comme UUID, en minuscules), puis plafond par IP.
 * Un identifiant qui n'est pas un UUID (404 sans lecture en base) n'est compté que dans le plafond par IP.
 */
export function demoWebhookRateLimitHook(scope: FastifyInstance, opts: { limits: DemoWebhookLimits; redis: Redis | null }) {
  const projectOf = (req: FastifyRequest): string | null => {
    const id = (req.params as { projectId?: unknown } | undefined)?.projectId;
    return typeof id === "string" && isUuid(id) ? id.toLowerCase() : null;
  };
  return rateLimitHook(scope, {
    rules: [
      { key: (req) => (projectOf(req) ? `demo-webhooks:project:${projectOf(req)}` : null), max: opts.limits.perProject },
      { key: (req) => `demo-webhooks:ip:${clientIp(req)}`, max: opts.limits.ipCeiling },
    ],
    redis: opts.redis,
    nameSpace: "hifrica-rl-api:",
  });
}
