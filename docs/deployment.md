# Deployment

Free CDN uses Node.js 22 or newer, MySQL (8.0.16+ with InnoDB) or MariaDB (11.4 verified), and the local filesystem. The app accepts the existing ignored `config.js`. Environment variables take precedence for the values listed below. Set environment variables in the process supervisor or use Node's `--env-file` flag when starting the corresponding scripts. Keep local configuration and environment files outside the web root and out of version control.

## Runtime settings

| Setting | Default and purpose |
| --- | --- |
| `FREECDN_DOMAIN` | `http://127.0.0.1:<port>` locally. Set the canonical HTTPS origin in production, with no path |
| `PORT`, `FREECDN_HOST` | Public listener on `127.0.0.1:3000` by default |
| `FREECDN_INTERNAL_PORT`, `FREECDN_INTERNAL_HOST` | Disabled by default. When a port is set, defaults to loopback and must use a distinct port |
| `FREECDN_TRUST_PROXY` | Comma-separated addresses or CIDRs for the public HTTP proxy. Defaults to no trusted proxy |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | MySQL connection settings. Give the runtime role only the database privileges needed for its reads and writes |
| `DB_CA_FILE` | PEM CA file for certificate and hostname verification with remote MySQL |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Existing Discord OAuth application. Set the callback to `<public-origin>/auth/discord/callback` |
| `FREECDN_MEDIA_DIR` | `.freecdn-media` under the application root by default. Set an absolute, persistent, private directory for new objects and grant the application exclusive write access |
| `FREECDN_LEGACY_DOWNLOAD_DIR` | Existing `downloads` directory by default |
| `FREECDN_ACCOUNT_MIB` | 512 MiB per human account absent `config.maxFolderSize`. The limit includes old images and downloads plus newly managed objects |
| `FREECDN_FILE_BYTES` | 10 MiB per file, valid from 1 KiB to 32 MiB |
| `FREECDN_BODY_BYTES` | 32 MiB per multipart body by default, including overhead. Must exceed file limit by at least 4 KiB and may be at most 64 MiB |
| `FREECDN_BATCH_FILES` | 12 files, valid from 1 to 24 |
| `FREECDN_IMAGE_SIDE`, `FREECDN_IMAGE_PIXELS` | 8,192 pixels per side and 16,000,000 total decoded pixels per image, including GIF/WebP frames |

The four concurrent multipart slots, IP rate limits and scoped service rate limits are per app process. Use one Free CDN process on a persistent storage volume and enforce ingress rate limits if the deployment has multiple proxies. Configure an adequate disk-volume cap and disk-space alerting. Per-owner storage limits use database locks so simultaneous uploads against the same account or service cannot both consume the same remaining quota. The janitor runs on startup and once per minute. Alert on repeated storage cleanup errors and investigate eligible `file_cleanup` rows that remain indefinitely. Keep it running while deletion work is pending.

## Proxy and storage boundary

- Bind the public listener behind the public TLS proxy. Accept requests only from the intended proxy. The proxy should set trusted forwarding headers itself and forward requests to Node.
- Keep the internal listener on loopback behind a separate, TLS-enabled private virtual host, or bind to a private interface reachable only by the authorized internal gateway and service callers. Restrict the private origin with the service network/firewall. Leave the internal port disabled until those restrictions are in place. Do not publish the internal port or proxy `/api/internal/` from the public virtual host. Bearer authentication is enforced even within the private network.
- Set proxy body limits at or just above the application's configured multipart body cap. Configure bounded request and upstream timeouts. The Node listeners use 10-second header and 45-second request/socket timeouts. Allow time for image validation and DB writes within your gateway's upload policy.
- Proxy `/u/`, legacy `/<folder>/<filename>`, `/embed/`, `/media/`, `/download/` and `/albums/` to the application. Remove any static alias, CDN filesystem origin, object mirror or directory listing for `public/u`, the legacy downloads directory or the managed media directory. Serve only the public CSS, JS and assets directly if desired.
- Permit shared caching only for explicit public media responses and static assets. Respect `private, no-store` for credentials, private originals, password downloads and albums. Never cache responses from the internal listener. Purge stale entries for legacy media aliases and credential-bearing config routes as part of the cutover. Application-level access control cannot recall files already downloaded by a third party.
- Redact cookies and authorization headers in gateway logs. Omit OAuth callback query strings and the old ShareX export paths from request logging. Protect database and media backups with the same access policy as the originals.

## Migration and rollout

1. Take a database and storage backup and stop old application writers. Keep the existing `public/u` and `downloads` contents in place with restricted origin access. Check for orphan files, symlinks and suspicious legacy content. Fix duplicate or empty account IDs and folder aliases before migrating. Compare the deployed schema and collations with `install.sql`; the migration accounts for optional legacy embed columns present in some installations.
2. In a fresh database only, import `install.sql`. Run `npm ci` and `npm run migrate` with the migration DB role and configuration. The additive migration creates opaque album/image IDs, folder aliases, sessions, service credentials, batch history and the file cleanup journal. Existing `fileid`, filename and current folder values stay the same. Legacy images retain public visibility. The migration backfills IDs and aliases in place and records its version. Plan a maintenance window for large image tables because backfill and index creation can take time.
3. Set the runtime DB credentials and media directory. Start with `npm start`. Existing `connect` cookies are retired and users sign in again through Discord. Existing ShareX credentials and uploaded direct links continue to work. ShareX exports are now session-authenticated at `/backend/config/download`. If rotating a ShareX secret, download an updated config. Existing direct links remain valid across folder renames made by the new app. Historical renames that already discarded an alias cannot be inferred.
4. Verify a public upload, a legacy image URL, password-protected download, Discord sign-in, and private album access behind the actual public proxy. Enable the private listener when the private boundary is in place. Provision a service and verify private batch upload and retrieval before switching the report resource.
5. To roll back, stop admission and pause writes. Keep the new database tables and the managed volume together. The legacy binary cannot serve managed objects and would restore vulnerable routes. If restoring a pre-migration snapshot, reconcile new uploads and post-cutover writes from the retained database and storage backup before reopening. A forward fix or maintenance mode preserves access control during recovery.

The old generic file uploader remains separate from the image uploader. Generic files are attachment-only, including previously stored ones. Legacy image URLs are authorized from their image records. Recognized raster files can render inline, and other legacy content is delivered as an octet-stream attachment at the same URL. New images uploaded directly into private albums are private. A private album can also organize already public images, whose existing direct links retain their public visibility.
