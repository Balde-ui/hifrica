# Hifrica derrière un nginx existant (mode B)

À utiliser quand un nginx installé sur l'hôte termine déjà le HTTPS (certbot) pour d'autres services. Caddy ne démarre pas dans ce mode.

1. Dans le `.env` du serveur, activer l'override, puis lancer les conteneurs :

   ```bash
   # .env
   COMPOSE_FILE=docker-compose.yml:docker-compose.nginx.yml
   ```

   ```bash
   docker compose up -d --build
   ```

   web, api et engine écoutent alors sur `127.0.0.1:8100`, `8101` et `8102` uniquement.

2. Copier la configuration nginx (en adaptant les domaines si besoin) :

   ```bash
   sudo cp infra/nginx/hifrica-proxy.conf /etc/nginx/snippets/hifrica-proxy.conf
   sudo cp infra/nginx/hifrica.conf.example /etc/nginx/sites-available/hifrica.conf
   sudo ln -s /etc/nginx/sites-available/hifrica.conf /etc/nginx/sites-enabled/hifrica.conf
   ```

3. Vérifier puis recharger nginx :

   ```bash
   sudo nginx -t
   sudo systemctl reload nginx
   ```

4. Obtenir les certificats (certbot ajoute le 443 et la redirection HTTP → HTTPS) :

   ```bash
   sudo certbot --nginx -d hifrica.site -d www.hifrica.site -d app.hifrica.site -d sim.hifrica.site
   ```

Les DNS des quatre domaines doivent déjà pointer vers le serveur.
