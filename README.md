# API Key Reseller Proxy

A lightweight, zero-dependency OpenAI-compatible proxy backend built with Node.js (v22+) and built-in `node:sqlite`. It lets you keep your bulk upstream API key private while issuing and managing individual customer API keys with token quotas, RPM rate limits, model allowlists, expiration dates, and usage logs.

## Features

- **Zero npm dependencies**: Uses Node.js built-in `http`, `fetch`, `crypto`, and `node:sqlite`.
- **OpenAI-compatible `/v1/*` proxy**: Supports `/v1/chat/completions` (streaming SSE + non-streaming), `/v1/embeddings`, `/v1/models`, etc.
- **Per-key controls**:
  - Token quota (`max_tokens`) & top-up endpoint
  - Requests-per-minute (`rpm_limit`) rate limiting
  - Allowed models restriction (`allowed_models`)
  - Expiration timestamp (`expires_at`) & instant enable/disable
- **Admin Web Dashboard**: Available at `/admin` (protected by `ADMIN_SECRET`).
- **SQLite persistence**: Stores hashed customer keys (SHA-256) and usage logs in `./data/proxy.db`.

---

## Quick Start (Local)

1. Copy `.env.example` to `.env` and fill in your bulk key and a strong `ADMIN_SECRET`:

   ```bash
   cp .env.example .env
   ```

2. Start the server (requires Node.js >= 22.5):

   ```bash
   npm start
   ```

3. Open the Admin Dashboard at `http://localhost:3000/admin`, enter your `ADMIN_SECRET`, and generate a customer key (`sk-cust-...`).

4. Customers use any OpenAI SDK or client by pointing `baseURL` to your server:

   ```js
   import OpenAI from 'openai';

   const client = new OpenAI({
     baseURL: 'https://your-domain.com/v1',
     apiKey: 'sk-cust-...',
   });
   ```

5. Run tests:

   ```bash
   npm test
   ```

---

## Free Forever 24/7 Deployment in Asia

### Option 1: Oracle Cloud Infrastructure (OCI) Always Free Tier (Recommended)

Oracle Cloud is the only major cloud provider offering **24/7 free-forever Linux VMs in Asia** (Singapore, Tokyo, Osaka, Seoul, Hyderabad, Mumbai) with up to 10 TB/month outbound bandwidth:
- **ARM Ampere A1**: Up to 4 OCPUs and 24 GB RAM total (Always Free)
- **AMD Micro (`VM.Standard.E2.1.Micro`)**: 2 VMs with 1/8 OCPU and 1 GB RAM each (Always Free)

> Note: OCI requires a credit/debit card for identity verification, but stays \$0/month as long as you stay within Always Free shapes. If ARM capacity is temporarily full in Singapore/Tokyo, use an AMD Micro VM (this app uses ~40 MB RAM and runs easily on 1 GB RAM) or pick Osaka/Seoul.

#### Deployment Steps on OCI Ubuntu VM

1. **Create the VM** in OCI Console (choose **Singapore**, **Tokyo**, **Osaka**, or **Seoul**, Ubuntu 24.04).
2. **Open ports 80 and 443** in OCI Console -> Virtual Cloud Network -> Security List -> Ingress Rules (`0.0.0.0/0` TCP ports `80, 443`).
3. **SSH into the VM** and open firewall + install Docker:

   ```bash
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
   sudo netfilter-persistent save

   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER
   ```

4. **Upload this project** to the VM (via `git` or `scp`), create `.env`, and start it:

   ```bash
   cp .env.example .env
   nano .env   # set UPSTREAM_API_KEY and ADMIN_SECRET
   docker compose up -d
   ```

5. **Add free automatic HTTPS with Caddy** (point a domain or free DuckDNS/nip.io subdomain to your VM's public IP):

   ```bash
   sudo apt install -y caddy
   ```

   Edit `/etc/caddy/Caddyfile`:

   ```caddy
   api.yourdomain.com {
       reverse_proxy localhost:3000
   }
   ```

   Reload Caddy:

   ```bash
   sudo systemctl reload caddy
   ```

Your proxy is now live 24/7 in Asia at `https://api.yourdomain.com/v1` and your dashboard at `https://api.yourdomain.com/admin`.

---

### Option 2: Cloudflare Workers + D1 (Zero-Server, No Card Needed)

If you don't want to manage a VPS or verify a card on Oracle Cloud:
- **Cloudflare Workers** runs on Asia edge locations (Singapore, Tokyo, Hong Kong, etc.) with **100,000 requests/day free forever**, 24/7, no sleep, and free HTTPS (`*.workers.dev`).
- Paired with **Cloudflare D1** (free SQLite: 5M reads/day, 100k writes/day).
- Note: The current codebase uses `node:http` + `node:sqlite` for Docker/VPS deployment. If you prefer Cloudflare Workers, we can adapt the proxy handler to a Worker + D1 script.

### Why Not Other "Free" Hosts?

- **Google Cloud Always Free (`e2-micro`)**: Free tier VMs are only in US regions (`us-west1`, `us-central1`, `us-east1`), not Asia.
- **Render Free Tier**: Spins down after 15 minutes of inactivity (not 24/7).
- **Fly.io**: No longer offers a permanent free tier for new accounts.
