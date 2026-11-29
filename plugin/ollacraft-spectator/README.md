# OllaCraftSpectator (Plugin Paper 1.20.4)

Plugin serveur Paper 1.20.4 permettant à n'importe quel joueur (TLauncher vanilla sans mod) de suivre automatiquement le bot en spectateur et de voir ses stats IA en scoreboard.

## Compilation

Depuis la racine du projet :

```bash
make plugin
```

Le `.jar` est généré dans `plugin/ollacraft-spectator/build/libs/ollacraft-spectator-1.0.0.jar`.

## Déploiement sur `mc-server`

1. Copier `ollacraft-spectator-1.0.0.jar` dans `/data/plugins/` sur le serveur.
2. Configurer `/data/plugins/OllaCraftSpectator/config.yml` avec l'URL de l'API du bot (`http://100.116.13.102:3100/status`) et la clé `BOT_API_KEY` du `.env`.
3. Redémarrer `mc-server` (`docker restart mc-server`).

## Commandes en jeu

- `/follow [on|off|status]` : active/désactive le mode spectateur automatique sur le bot (y compris lors des respawns et changements de dimension).
- `/ollahud [on|off|reload]` : affiche/masque le scoreboard temps réel à droite de l'écran ou recharge `config.yml`.
