# Backend (Google Apps Script)

The React app has no server of its own. A small Google Apps Script web app running under the
owner's Google account does two things:

1. **Invitation mail** — sends invite emails from Gmail.
2. **Shared space storage** — keeps each space's Tix list as a JSON file in the owner's Drive
   (folder "Tixup Data"), so everyone who opens an invite link sees the same Tix.
3. **Account profile** — keeps each account's list of spaces (and their boxes) as a JSON file keyed
   by e-mail, so the same account sees the same spaces in every browser and device.

Free, no domain needed.

## One-time setup

1. Open https://script.google.com → **New project**.
2. Replace the contents of `Code.gs` with [`Code.gs`](./Code.gs) in this folder. Save.
3. **Deploy → New deployment** → type **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Click Deploy, approve the Gmail **and Drive** permission prompts, copy the **Web app URL** (ends with `/exec`).
4. Paste the URL into `API_ENDPOINT` in `app/src/constants/index.js` (it is public in the
   bundle anyway, so a repo variable adds nothing). `VITE_API_ENDPOINT` in a `.env` file
   overrides it for local runs (`VITE_INVITE_MAIL_ENDPOINT` still works as a fallback name).
5. Push — the GitHub Pages workflow rebuilds with the endpoint baked in.
6. Open the app once as the space owner: the first visit publishes the existing local Tix list
   to the backend. From then on invitees see it.

## Deploying a change to `Code.gs`

Preferred: from a machine where the owner has run `npx @google/clasp login` once,

```
app/mail/deploy.sh            # push + new version of the existing deployment + ping check
```

`.clasp.json` (git-ignored) must contain the project's Script ID: `{ "scriptId": "<Apps Script → Project settings → Script ID>", "rootDir": "." }`.
`clasp deployments` lists the web-app deployment; `deploy.sh` picks the last one (override with `DEPLOYMENT_ID=...`).

By hand: paste `Code.gs` into the editor → **Deploy → Manage deployments → ✎ → Version: New version → Deploy**.
Never use **New deployment** for an update: that creates a second `/exec` URL and the app keeps talking to the old one.

Check what is live: `curl -sL '<endpoint>?action=ping'` → `{ ok, service, version }` must show `BACKEND_VERSION` from `Code.gs`.

## How it works

All calls are `POST <endpoint>` with a `text/plain` JSON body (no CORS preflight, which Apps Script requires).

| Body | What happens |
|---|---|
| `{ action: "ping" }` (or `GET ?action=ping`) | `{ ok, service, version }` — the deployed `BACKEND_VERSION`. |
| `{ to, space, inviter, link }` | Sends the invite email (fetches `public/email/invite.html`, fills placeholders, `MailApp.sendEmail`). |
| `{ action: "load", space: "<id>", member?: { email } }` | Returns `{ found, space, tasks, online, rev, updatedAt }`; records `member.email` on the space and as present (`online` = e-mails seen in the last 45 s, kept in CacheService). |
| `{ action: "save", space: { id, name, visibility }, tasks, by?: { name, email } }` | Replaces the task list, bumps `rev`, remembers the first saver as owner. Last write wins. |
| `{ action: "profile", user: { email } }` | Returns `{ found, spaces, boxes, rev, updatedAt }` for the account (file `user-<md5(email)>.json`). |
| `{ action: "saveProfile", user: { email, name }, spaces, boxes, active?, deleted?: { spaces, boxes } }` | Saves the account's space list and boxes (and the last active space), bumps `rev`. v5: a space / box the list leaves out is **kept** unless its id is in `deleted` (the app sends what the user deleted); `kept` in the reply counts what was kept back. |

### Backups (v5)

Before the first write of each day, every document (`space-*.json`, `user-*.json`) is copied to
**Tixup Data/backups** as `<id>@<yyyy-MM-dd>.json` (the state at the end of the previous day of use).
A space save that drops 10+ Tix (or 30 %), or drops a box, and a profile save with explicit
deletes, first write `<id>@<yyyy-MM-dd>T<HHmmss>-shrink.json` / `-delete.json`. Backups older than
30 days (`BACKUP_DAYS`) are trashed once a day.

Restore: in Drive open the backup → copy its text → open `<id>.json` in **Tixup Data** and replace
its content (or delete `<id>.json` and rename the backup to `<id>.json`). Open browsers pick it up on
their next pull; keep the space closed elsewhere while restoring so no tab saves over it.

Client side (`src/store/useTaskStore.js` + `src/store/remote.js`):
- localStorage stays the instant store; on mount, window focus, and every 15 s the app pulls the
  remote list and applies it when `rev` changed.
- Every local edit is pushed after a 700 ms debounce (and flushed on space switch / page hide).
- If the backend has no document for a space yet, the browser's local list is published (bootstrap).
- Invite links are short (`#join=<spaceId>`); the name and inviter are resolved with a `load` call.
- With an empty endpoint the app is local-only, links carry the full payload (`#invite=…`), and invitations fall back to `mailto:`.

Account profile (`src/store/useSpaces.js`, `useSpaceSync` mounted once in `App.jsx`):
- On login the app pulls the profile before rendering (a "Loading your spaces…" splash) and does
  not create a default "My Space" until it knows the account has none. Spaces this browser knows
  and the server does not are merged in on the first pull and the union is published — except
  empty ones (no Tix, no boxes), which are defaults an older build invented in this browser.
  A browser whose active space is not in the account list opens on the account's last active space.
- Creating / renaming / joining / deleting a space or box pushes the profile after a 700 ms
  debounce; focus and a 15 s poll pull it. localStorage (`tixup-spaces-<userId>`, `tixup-boxes-<spaceId>`) is a cache.
- If the profile call fails (offline, or the deployed script predates the `profile` action) the
  app falls back to the cached list and keeps working.

Guards: valid-email filter, max 10 recipients per request, 30 invite requests/hour per inviter,
link must start with `https://`, space ids `[A-Za-z0-9_-]{1,64}`, documents up to 4 MB.
Gmail's own daily quota applies (~100/day for personal accounts).

## Updating the script

Edit `Code.gs` here, paste into the Apps Script editor, then **Deploy → Manage deployments →
Edit → New version**. The URL stays the same. A new version that needs extra scopes (e.g. Drive)
asks for permission again on deploy.
