# Contribuer à Hifrica

Merci de votre intérêt ! Hifrica est open source sous licence MIT. Ce guide résume comment proposer une modification.

## Lancer le projet en local

Prérequis : **Node.js 22** et **Docker**.

```bash
corepack enable          # fournit la version de pnpm déclarée dans package.json
pnpm install
pnpm build
pnpm -r test
```

Le moteur seul, sans base de données :

```bash
SIMULATORS_DIR="$PWD/simulators" pnpm dev:engine     # http://localhost:4000
```

Toute la plateforme (PostgreSQL et Valkey dans Docker, variables d'environnement à définir d'après [`.env.example`](.env.example)) :

```bash
docker run -d --rm --name hifrica-pg -p 5432:5432 \
  -e POSTGRES_USER=hifrica -e POSTGRES_PASSWORD=<mot-de-passe-local> -e POSTGRES_DB=hifrica postgres:16-alpine
docker run -d --rm --name hifrica-valkey -p 6379:6379 valkey/valkey:8-alpine

pnpm dev:api                                         # http://localhost:3000 (applique les migrations)
SIMULATORS_DIR="$PWD/simulators" pnpm dev:engine     # http://localhost:4000
pnpm dev:web                                         # http://localhost:5173
```

Le détail des variables par service est dans la section [Développement local](README.md#développement-local) du README.

## Une tâche, une branche, une pull request

1. Partez de `main` à jour et créez une branche pour **une seule** tâche (`fix/…`, `feat/…`, `docs/…`, `simulateur/…`).
2. Ouvrez une pull request vers `main` en remplissant le modèle : quoi, pourquoi, comment tester.
3. Toute pull request est relue par un membre de l'équipe, autre que son auteur, avant d'être fusionnée.

Avant d'ouvrir la pull request, ces commandes doivent passer :

```bash
pnpm build
pnpm -r test
pnpm licenses:check
pnpm licenses:md:check   # sinon : pnpm licenses:md, puis commitez LICENSES.md
```

## Deux façons de contribuer

- **Au code** : correction, fonctionnalité, test ou documentation, selon le parcours ci-dessus.
- **Un simulateur YAML** : écrivez-le dans l'éditeur de l'application ou dans `simulators/` (format décrit dans la section [Écrire son simulateur](README.md#écrire-son-simulateur) du README, schéma dans `packages/shared`). Un simulateur publié est partagé sous licence **CC BY 4.0**. Pour en proposer un dans le dépôt, ouvrez une issue « Nouveau simulateur » ou directement une pull request.

## Règles

- **Aucune vraie marque** : pas de nom, logo ou format propre à un opérateur ou à un service de paiement réel. Les simulateurs restent génériques.
- **Aucune donnée personnelle ni clé** : pas de vrai nom, numéro, email, PIN ni secret, dans le code, les tests, les simulateurs ou les issues. Ne commitez jamais de fichier `.env`.
- **Aucune dépendance GPL, AGPL ou LGPL** : `pnpm licenses:check` et la CI les refusent.
- **IA** : une contribution faite avec l'aide d'une IA doit être relue et comprise par son auteur, qui doit pouvoir l'expliquer.
- **Sécurité** : une faille se signale en privé, voir [`SECURITY.md`](SECURITY.md), jamais dans une issue publique.

En proposant une contribution, vous acceptez qu'elle soit publiée sous licence MIT, comme le reste du code.
