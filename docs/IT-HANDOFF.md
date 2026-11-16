# CueNote — IT handoff

CueNote is a Chrome extension that writes study notes beside a YouTube training video while an employee
watches. It also lets employees write their own notes, and the video pauses while they type. It has two parts:

| Part | What it does | Who runs it |
| --- | --- | --- |
| **Extension** (Chrome, Manifest V3) | Side panel, playback controls, own notes (stored in the browser), Markdown export, sends audio and frames of the current video for AI notes | Installed on employees' Chrome |
| **Backend** (`server.mjs`, Node 22+) | Employee sign-in, AI notes (holds the AI key), Word/PDF export, per-employee usage limits | **IT hosts it** at one HTTPS address |

The extension is built for one backend address. Employees never enter a URL or a key.

## 1. Host the backend

Requirements:
- Node.js 22 or later.
- Chromium or Google Chrome on the host, used to render Word/PDF exports and diagrams. Set `CHROME_PATH` if it is not in a standard location.
- The Mermaid 11.12.0 library (MIT). Run `npm install mermaid@11.12.0`, then `npm run vendor`. This is a download, so do it on IT's build host.
- Outbound HTTPS to the identity provider and to the AI provider.

Run it behind HTTPS: either terminate TLS at your reverse proxy or load balancer, or set `TLS_CERT_FILE` and `TLS_KEY_FILE`.

Environment (keep secrets in your secret store, never in the extension or Git):

```
CUENOTE_MODE=hosted                 # API only; refuses to start without sign-in configured
PORT=4173  HOST=0.0.0.0
PUBLIC_URL=https://cuenote.example.com/

# Employee sign-in (OpenID Connect) — see section 2
AUTH_MODE=oidc
AUTH_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0
AUTH_CLIENT_ID=<application (client) id>
AUTH_CLIENT_SECRET=<only if the app registration is confidential>
AUTH_ALLOWED_DOMAINS=your-company.com # comma-separated email domains allowed to use CueNote
AUTH_EXTENSION_IDS=<extension id>      # from dist/packages/package-info.json; comma-separated
SESSION_SECRET=<32+ random characters> # signs CueNote session tokens (8 h by default, SESSION_HOURS)

# AI provider (key stays on the server)
GEMINI_API_KEY=<key>
GEMINI_MODEL=gemini-3.5-flash-lite
ALLOWED_SITES=youtube.com              # sites whose video may be sent for AI notes

# Usage limits per employee (defaults shown)
LIMIT_AI_PER_MINUTE=6   LIMIT_AI_PER_DAY=400
LIMIT_EXPORTS_PER_MINUTE=5   LIMIT_EXPORTS_PER_DAY=100
```

Endpoints:
- `/api/health` is public (for monitoring).
- AI notes (`/api/ai/*`) and Word/PDF (`/api/export/*`) need a signed-in employee.
- Requests from any origin other than the approved extension IDs are refused.

Word/PDF exports upload the employee's notes with their screenshots at full resolution, so an export request can be up to 64 MB. Allow that body size at your reverse proxy (for example nginx `client_max_body_size 64m;`). AI requests stay under 16 MB.

Usage limits are kept in memory, so run **one instance**, or put a shared limiter (for example Redis) in front before scaling out. The logs record sign-ins and AI batches by employee email. They never record tokens or note content.

## 2. Employee sign-in

Register one app with your identity provider (Microsoft Entra ID shown; Okta and Google Workspace work the same way):

- Platform: **Single-page application** / public client with **PKCE**. You can use a confidential client instead; then set `AUTH_CLIENT_SECRET`, which stays on the server.
- Redirect URI: `https://<extension-id>.chromiumapp.org/cuenote`. The exact value is `signInRedirectUri` in `package-info.json`.
- Scopes: `openid email profile`. The ID token must carry `email` (or `preferred_username`/`upn`).

How it works: the employee clicks **Start AI notes** (or **Sign in** in Settings), and Chrome opens the company sign-in page. The backend exchanges the one-time code, verifies the ID token (signature, issuer, audience, expiry, nonce) and checks the email domain. It then returns a session token that lasts 8 hours. The extension keeps that token in memory only (`chrome.storage.session`).

## 3. Build the employee package

```
npm run vendor
node scripts/package-extension.mjs --backend https://cuenote.example.com
```

The outputs go to `dist/packages/`:
- `…-employee-<host>.crx`: signed with `secrets/cuenote-extension.pem`. **Keep this key private and backed up**, because it fixes the extension ID. A new key means a new ID, so the redirect URI and `AUTH_EXTENSION_IDS` must be updated.
- `…-employee-<host>.zip`: for the Chrome Web Store (without the key; the store assigns its own ID).
- `updates.xml`: for self-hosting; replace `CODEBASE_URL`.
- `package-info.json`: extension ID, redirect URI, checksums.

## 4. Distribute privately in Chrome

Pick one:

- **Private Chrome Web Store listing** (Google Workspace / Chrome Enterprise): upload the `.zip` as a private item for your domain, or as unlisted. The store's item ID becomes the extension ID, so use that ID for the redirect URI and `AUTH_EXTENSION_IDS`, then rebuild and upload again.
- **Self-hosted**: put the `.crx` and `updates.xml` on an internal HTTPS server. Then force-install through policy (Group Policy or Intune, `ExtensionInstallForcelist`) with the value `<extension-id>;https://<host>/updates.xml`.

  Chrome on Windows will not install a `.crx` from outside the Web Store unless policy allows it.

For the pilot group, you can also add the extension ID to `ExtensionInstallAllowlist` and use `ExtensionSettings` to limit it to that group.

## 5. What works without the backend

| Feature | Needs the backend? |
| --- | --- |
| Side panel, playback controls, writing own notes (video pauses), saving them | No. They are stored in the browser. |
| Markdown export | No. It is built inside the extension. |
| AI notes | Yes, and a signed-in employee |
| Word and PDF export | Yes, and a signed-in employee |

The employee build contains no `localhost` addresses. The local developer build and the web demo player do use `http://127.0.0.1:4173`, and they are not shipped to employees.

## 5a. Demo Moodle pilot

The extension also works in H5P activities on `https://lms.example.test/moodle/*` that embed a YouTube player. Its permissions name exactly that LMS path and YouTube's embed players (`www.youtube.com/embed`, `www.youtube-nocookie.com/embed`); in a player embedded on any other site it does nothing. Own notes and screenshots work there. **AI notes stay off in the LMS** until `lms.example.test` is added to `ALLOWED_SITES` on the backend — add it only once sending course videos to the AI provider is approved.

## 6. Before rollout (decisions for IT / data protection)

- **AI provider terms.** The current key uses Gemini's *free tier*, and Google may use free-tier inputs to improve its products. Before employees use it on company training, move to a paid tier or a company-approved provider and confirm the data-processing terms. Each employee sees a plain-language prompt before a video is first shared.
- **Allowed sites.** `ALLOWED_SITES` and the extension's site permissions (YouTube only) limit what can be sent.
- **Limits.** Set them to fit your AI budget and quota.
- **Monitoring.** Watch `/api/health` and alert on 5xx responses or AI quota errors.
