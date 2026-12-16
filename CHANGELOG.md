# Changelog

## 2.3.0

### Added
- **Tickets on HQ**: staff handle tickets on the DMO Roster site (Admin ▸ Tickets, and a Tickets tab in the DMO and CPM offices), through signed calls to this dashboard's API. Ticket types can be given to offices from a lowest office rank.
- **Handle tickets on HQ** switch (Settings → Roster).

### Changed
- While HQ is the desk, Discord admins can still sign in to this dashboard, so tickets and the switch stay reachable if HQ is down.
- Ticket openers can still sign in to read their own tickets, and the link in their closing DM opens this dashboard instead of HQ.

## 2.2.0

### Added
- **DMO Roster link** (Settings → Roster): the bot copies the roster's linked members every 5 minutes, over signed requests (`ROSTER_SECRET`).
- **Roster card** on every ticket for staff (rank, roster, departments, LOA, strikes, quota, profile link), and a short card in new ticket channels.
- **Roster access** on ticket types: let members in by lowest rank, roster and/or department, optionally pinging them.
- **Ticket stats on the roster**: claimed, closed, replies, open, median first response and rating per staff member, shown on their roster page.
- Roster status on Settings → System, and roster syncs in the audit log.

## 2.1.0

### Added
- **Overview** home page for staff: today's figures, a "needs attention" list, your queue, team workload, a 14-day trend and recent activity, updated live.
- **Command palette** (`Ctrl K` / `⌘ K`) to jump to tickets, pages, settings tabs and filters, or change the theme.
- **Wait badges** on tickets with no staff reply yet, in the list, the ticket header and the overview.
- **CSV export** of tickets from Analytics (spreadsheet formulas in user text are neutralised).
- Account menu (theme, keyboard shortcuts, sign out) and a keyboard shortcuts dialog (`?`, `G H`, `G A`, `G S`).

### Changed
- Redesigned sign-in page with a brand panel and a Discord sign-in button.
- Avatars fall back to coloured initials when a picture is missing or fails to load.
- Ticket list rows no longer wrap the message count.

## 2.0.0

Everything is set up on the web dashboard now, and the bot is built to run unattended.

### Added
- **Dashboard-only setup**: roles, channels, categories, transcript channels, limits, branding and messages in Settings → General; no `.env` edits needed after the first start. Role, channel and category fields take a pick from the list or a pasted ID.
- **Panels**: as many as you like, each with its own channel, text, colour, footer, dropdown or buttons, and set of ticket types. Edits update the posted message in place.
- **Ticket types**: roles, specific **people** (by user ID), category, **transcript channel**, button colour and up to 4 form questions each.
- **Ticket buttons** (claim, close, saved reply, priority, rename, transfer, people, note) and the slash commands `/add`, `/remove`, `/claim`, `/unclaim`, `/close`, `/rename`, `/priority`, `/transfer`, `/note`, `/snippet`.
- **Reminders** for tickets left unclaimed and unanswered.
- **Channel name template** (`{type}`, `{number}`, `{user}`).
- Optional **transcript in the opener's DM** (internal notes never included).
- **Daily database backups** with rotation, and a backup download on the dashboard.
- **Audit log** of every change in Settings, with old → new values.
- **System tab**: Discord status and latency, ticket counts, database size, uptime, version, backups.
- `/healthz` reports version, uptime and database health (503 when unhealthy).
- Test suite (`npm test`), syntax check (`npm run lint`), GitHub Actions CI and Dependabot.
- systemd unit in `deploy/`; the Docker image runs as a non-root user with a health check.

### Changed
- Settings live in the database. Values older versions read from `.env` are imported once on first start.
- If Discord login fails, the dashboard stays up, shows the reason and retries every minute.
- HSTS is sent when the dashboard is served over HTTPS; a weak `SESSION_SECRET` is warned about at startup.
- Node.js 20 or newer is required.

### Removed
- The `/setup` command (setup is on the dashboard).
- The built-in "General Support" type for new installs (existing ones are kept).
