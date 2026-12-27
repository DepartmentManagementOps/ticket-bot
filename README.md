# Discord Ticket Bot + Live Web Dashboard

A Discord ticket bot with a fast web dashboard where staff can see, reply to, claim and close tickets in real time.

**Nothing hard-coded: set everything up on the web dashboard**
- `.env` holds only secrets and server values (token, client ID/secret, server ID, port, URL, session secret)
- Everything else — head staff role, default category, log channel, open-ticket limit, closing behaviour, inactivity auto-close, brand name, embed colour, panel text, the welcome line and the default form question — lives in the database and can be changed live on the dashboard (**Settings → General**). Posted panels update by themselves
- There are no built-in ticket types: you create your own
- Every role, category and channel field takes either a pick from the list or a **pasted ID** (Developer Mode → right-click → *Copy ID*)

**Panels**
- As many panels as you like, each in its own channel with its own title, text (Discord formatting and new lines), side colour, footer and **its own set of ticket types** — e.g. a *Support* panel (Miscellaneous Support, Command Audience) and a *Reports* panel (Lower / Middle / Upper / Executive Management)
- Each panel is a **dropdown menu** (type name, emoji and description per option, custom placeholder) or **buttons**
- Build them on the dashboard (**Settings → Panels**, with a live preview). Editing a panel, or any of its ticket types, updates the message in place

**Ticket types**
- Create up to 25 types on the dashboard (**Settings → Ticket types**), e.g. *General Support*, *Rank Appeals*, *Event Hosting*
- Each type has: name, emoji, short description, button colour, its own **handling roles**, specific **people** (user IDs — added to every ticket of that type, pinged, and able to handle it like staff), optional **category**, optional **transcript channel** (falls back to the default one), and its own **form** (up to 4 questions; there is no separate subject: it is taken from the first answer, short or long, required or optional), and an optional **opening message** (a heading and the first thing the bot says, with `{user}`, `{staff}`, `{subject}`, `{number}`, `{type}`)
- Editing, reordering, disabling or deleting a type updates every posted panel instantly

