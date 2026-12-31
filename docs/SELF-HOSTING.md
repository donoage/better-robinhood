# 24/7 Self-Hosting Guide (One-Click Deploy)

Better Robinhood is **100% self-hosted and open source** — there is no central Better Robinhood cloud, and your Robinhood OAuth tokens never touch anyone else's servers.

By default, running Better Robinhood on your laptop keeps plain **broker-native `GTC` orders** (equity `limit`, `stop`, `stop_limit`, and option `limit`) active on Robinhood's servers even when your computer is off. However, **server-side Price Triggers, OCO Brackets, and Trailing Stops** require your BFF process to stay online.

To keep triggers, OCO brackets, and trailing stops running **24/7 even when your laptop is closed**, spin up your own private container on any always-on provider below in ~2 minutes.

---

## One-Click Providers Comparison

| Provider | 1-Click Hookup | Persistent Disk (SQLite + Encrypted Tokens) | Always-On Cost | Best For |
| :--- | :--- | :---: | :---: | :--- |
| **Render** | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/donoage/better-robinhood) | Auto-provisioned 1 GB disk at `/data` (`render.yaml`) | ~$7/mo (`starter`) | Easiest true 1-click setup (auto-generates `RH_ACCESS_TOKEN` & URL) |
| **Fly.io** | [![Deploy to Fly.io](https://img.shields.io/badge/Deploy_to_Fly.io-7B3BE2?style=for-the-badge&logo=flydotio&logoColor=white)](https://fly.io/deploy?source=https://github.com/donoage/better-robinhood) | Auto-mounted 1 GB volume at `/data` (`fly.toml`) | ~$3–5/mo (`512mb`) | Cheapest always-on VM with fast global edge routing |
| **Railway** | Import repo + attach `/data` volume (`deploy/railway.toml`) | Mounted Volume at `/data` | ~$5/mo (usage) | Great UI & instant logs |
| **DigitalOcean** | [![Deploy to DO](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/donoage/better-robinhood/tree/main) | ⚠️ **Ephemeral container disk** — restarts/redeploys wipe OAuth tokens and armed SQLite triggers. Not for 24/7 triggers; use a **DO Droplet + Docker Compose** instead | ~$5/mo (`basic-xxs`) | Existing DigitalOcean users (UI/testing only; for durable triggers use a Droplet + Docker Compose) |
| **Docker + Tailscale** | `docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.tailscale.yml up -d --build` | Named Docker volume at `/data` | $0 (own hardware) | Mac Mini, Raspberry Pi, NAS, Coolify, or private VPS with zero public ports |

> **Important:** Open your hosted instance directly in your browser (the Electron desktop app does not point at a remote VPS backend). Always run **exactly 1 instance** (`instance_count: 1` / `min_machines_running = 1`) and do not simultaneously run the local desktop app against the same Robinhood OAuth refresh token while your 24/7 server is active. Free scale-to-zero tiers are not suitable because they sleep when idle and do not mount persistent disks.
>
> **DigitalOcean App Platform warning:** App Platform containers have **ephemeral disks**. Every restart or redeploy wipes `/data`, destroying your encrypted OAuth session (`session.enc`) and every armed stop / OCO bracket in SQLite, so triggers silently stop protecting you. For 24/7 durable triggers use a **DigitalOcean Droplet + Docker Compose** (named volume at `/data`), or Render / Fly.io / Railway with a persistent volume.

---

## 3-Step Hookup (Render / Fly.io / Railway / Docker)

### 1. Deploy your private container
- **Render:** Click **Deploy to Render** above. Render reads `render.yaml`, attaches a persistent `/data` disk, and auto-generates `RH_ACCESS_TOKEN`. Copy the generated `RH_ACCESS_TOKEN` from your Render service **Environment** tab.
- **Fly.io:** Click **Deploy to Fly.io** or run:
  ```bash
  fly launch --no-deploy
  fly secrets set RH_ACCESS_TOKEN="$(openssl rand -hex 24)"
  fly deploy
  ```
- **Docker Compose (Home Server / Coolify / VPS):**
  ```bash
  export RH_ACCESS_TOKEN="$(openssl rand -hex 24)"
  docker compose -f deploy/docker-compose.yml up -d --build
  ```
- **Docker Compose + Tailscale (Private Zero-Public-Port Mode):**
  ```bash
  export TS_AUTHKEY="tskey-auth-..."
  export RH_ACCESS_TOKEN="$(openssl rand -hex 24)"
  docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.tailscale.yml up -d --build
  ```

### 2. Unlock your deployed dashboard
Open your deployed HTTPS URL (for example `https://better-robinhood-xxxx.onrender.com` or `https://your-app.fly.dev`) and sign in using your **`RH_ACCESS_TOKEN`** (you can also bookmark `https://your-host/#code=YOUR_RH_ACCESS_TOKEN`).

### 3. Connect Robinhood OAuth (Loopback Callback Paste)
Because Robinhood's official MCP OAuth 2.1 flow uses a `127.0.0.1` loopback redirect URI:
1. Click **Connect Robinhood** in your hosted dashboard and approve access on Robinhood.
2. Robinhood redirects your browser to `http://127.0.0.1:41973/oauth/callback?code=...&state=...` (which will show "can't connect" because the server is remote — that is expected).
3. Copy that full URL from your browser address bar, paste it into the **"Self-Hosted / Remote Server — Paste OAuth Redirect URL"** box inside the Connect modal, and click **Complete Sign-In**.

Your remote BFF completes the PKCE token exchange directly with Robinhood and stores the encrypted token bundle (`session.enc`, AES-256-GCM, `chmod 0600`) on your `/data` volume. From that moment on, your price triggers, OCO brackets, and trailing stops stay armed 24/7 even when your computer is turned off.

---

## Environment Variables Reference

| Variable | Required for Cloud | Description |
| :--- | :---: | :--- |
| `RH_ACCESS_TOKEN` | **Yes** | Strong random secret (16+ chars) required to unlock the web UI and allow non-loopback `RH_HOST=0.0.0.0` binding. |
| `RH_HOST` | Yes | Set to `0.0.0.0` inside containers. Refuses to start on non-loopback unless `RH_ACCESS_TOKEN` (or dev override) is set. |
| `RH_PORT` / `PORT` | Auto | Port to listen on (`PORT` is auto-detected on Render, Railway, Fly, and DigitalOcean; defaults to `41973`). |
| `RH_DATA_DIR` | Yes | Persistent mount path (e.g., `/data`) for SQLite ledger (`cockpit.sqlite`) and AES-256-GCM encrypted OAuth session (`session.enc`). |
| `RH_PUBLIC_URL` | Auto | Auto-detected from `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN`, `FLY_APP_NAME`, or DigitalOcean `APP_URL`. Set manually for custom domains / Tailscale URLs. |
| `RH_ALLOWED_HOSTS` | Optional | Comma-separated extra hostnames allowed in `Host`/`Origin` headers (e.g. `my-box.tail1234.ts.net`). When `RH_ACCESS_TOKEN` is set, `*.ts.net` hosts (Tailscale Serve) are allowed automatically. |
| `RH_OAUTH_REDIRECT_URI` | Optional | Override OAuth redirect URI (defaults to `http://127.0.0.1:41973/oauth/callback` for universal Robinhood MCP compatibility). |
