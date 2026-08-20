# FOCODE backend repair bundle

This bundle contains replacement/new files for the `7go7/focode` repository.

## Repaired

- Removed hardcoded database/session/admin credentials from application and seed configuration.
- Added environment validation and refusal to run in production with the known compromised historical DB/session secrets.
- Added a dedicated `npm run admin:rotate` command and prevented reuse of the historical default admin password.
- Regenerates the session after successful login; session stores only the user ID.
- Reads the current user/role from PostgreSQL on authenticated requests, so demotions/deletions take effect immediately.
- Added `httpOnly`, `secure` in production, `sameSite=lax`, rolling expiration, custom cookie name, and security headers.
- Added CSRF protection to all authenticated state-changing forms, including multipart article forms.
- Changed logout from GET to POST.
- Added login/contact request throttling.
- Enforced editor ownership: editors can update only their own articles; admins can manage all articles.
- Draft articles are visible only to admins or their author.
- Added validation for article fields, user creation, IDs, roles, categories, email addresses and passwords.
- Sanitizes article HTML both when storing and when rendering existing database content.
- Fixed slug normalization/collisions and invalid pagination edge cases.
- Uploads now use random filenames, a 5 MB limit, MIME allow-list, file-signature checks, and no SVG/HTML uploads.
- Added persistent Docker volume for `/app/public/uploads` and automatic directory creation.
- Removes replaced/deleted local cover images where possible.
- Fixed duplicate article editor fields and duplicate dashboard action columns.
- Dashboard now actually includes the `editor` Prisma relation it renders.
- Added `/donate` and `/impact` routes.
- Replaced the nonfunctional/fake donation UI with a safe configurable external payment URL (`DONATION_URL`).
- Added an optional secure-submission redirect (`SECURE_SUBMISSION_URL`); without one, the server explicitly refuses sensitive submissions rather than pretending a portal exists.
- Added a working contact POST path backed by a `ContactMessage` table plus an admin message inbox.
- Fixed corrupted CSS in `views/partials/header.ejs` and its broken donation links.
- Changed Docker startup from `prisma db push` to versioned `prisma migrate deploy` with an idempotent baseline migration compatible with the existing db-push layout.
- Docker runs the app as the unprivileged `node` user and waits for PostgreSQL health.
- Added container/app health checks and `/healthz`.
- Fixed `package.json` entry point and nonfunctional test command.
- CI now validates Prisma, applies migrations against PostgreSQL, runs syntax checks, and smoke-tests `/healthz` on Node 20 and 22.

## Runtime actions required when deploying over the existing installation

The historical secrets were committed publicly, so changing source files does not rotate an already-running database/account.

1. **Database password:** change the PostgreSQL role password in the existing database, then set the matching new `POSTGRES_PASSWORD` in `.env`. `POSTGRES_PASSWORD` only initializes a fresh PostgreSQL volume; changing it in Compose alone does not change an existing DB user's password.
2. **Admin password:** after the repaired image/schema is available, run the dedicated rotation command with a new password of at least 16 characters, for example by passing `ADMIN_PASSWORD` only to that one-off command. Do not keep the admin password permanently in the app environment.
3. Generate a new `SESSION_SECRET` (at least 32 random characters) and store it only in deployment secrets / `.env`.
4. Configure `DONATION_URL` and `SECURE_SUBMISSION_URL` only with the organization's official endpoints. Leaving them empty is safe.
5. If a trusted reverse proxy terminates HTTPS, set `TRUST_PROXY=1`; otherwise leave it `0`.

## Validation performed here

- `node --check server.js`
- `node --check seed.js`
- `node --check scripts/rotate-admin.js`
- `package.json` JSON parse
- Docker Compose YAML parse
- GitHub Actions YAML parse
- plaintext scan for the three leaked historical credentials
- duplicate `id="editor"` check
- unsafe GET logout route check

A full dependency/database integration run cannot be executed in this environment because outbound package/network access is unavailable. The included GitHub Actions workflow performs the PostgreSQL migration/startup smoke test once published.
