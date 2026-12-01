# Bots panel

One admin page for all four bots: WhatsApp status, ride-forwarding stats (rides per hour,
limits, skip reasons, per-group sends) and controls (forwarding on/off, pause, sources,
variety skip, limits, delay, per-group on/off and pinning) and the WhatsApp session (reconnect,
restart, reset with a fresh QR shown in the panel or a pairing code, end warm-up). Every change is logged
under **Activity**.

It is separate from the EaseCab team panel (`panel/`, leads) but shares its theme: the UI is
the `bots.html` entry of `panel/web`.

## How it reaches the bots

Each bot serves `/admin/*` on its own HTTP port (`core/adminApi.js`) when `PANEL_TOKEN` is
set in its `.env`. The panel calls them with that token, so a bot can live on any VPS.
Settings are written to the bot's `forwarder.json` and hot-reloaded.

## Deploy

1. `cp botpanel/.env.example botpanel/.env` and fill it in (gitignored).
2. Add the same `PANEL_TOKEN=` to each `bots/<bot>/.env`, then `pm2 restart <bot>`.
3. `cd panel/web && npm ci && npm run build`
4. `pm2 start ecosystem.config.cjs --only bots-panel && pm2 save`
5. Put a hostname in front of `127.0.0.1:8121` over https (nginx or cloudflared). The
   session cookie is `Secure`, so plain http won't log in.

Bots on another VPS are reached over their public port, so keep `PANEL_TOKEN` long and
prefer running the panel on the box that holds the bots.

Tests: `node --test tests/botpanel.test.js tests/forwarder-admin.test.js`.
