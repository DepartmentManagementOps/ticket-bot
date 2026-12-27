# Changelog

## 2.10.0

HQ reads `features` on `GET /api/me` and shows each of these once the bot has it. Nothing to configure; the new columns are added on start.

### Added
- **Whose turn it is** (src/turn.js): open tickets carry `turn` (`staff` or `member`) and `turn_at`. Every message hands it over; staff can set it by hand from HQ (`POST /api/tickets/:id/turn`) or with `/waiting`. Open tickets from before the update get theirs from their messages on start. `?status=staff` and `?status=member` list by turn.
- **Reply targets** (`reply_hours` on ticket types, src/targets.js): once per turn, a ticket past its type's target pings whoever claimed it, else the type's team. Types with a target skip the general unanswered reminder. `?sort=due`, `?status=overdue`, and the share of first replies within the target in analytics.
- **Known issue notices** (`POST /api/admin/panels/:id/notice`, src/notice.js): a short notice above a panel, taken down by hand or at a set time.
- **What went wrong after a low rating** (src/ratingcomment.js): a rating of 3 or less asks the opener, in their DM, what went wrong. Optional. Shown on HQ, in the transcript and in the CSV (last column).
- **Stages** (`stages` on ticket types, src/stages.js): received, under review, awaiting decision, decided, set from HQ (`POST /api/tickets/:id/stage`) or with `/stage`. The opener is told in the ticket; only Decided pings them. Whoever opened the ticket can't set its stage.

### Changed
- **Auto-close only closes tickets waiting on the opener.** A ticket staff haven't answered no longer closes itself, and the warning says "We’re waiting on your reply".
- **Moving a ticket needs a handover note** (src/handover.js): `/transfer` has a required `note`, and the Transfer menu opens a form for it. The note is saved as a staff note before the move.

### Fixed
- Two messages saved in the same millisecond could swap places in a ticket. They now keep the order they were written.

## 2.9.0

### Changed
- **Shorter channel names for long ticket types**: a type name over 20 characters keeps its last word and the first letter of the others (`Middle Management Report` → `mm-report-0025`) instead of being cut mid-word (`middle-management-re-0025`).
- **Ticket channels always land in a category**: with no category on the type and no default category (or both deleted), new, reopened and moved tickets go in the category of the channel holding the first ticket panel, instead of outside every category.
- **Moving a ticket warns staff** that they may lose access to it after the move (the Transfer prompt in Discord).
- **People pinged from HQ's desk are pinged** (`<@id>` in a website reply). Roles and @everyone still never are.

### Fixed
- **Nobody can claim a ticket they opened**: the Claim button, `/claim`, Take over and HQ's claim and assign all refuse it.
- **Reopen never answers "Server error"**: if Discord isn't connected or anything else goes wrong, HQ is told why.

## 2.8.0

### Added
- **Close requests** (`POST /api/tickets/:id/close-request`, src/closerequest.js): staff on HQ ask the opener if their ticket is sorted. The bot posts the question in the ticket as plain text, pinging the opener, with **Close ticket** and **Keep open** buttons. Only the opener can answer: Close ticket closes it ("The opener confirmed it’s sorted"), Keep open leaves it open and logs it. `{ cancel: true }` withdraws an unanswered question. Closing or reopening the ticket clears it. Tickets carry `close_requested_at` and `close_requested_by`, so HQ shows that the ticket is waiting on the opener (HQ shows the button only once the bot sends these).

## 2.7.1

### Added
- **Automatic updates** (optional, `deploy/ticket-bot-update.timer` and `deploy/auto-update.sh`): every 5 minutes, updates to the newest `main`, restarts and checks `/healthz`, going back to the previous version if the bot doesn't come up healthy.

### Fixed
- **Reopening a ticket after a restart** failed with "Server error": channel permissions were given by ID alone, which discord.js only accepts for people it has seen since starting. Permissions now say whether each is a member or a role (new tickets, reopened tickets and type moves). The same could stop new tickets for types with people added.
- When Discord won't make a ticket channel, the opener and HQ are told why (missing permissions, a full or deleted category, a role or person no longer in the server) instead of a bare error.

## 2.7.0

### Changed
- **No separate Subject box** on the ticket form: it asks only the questions (the type's own, else the default question). The ticket's subject is taken from the answers (the first line of the first long answer, else the first answer, up to 80 characters; the type's name if nothing was written), and staff can still rename it. The answer isn't repeated as a title in the opening message. Forms opened before the update still use their Subject box.

## 2.6.0

### Added
- **Opening message per ticket type** (`intro_title`, `intro_message` on ticket types; set from HQ ▸ Ticket settings ▸ Ticket types): a heading and what the bot says first in a new ticket, the way Ticket Tool does it. The first message becomes `# heading`, then the opener `|` the staff pinged, then the message in a box, then the form. `{user}`, `{staff}`, `{subject}`, `{number}` and `{type}` are filled in. Up to 100 and 2000 characters. Types without one open as before. When a type has a message, it replaces the welcome line in the form's footer.

## 2.5.0

### Changed
- **Replies from the website read like a person's**: posted as plain text, with a small line under them (`-# name · staff, replying from HQ`) instead of a coloured card. Replies are up to 1900 characters, to leave room for that line.
- **Saved replies are never posted by the bot**: `/snippet` and the saved reply picker show the filled-in text only to the staff member, to copy, adjust and send as their own message. The **Saved reply** button is gone from the ticket's buttons (older tickets' buttons still work the same way).

## 2.4.0

### Added
- **Reopen** a closed ticket (`POST /api/tickets/:id/reopen`): the same channel if the close delay hasn't run out, else a new one with the opener and the team; the opener is pinged. The close details and rating are cleared.
- **People on a ticket** from HQ: list the people added by hand (`GET /api/tickets/:id/people`), add or remove one (`POST …/people`), and a staff member search (`GET /api/members`).
- **Assign** a ticket to someone on its type's team (`GET /api/tickets/:id/handlers`, `POST …/assign`); they're pinged in the channel.
- **Files with replies** from HQ: up to 4 files, 8 MB together, base64 in `files` on `POST /api/tickets/:id/messages` (that route alone takes bodies up to 12 MB).
- **Tags**: an admin-kept list (`GET /api/tags`, `PUT /api/admin/tags`, renames and removals carry to tickets), up to 5 per ticket (`POST /api/tickets/:id/tags`), a `tag` filter on the ticket list, analytics (`byTag`) and the CSV export, and a Tags column in the CSV.
- `unanswered` in `/api/stats` (HQ's count on the Tickets tabs).
- `GET /api/admin/backup?as=json`: the backup as base64 JSON for HQ (up to 20 MB).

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
