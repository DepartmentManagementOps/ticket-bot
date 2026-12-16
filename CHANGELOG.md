# Changelog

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
