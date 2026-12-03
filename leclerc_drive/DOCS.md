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
2. Lancer une recherche depuis Claude (par exemple « trouve les drives autour de 69000 ») : la
   fenêtre Chromium s'ouvre dans le panneau.
3. Se connecter à Leclerc Drive dans cette fenêtre et choisir son drive.

## Claude Code

```bash
claude mcp add --scope user --transport http leclerc-drive http://<ip-du-pi>:8766/mcp --header "Authorization: Bearer <token>"
```
