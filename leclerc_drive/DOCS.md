# Leclerc Drive MCP

Serveur MCP qui remplit le panier E.Leclerc Drive depuis Claude. Il ne fait rien au-delà du panier :
aucune validation, aucun créneau, aucun paiement.

## Isolation

- **Pare-feu interne** (iptables, par utilisateur), vérifié à chaque démarrage. Si une vérification
  échoue, l'add-on refuse de démarrer.
  - Le serveur MCP, Chromium et noVNC n'ont **aucune sortie réseau**, pas même le DNS (vérifié au
    démarrage).
  - Seul le proxy filtrant sort, en HTTPS (443) vers des adresses publiques uniquement : jamais le
    réseau local ni Home Assistant.
- **Proxy filtrant** : il n'accepte que les hôtes de `proxy-allow.txt` (voir plus bas) et journalise chaque connexion
  dans le journal de l'add-on (une ligne JSON par décision).
- **Utilisateurs sans privilèges** : chaque service tourne sous un utilisateur dédié, sans capacité.
- **Aucun accès à Home Assistant** : ni API Supervisor, ni API HA, ni dossier partagé.
- **Session Leclerc** : elle est conservée dans `/data`, mais **exclue des sauvegardes HA**. Après
  une restauration, il faut se reconnecter.

## Options

| Option | Rôle |
| --- | --- |
| `token` | Jeton Bearer exigé par le MCP (32 caractères au moins : `openssl rand -hex 32`). |
| `mcp_allowed_networks` | Réseaux autorisés à joindre le port MCP 8766. Via l'add-on Tailscale, les connexions arrivent depuis la passerelle Docker : ajouter `172.30.32.1/32` (le jeton reste exigé). |
| `status_token` | Facultatif : jeton du tableau de bord en lecture seule `GET /status` (voir plus bas). Vide : pas de `/status`. |
| `watch_usuals_time` | Facultatif (`HH:MM`, défaut `08:30`, vide : désactivé) : chaque jour à cette heure, lit une fois la page « Mes produits habituels » du compte, pour que `/status` signale les promos et les prix au plus bas sur ces produits. |
| `watch_cart_time` | Facultatif (`HH:MM`, défaut `17:30`, vide : désactivé) : chaque jour à cette heure, relit le panier, pour que `/status` signale une ligne devenue indisponible ou dont le prix a changé depuis l'ajout. |
| `proxy_mode` | `enforce` (bloque hors liste) ou `observe` (laisse passer mais journalise `would-block`, pour compléter la liste une fois). |

## Hôtes autorisés : `proxy-allow.txt`

Fichier `/addon_configs/<slug>/proxy-allow.txt` (dossier `addon_configs` de Studio Code Server ou de
Samba), créé au premier démarrage avec la liste par défaut. Une entrée par ligne, `nom.tld` (exact) ou
`*.nom.tld` (tous les sous-domaines), `#` pour un commentaire. **Redémarrer l'add-on** après une
modification. Une entrée invalide ou un fichier vide empêche l'add-on de démarrer.

Pour trouver ce qui manque : passer `proxy_mode` à `observe`, refaire l'action, lire les lignes
`would-block` du journal, ajouter ce qui est légitime, puis revenir à `enforce`.

## Première connexion

1. Démarrer l'add-on, puis ouvrir le panneau **Leclerc Drive** (ingress).
2. La fenêtre Chromium s'ouvre toute seule dans le panneau, en quelques secondes (jusqu'à une minute
   sur un Raspberry Pi).
3. Se connecter à Leclerc Drive dans cette fenêtre et choisir son drive.

## Fermeture au repos

Après `idle_close_minutes` minutes sans utilisation (10 par défaut, 0 = jamais), l'add-on ferme Chromium
pour libérer sa mémoire. Il le rouvre tout seul à la demande suivante de Claude, pour les lectures
quotidiennes, ou quand on ouvre le panneau. La session Leclerc est conservée. Chromium ne se ferme
jamais pendant une requête ni tant que le panneau est ouvert.

## Claude Code

```bash
claude mcp add --scope user --transport http leclerc-drive http://<ip-du-pi>:8766/mcp --header "Authorization: Bearer <token>"
```

## Tableau de bord Home Assistant : `/status`

Avec l'option `status_token` (32 caractères au moins, différente de `token`), l'add-on sert
`GET http://<ip-du-pi>:8766/status` en lecture seule, derrière ce second jeton : le panier tel que le
serveur l'a vu en dernier, l'état de la session Leclerc, le total du panier de chaque jour, et
l'historique des prix des produits passés par le panier ou mémorisés en habituels.

Les prix sont notés au passage des recherches et des lectures du panier. En plus, avec
`watch_usuals_time` et `watch_cart_time`, l'add-on lit lui-même, une fois par jour, la page des
produits habituels (une requête) et le panier : lecture seule, rien n'est jamais modifié ni
commandé. `/status` donne alors, dans `products`, un champ `deal` (`promo` ou `prix_bas`, avec
`since`) sur les produits habituels intéressants ce jour-là, et, dans `cart.items`, `available` et
`addedPrice` (prix au moment de l'ajout). L'historique est dans `/addon_configs/<slug>/historique/`
(`prix.jsonl`, `paniers.jsonl`), une ligne JSON par relevé.

Exemple côté HA (`configuration.yaml`, le jeton dans `secrets.yaml`) :

```yaml
rest:
  - resource: http://<ip-du-pi>:8766/status
    headers:
      Authorization: !secret leclerc_status_bearer   # "Bearer <status_token>"
    scan_interval: 60
    sensor:
      - name: Panier Leclerc
        unique_id: leclerc_panier
        value_template: "{{ value_json.cart.total if value_json.cart else 0 }}"
        unit_of_measurement: "€"
        json_attributes_path: "$.cart"
        json_attributes: [at, itemCount, lines, items]
```
