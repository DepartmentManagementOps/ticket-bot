# Discord Ticket Bot + Live Web Dashboard

A Discord ticket bot with a fast web dashboard where staff can see, reply to, claim and close tickets in real time.

**Ticket types (new)**
- Create as many types as you like (up to 25) from **Settings ⚙️** on the dashboard, e.g. *General Support*, *Billing*, *Report a player*
- Each type has: name, emoji (normal or custom), short description, button colour, its own **handling roles**, and optionally its own **category**
- The panel shows one button per type. Editing, reordering, disabling or deleting a type updates every posted panel instantly
- New tickets ping only that type's roles, and only those roles (plus head staff) can see the channel

**Bot**
- `/panel` (or *Post panel* on the dashboard) posts the ticket panel → user picks a type and fills a short form → private channel like `billing-0007` is created
- Claim / Close buttons in each ticket, plus `/claim`, `/close [reason]`, `/add @user`, `/remove @user`
- Every message is saved; on close a summary + transcript link goes to your log channel and the user's DMs
- One-open-ticket-per-user limit (configurable)

**Dashboard**
- Log in with Discord. Staff (your staff role or Manage Server) see everything; regular users see only their own tickets/transcripts
- Live updates over Server-Sent Events — new tickets and messages appear instantly, no refresh
- Reply from the browser (the bot posts it in the channel under your name), claim, close with a reason
- Filters (Open / Unclaimed / Mine / Closed / All), search by subject, user, user ID or `#id`, stats bar
- Works on phones (single-pane layout)

**Why it's fast:** SQLite in WAL mode with indexes and prepared statements (list queries ≈1 ms), push updates instead of polling, gzip, cached static assets, vanilla JS with no framework or build step.

---

## Setup (≈10 minutes)

### 1. Create the Discord application
1. Go to https://discord.com/developers/applications → **New Application**.
2. **Bot** tab → *Reset Token* → copy it (`DISCORD_TOKEN`). Turn on **Message Content Intent**.
3. **OAuth2** tab → copy *Client ID* and *Client Secret*. Under *Redirects* add `http://localhost:3000/auth/callback` (and your real domain later, e.g. `https://tickets.example.com/auth/callback`).
4. Invite the bot (replace `CLIENT_ID`):
   ```
   https://discord.com/oauth2/authorize?client_id=CLIENT_ID&scope=bot+applications.commands&permissions=268553232
   ```
   (View Channels, Send Messages, Embed Links, Attach Files, Read History, Manage Channels, Manage Roles.)
   Make sure the bot's role sits **above** your staff role in Server Settings → Roles.

### 2. Get your IDs
Turn on Developer Mode (User Settings → Advanced), then right-click to *Copy ID* for your server, staff role, ticket category (optional) and log channel (optional).

### 3. Configure & run
Requires Node.js 18.17+ (20 or 22 recommended).
```bash
cp .env.example .env     # fill in the values
npm install
npm start
```
Open http://localhost:3000 and sign in. Go to **⚙️ Settings** to set up your ticket types and their roles (a *General Support* type is created for you to start), then post a panel from there or run `/panel` in a channel.

Upgrading from the first version? Just replace the files and restart — the database is migrated automatically, and old panels keep working until you post a new one.

---

## Who can do what
| Who | How they're identified | Can |
|---|---|---|
| Admin | **Manage Server** permission | Everything, plus Settings (ticket types & panels) |
| Head staff | `STAFF_ROLE_ID` | See and handle **every** ticket type |
| Type staff | Has a role assigned to a ticket type | See, reply, claim and close tickets **of that type only** — in Discord and on the dashboard |
| Users | Everyone else | Open tickets; read their own transcripts on the dashboard |

If you delete a type, its open tickets stay open and head staff can still handle them. `MAX_OPEN_PER_USER` counts across all types.

## Check your server first
Run this on the server, in the project folder, after `npm ci`:
```bash
npm run check
```
It tests everything and tells you exactly how to fix anything that fails:
- **Server:** Node version, CPU type (x64 or Arm), RAM and swap, disk space
- **Speed:** writes 20,000 test messages and times how fast tickets load on *your* disk
- **.env:** missing or invalid values, weak session secret, port free
- **Discord:** bot token, Message Content intent, client secret, bot is in the server, staff role exists, bot has the right permissions, category and log channel exist
- **Domain:** resolves, points at *this* server's IP, and the dashboard is reachable over HTTPS

## Free domain (no purchase needed)
1. Go to https://www.duckdns.org, sign in, and create a subdomain, e.g. `mytickets` → `mytickets.duckdns.org`.
2. Set its IP to your server's public IP (shown on the Oracle instance page) and click *update ip*.
3. Caddyfile:
   ```
   mytickets.duckdns.org {
     reverse_proxy localhost:3000
   }
   ```
   `sudo systemctl reload caddy`. Caddy gets a free HTTPS certificate automatically.
4. In `.env`: `BASE_URL=https://mytickets.duckdns.org`, and add `https://mytickets.duckdns.org/auth/callback` under OAuth2 → Redirects.
5. `npm run check` to confirm it all lines up.

Tip: an Oracle instance keeps its public IP unless you delete it. If the IP ever changes, just update it on duckdns.org and run `npm run check`.

## Deploying
- Any VPS / Railway / Fly.io works. Keep `data/` on a persistent volume (it holds the SQLite DB).
- Set `BASE_URL` to your public HTTPS URL and add `BASE_URL/auth/callback` to the OAuth2 redirects.
- Behind nginx, disable buffering for live updates:
  ```nginx
  location / { proxy_pass http://127.0.0.1:3000; proxy_set_header Host $host;
               proxy_set_header X-Forwarded-Proto $scheme; proxy_buffering off; proxy_read_timeout 1h; }
  ```
- Docker: `docker build -t ticket-bot . && docker run -d --env-file .env -v $PWD/data:/app/data -p 3000:3000 ticket-bot`
- Back up by copying `data/tickets.db`.

## Project layout
```
src/index.js   starts bot + web server
src/bot.js     discord.js bot: panel, modal, channels, commands, message logging
src/web.js     Express: Discord OAuth, JSON API, SSE live stream, static files
src/db.js      SQLite schema, migrations, prepared queries
src/access.js  who can see/handle which ticket types
src/bus.js     in-process event bus (bot → browsers)
public/        dashboard (index.html, app.js, style.css)
```

## Notes
- Discord attachment links in old transcripts expire after a while (Discord signs CDN URLs). Text is kept forever.
- The bot is built for one server (`GUILD_ID`). Slash commands are registered to that server on start, so they show up instantly.
- Message edits/deletes in Discord aren't mirrored; the transcript keeps the original message.