**Bot**
- A user picks a type from a panel (dropdown or button) and fills its form → private channel like `rank-appeals-0007` is created, and that type's team is pinged
- **Ticket buttons** on its first message:
  - **Claim / Release** (click again to release; if someone else has it you get a *Take over* button), **Close** (optional reason), **Dashboard**
  - **Priority**, **Rename**, **Transfer** (moves it to another type's team: swaps access, renames, moves category, pings the new roles), **People** (add or remove users), **Note** (internal, dashboard only)
- **Slash commands** inside a ticket (staff for that type; `/close` also works for the opener): `/add`, `/remove`, `/claim` (`take_over` to take someone else's), `/unclaim`, `/close`, `/rename`, `/priority`, `/transfer` (asks for a handover note), `/note`, `/waiting` (who owes the next reply), `/stage` (types with stages), `/snippet` (shows a saved reply only to you, to copy and send yourself)
- There is no setup command — all setup is on the dashboard
- Every message is saved, and **edits and deletes are mirrored** into the transcript (deleted messages are kept, struck through)
- On close: summary + a **self-contained HTML transcript file** go to the type's transcript channel, or the default one (so the record survives without the dashboard), and the opener gets a DM with **1–5 star rating** buttons
- Optional **reminders**: if a ticket sits unclaimed with no staff reply for a set number of minutes, its team is pinged once more
- **Channel names** from a template: `{type}-{number}` by default, or e.g. `{user}-{number}`
- Optional **transcript in the opener's DM** (internal notes are never included)
- Optional **inactivity auto-close**: warns after a set number of quiet hours, then closes after a grace period unless someone replies
- Tracks **first response time**, claim time and who closed each ticket, for analytics
- Bot status shows how many tickets are open

**Dashboard** (themed after the R&A roster: paper and night themes, sage accent, Schola / Instrument Sans / Plex Mono, ruled ledgers)
- Log in with Discord. Staff see the tickets of the types they handle; regular users see only their own tickets/transcripts
- **Overview** home for staff: today's figures, what needs attention (urgent first, then the longest without a reply), your queue, team workload, a 14-day trend and recent activity
- **Command palette** (`Ctrl K` / `⌘ K`): jump to any ticket by number, name or subject, any page or settings tab, or switch theme
- **Wait badges**: tickets nobody on staff has answered show how long they've waited (red once past the reminder time)
- **Export CSV** from Analytics: every ticket in the period with response and close times, ratings and who handled it
- Live updates over Server-Sent Events — new tickets, messages, edits and status changes appear instantly
- Reply from the browser, or write **internal notes** that only staff see (never posted to Discord or shown to the opener)
- **Saved replies** with `{user}`, `{staff}`, `{ticket}` placeholders, picked from the composer
- Set **priority** (low / normal / high / urgent), **transfer** to another type, claim, **take over** someone else's claim, release, rename, close with a reason, download the transcript
- Details panel: the opener's history (ticket count, open tickets, average rating, blacklist status), their form answers and earlier tickets
- Filters (Open / Unclaimed / Mine / Closed / All, type, priority), sort (newest, recent activity, priority, oldest), search by subject, user, claimer, `#id`, user ID **or message text**
- **Analytics**: opened and closed per day, average first response and time to close, ratings, tickets by type, busiest hours, and a staff table (replies, notes, claims, closes) for 7 / 14 / 30 / 90 days
- Unread markers, desktop notifications for new tickets, drafts kept per ticket, keyboard shortcuts (`Ctrl K` palette, `/` search, `J`/`K` next/previous, `R` reply, `N` note, `G H` overview, `G A` analytics, `?` list them all)
- Auto / Light / Dark theme switch; works on phones (single-pane layout)

**Built to run unattended**
- **Daily database backups**, rotated (14 days by default), plus a one-click download on the dashboard
- **Audit log**: every change in Settings (settings, ticket types, panels, saved replies, blacklist, backup downloads) with who, when, and old → new values
- **System tab**: Discord connection and latency, server, ticket and message counts, database size, uptime and version
- `/healthz` for uptime monitors (503 if the database is unusable), a Docker `HEALTHCHECK`, and a hardened systemd unit in `deploy/`
- If Discord login fails, the dashboard stays up, shows why, and the bot retries every minute
- Tested: `npm test` covers settings, ticket types, panels, access rules, ticket commands, reminders, closing, the web API (auth, CSRF, admin checks, audit) and backups; GitHub Actions runs it on every push

**Why it's fast:** SQLite in WAL mode with indexes and prepared statements, push updates instead of polling, gzip, long-cached fonts and images, vanilla JS with no framework or build step.

**Hardened:** Content-Security-Policy, CSRF header check, per-user write rate limit, staff-only data (notes, user history) never sent to ticket openers, clean shutdown on SIGTERM.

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

### 2. Get your server ID
Turn on Developer Mode (User Settings → Advanced), then right-click your server → *Copy ID* (`GUILD_ID`). Roles, channels and people are set later on the dashboard (pick from a list or paste an ID).

### 3. Configure & run
Requires Node.js 20+ (22 or 24 recommended).
```bash
cp .env.example .env     # fill in the values
npm install
npm start
```
Then open http://localhost:3000, sign in with an account that has **Manage Server**, and go to **⚙️ Settings**:
- **General** — head staff role, default category, default transcript channel, limits, closing, branding and messages
- **Ticket types** — create your types: roles, people (search by name or paste a user ID), category, transcript channel, button colour and form questions
- **Panels** — pick a channel, the ticket types and dropdown-or-buttons, write the text, check the live preview, then post. Edit or delete posted panels in place
- **Saved replies** and **Blacklist**

A "Still to do" box lists what's missing.

If the bot can't reach Discord (bad token, Message Content intent off, network), the dashboard stays up and shows why at the top of the page, and the bot retries every minute.

Upgrading? Just replace the files and restart — the database is migrated automatically, settings that used to be in `.env` are imported once (after that, change them on the dashboard), and old panels keep working until you post a new one.

---

## Who can do what
| Who | How they're identified | Can |
|---|---|---|
| Admin | **Manage Server** permission | Everything, plus Settings (ticket types, panels, saved replies, blacklist) |
| Head staff | The head staff role (Settings → General; optional) | See and handle **every** ticket type |
| Type staff | Has a role assigned to a ticket type, is one of its named people, or matches its roster rule (rank, roster or department on the DMO Roster) | See, reply, claim and close tickets **of that type only** — in Discord and on the dashboard |
| Users | Everyone else | Open tickets; read their own transcripts on the dashboard |

If you delete a type, its open tickets stay open and head staff can still handle them. The open-ticket limit counts across all types. A type with no roles or people, when no head staff role is set, is handled by admins only.

## DMO Roster link
The bot can connect to the DMO Roster site (Cloudflare Pages). Once linked:
- **Roster card on every ticket**: staff see the opener's rank, roster, departments, LOA, strikes and quota in the ticket's side panel, with a link to their profile. A short card (rank, roster, departments, LOA) is also posted in the new ticket channel; this can be turned off.
- **Roster access on ticket types**: open a type up to members by lowest rank, roster (Worker, Management, Leadership) and/or department. Matching members can see, reply, claim and close its tickets like the type's roles, and can be pinged too.
- **Ticket stats on the roster**: each staff member's claimed, closed, replies, open, median first response and rating appear on their roster page (**Activity → Tickets**), updated every 15 minutes.

Members are matched by the Discord account linked to their roster entry. The bot copies the roster every 5 minutes and keeps the last copy if the roster is unreachable. Private subdepartments, notes and punishments are never sent to the bot.

To connect:
1. Make a secret: `openssl rand -hex 32`.
2. Bot: add `ROSTER_SECRET=<secret>` to `.env`, then `sudo systemctl restart ticket-bot`.
3. Roster: Cloudflare → Workers & Pages → the roster → Settings → Variables and Secrets → add a **Secret** `TICKETS_SECRET` with the same value, then redeploy.
4. Dashboard → Settings → **Roster**: enter the roster's address (e.g. `https://your-roster.pages.dev`), save, and check it shows the member count.

Calls are signed with HMAC-SHA256 over the timestamp, method, path and body, and refused after 5 minutes, so the secret is never sent.

### Tickets on HQ
Once the roster is linked, staff handle tickets on HQ (the roster site) instead of this dashboard:
- **Admin ▸ Tickets** on HQ: every ticket, analytics, and all the settings (ticket types, panels, saved replies, blacklist, general settings).
- **DMO and CPM offices** on HQ: a Tickets tab with the ticket types given to that office.
- On HQ staff can also reopen tickets, add or remove people, assign a ticket to someone on its team, send files with replies and tag tickets; admins keep the tag list and can download a backup.
- A ticket type is given to offices in its access settings (**Offices**), each from a lowest office rank (e.g. DMO from *Data Operator*). Its Discord roles, named people and roster rank limit still apply too.

HQ's server calls this dashboard's API for the person signed in there, signed with `ROSTER_SECRET` (with who they are included in the signature; see `src/hq.js`). Actions need their HQ account linked to their Discord account; without it they can read but not act. HQ learns this server's address from `BASE_URL`, which the bot sends with its ticket stats, so `BASE_URL` must be the public https address.

While **Handle tickets on HQ** is on (Settings → Roster), staff who sign in here, and the *Dashboard* links in Discord, go to HQ. Two groups keep this dashboard:
- **Discord admins** (Manage Server), as a fallback: if HQ is down or the link breaks, sign in here, handle tickets, and turn the switch off if needed.
- **Ticket openers**, to read their own tickets. The link in their closing DM comes here, because most openers can't use HQ.

Turn the switch off to send staff back to this dashboard.

## Check your server first
Run this on the server, in the project folder, after `npm ci`:
```bash
npm run check
```
It tests everything and tells you exactly how to fix anything that fails:
- **Server:** Node version, CPU type (x64 or Arm), RAM and swap, disk space
- **Speed:** writes 20,000 test messages and times how fast tickets load on *your* disk
- **.env:** missing or invalid values, weak session secret, port free
- **Discord:** bot token, Message Content intent, client secret, bot is in the server, saved head staff role, category and log channel still exist, ticket types set up, bot has the right permissions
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
- **systemd** (recommended on a VPS): copy `deploy/ticket-bot.service` to `/etc/systemd/system/`, check `User` and `WorkingDirectory`, then
  ```bash
  sudo systemctl daemon-reload && sudo systemctl enable --now ticket-bot
  ```
  Logs: `journalctl -u ticket-bot -f`. Update: `git pull && npm ci --omit=dev && sudo systemctl restart ticket-bot`.
- **Automatic updates** (optional): `deploy/ticket-bot-update.timer` checks GitHub every 5 minutes and, when `main` has moved, pulls, installs, restarts and checks `/healthz`; if the bot isn't healthy within two minutes it goes back to the version it was on (and skips that bad version until a newer one is pushed). It won't touch a server with local edits or commits. Install steps are at the top of the timer file; see what it did with `journalctl -u ticket-bot-update -n 30`.
- Docker: `docker build -t ticket-bot . && docker run -d --env-file .env -v $PWD/data:/app/data -p 3000:3000 ticket-bot` (runs as a non-root user, with a health check).
- Point an uptime monitor (e.g. UptimeRobot) at `BASE_URL/healthz`.

## Backups
- A consistent snapshot of the database is written once a day to `data/backups/` (`tickets-YYYY-MM-DD.db`). The newest `BACKUP_KEEP` (default 14) are kept; `BACKUP_KEEP=0` turns this off. Set `BACKUP_DIR` to put them on another disk.
- **Settings → System → Download a backup now** gives you a fresh copy at any time.
- To restore: stop the bot, replace `data/tickets.db` with a backup (and delete `tickets.db-wal` / `tickets.db-shm` if present), start the bot.
- Backups contain every transcript: keep them private.

## Development
```bash
npm run dev     # restart on file changes
npm run lint    # syntax-check every file
npm test        # the test suite (no Discord connection needed)
npm run check   # check your real server's setup (token, intents, roles, channels)
```

## Project layout
```
src/index.js   starts bot + web server
src/bot.js     discord.js bot: panel, modal, channels, commands, message logging
src/web.js     Express: Discord OAuth, JSON API, SSE live stream, static files
src/db.js      SQLite schema, migrations, prepared queries
src/settings.js  bot settings stored in the database (edited on the dashboard)
src/types.js   ticket type rules, used by the dashboard API
src/panels.js  panel rules (look, style, which types)
src/access.js  who can see/handle which ticket types
src/roster.js  DMO Roster link: directory sync, roster rules, stats sent back
src/audit.js   audit log of changes made in Settings
src/backup.js  daily database backups and on-demand snapshots
src/transcript.js  standalone HTML transcripts (log channel + download)
src/bus.js     in-process event bus (bot → browsers)
public/        dashboard (index.html, app.js, style.css, theme.js)
test/          npm test (node:test, no extra dependencies)
deploy/        systemd unit
public/assets/ fonts (Schola, Instrument Sans, Plex Mono — licences included) and the seal
```

## Notes
- Discord attachment links in old transcripts expire after a while (Discord signs CDN URLs). Text is kept forever.
- The bot is built for one server (`GUILD_ID`). Slash commands are registered to that server on start, so they show up instantly.
- Message edits and deletes are mirrored while the ticket is open. A deleted message stays in the transcript, struck through.
- To use your own logo, replace `public/assets/img/seal.png` (and `touch-icon.png`); set the brand name and embed colour in Settings → General.
- Health check: `GET /healthz` returns `{ ok, version, uptime, db, discord }` (status 503 if the database is unusable).
