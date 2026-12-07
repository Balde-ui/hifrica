// Limite de débit des routes de simulateur (HTTP et USSD), avec @fastify/rate-limit.
//
// - Clé de test présente et bien formée (Bearer sk_test_ + 43 caractères) : compteur par clé, plus un
//   plafond par IP (sans lui, une clé inventée à chaque requête ouvrirait un compteur neuf à chaque fois).
// - Sinon : compteur par IP.
// - Compteurs dans Valkey (survivent aux redémarrages). Valkey absent ou injoignable : la requête passe
//   (skipOnError), la limite est une protection, pas un point de panne. Sans VALKEY_URL : compteurs en mémoire.
// - La clé n'est jamais stockée en clair : seule une empreinte SHA-256 tronquée sert de nom de compteur.
import { createHash } from "node:crypto";
import rateLimit, { normalizeIP } from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { KEY_HEADER } from "./auth.js";
import { dedicatedValkey } from "./valkey.js";

type Env = Record<string, string | undefined>;

export const RATE_WINDOW_MS = 60_000;
/** Requêtes par minute et par clé de test. */
export const DEFAULT_PER_KEY = 120;
/** Requêtes par minute et par IP, sans clé bien formée. */
export const DEFAULT_PER_IP = 60;
/** Requêtes par minute et par IP, toutes clés confondues (plusieurs développeurs derrière une même IP). */
export const DEFAULT_IP_CEILING = 600;

/** Routes limitées : tous les appels aux simulateurs (le reste — /, /health, /:simulator — ne l'est pas). */
const SIMULATOR_ROUTES = new Set(["/:simulator/*", "/:simulator/ussd"]);

export interface EngineRateLimits {
  perKey: number;
  perIp: number;
  ipCeiling: number;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function rateLimitsFromEnv(env: Env): EngineRateLimits {
  return {
    perKey: positiveInt(env.ENGINE_RATE_LIMIT_PER_KEY, DEFAULT_PER_KEY),
    perIp: positiveInt(env.ENGINE_RATE_LIMIT_PER_IP, DEFAULT_PER_IP),
    ipCeiling: positiveInt(env.ENGINE_RATE_LIMIT_IP_CEILING, DEFAULT_IP_CEILING),
  };
}

/** IP du client (trustProxy : un seul proxy), regroupée par /64 en IPv6 comme le fait @fastify/rate-limit. */
function clientIp(req: FastifyRequest): string {
  return normalizeIP(req.ip);
}

/** Empreinte de la clé de test si l'en-tête est bien formé, sinon null. */
function keyFingerprint(req: FastifyRequest): string | null {
  const match = KEY_HEADER.exec(req.headers.authorization ?? "");
  return match ? createHash("sha256").update(match[1]).digest("hex").slice(0, 32) : null;
}

/** Nom du compteur principal : par clé si elle est bien formée, sinon par IP. */
export function primaryRateKey(req: FastifyRequest): string {
  const fingerprint = keyFingerprint(req);
  return fingerprint ? `key:${fingerprint}` : `ip:${clientIp(req)}`;
}

/** Client Valkey réservé à la limite : sans file hors ligne, une commande échoue vite si Valkey est arrêté. */
function limiterValkey(): Redis | null {
  return dedicatedValkey("rate-limit", { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 500 });
}

function tooManyRequests(reply: FastifyReply, ttlInSeconds: number) {
  const retryAfter = Math.max(1, ttlInSeconds);
  return reply.code(429).header("Retry-After", String(retryAfter)).send({ error: "too_many_requests", retryAfter });
}

export interface RateLimitOptions {
  /** Valeurs par minute ; par défaut lues dans l'environnement. */
  limits?: EngineRateLimits;
  /** Client Valkey des compteurs ; par défaut un client dédié si VALKEY_URL est définie (null : en mémoire). */
  redis?: Redis | null;
}

/** À appeler après registerValkey. */
export function registerRateLimit(app: FastifyInstance, env: Env, options: RateLimitOptions = {}): void {
  const limits = options.limits ?? rateLimitsFromEnv(env);
  const redis = options.redis !== undefined ? options.redis : limiterValkey();
  void app.register(rateLimit, {
    global: false,
    skipOnError: true,
    ...(redis ? { redis, nameSpace: "hifrica-rl-engine:" } : {}),
  });

  // Créés au premier appel : le décorateur createRateLimit n'existe qu'une fois le plugin chargé.
  let primary: ReturnType<FastifyInstance["createRateLimit"]> | undefined;
  let ceiling: ReturnType<FastifyInstance["createRateLimit"]> | undefined;

  app.addHook("onRequest", async (req, reply) => {
    if (!SIMULATOR_ROUTES.has(req.routeOptions.url ?? "")) return;
    primary ??= app.createRateLimit({
      timeWindow: RATE_WINDOW_MS,
      skipOnError: true,
      keyGenerator: primaryRateKey,
      max: (_req, key) => (key.startsWith("key:") ? limits.perKey : limits.perIp),
    });
    const result = await primary(req);
    if (result.isAllowed) return;
    if (result.isExceeded) return tooManyRequests(reply, result.ttlInSeconds);
    // ttl nul : compteur indisponible (Valkey en panne, requête acceptée), pas d'en-têtes trompeurs.
    if (result.ttl > 0) {
      reply.header("X-RateLimit-Limit", String(result.max));
      reply.header("X-RateLimit-Remaining", String(result.remaining));
      reply.header("X-RateLimit-Reset", String(result.ttlInSeconds));
    }

    // Plafond par IP pour les requêtes avec clé (une requête sans clé est déjà comptée par IP ci-dessus).
    if (!result.key.startsWith("key:")) return;
    ceiling ??= app.createRateLimit({
      timeWindow: RATE_WINDOW_MS,
      skipOnError: true,
      keyGenerator: (r) => `ip-ceiling:${clientIp(r)}`,
      max: limits.ipCeiling,
    });
    const capped = await ceiling(req);
    if (!capped.isAllowed && capped.isExceeded) return tooManyRequests(reply, capped.ttlInSeconds);
  });
}
