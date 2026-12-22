# Internal upload API

The Ban-proof backend can send one authenticated multipart request for an entire report. Free CDN validates and stores the original bytes on its existing filesystem and records ownership in MySQL. All internal uploads and service albums are private.

## Deployment and credentials

Use `https://<private-freecdn-host>/api/internal/v1` through the private reverse proxy described in [Deployment](deployment.md). The public listener has no internal API. The private listener is disabled until an operator sets `FREECDN_INTERNAL_PORT`.

With the migrated database credentials in the process environment, provision a service from an operator terminal. This example grants 2 GiB of storage, 60 total API requests per minute and a credential valid for 90 days.

```sh
npm run service -- provision ban-proof upload,read,album 2048 60 90
```

The command prints a JSON object with `serviceId`, `credentialId`, `bearerToken` and `expiresInDays`. Capture the bearer token into the consumer's backend secret store. Its format is `<credential-id>.<secret>`. Only its digest is stored in the database. Each call must send `Authorization: Bearer <bearerToken>`. The service name, ownership and scopes survive credential rotation.

| Scope | Allows |
| --- | --- |
| `upload` | Create single and batch uploads |
| `read` | Read own image metadata, content and album metadata |
| `delete` | Delete own images |
| `album` | Optionally create a private album in a batch when combined with `upload` |

To rotate, run `npm run service -- rotate <service-id> 90`, update the consumer's secret, verify a read, then run `npm run service -- revoke-key <old-credential-id>`. Both keys work during overlap. `npm run service -- revoke-service <service-id>` disables all credentials for that identity while retaining its media and batch history. An operator can adjust `services.scopes`, `quota_bytes` and `requests_per_minute` in the database. Scope and service changes apply on subsequent requests.

## Endpoints

All paths below are relative to `/api/internal/v1`.

| Method and path | Scope | Response |
| --- | --- | --- |
| `POST /uploads` | `upload` | Upload a single part named `file` |
| `POST /uploads/batch` | `upload`, also `album` when requested | Upload repeated parts named `files` |
| `GET /uploads/:id` | `read` | Return image metadata |
| `GET /uploads/:id/content` | `read` | Stream original bytes with the validated content type |
| `DELETE /uploads/:id` | `delete` | Return 204 and queue file removal. Album memberships are removed and any selected cover falls back to the first remaining image |
| `GET /albums/:id` | `read` | Return an owned album and its ordered image metadata |

Use `multipart/form-data` for both uploads. The client library should supply the multipart boundary. Both endpoints accept the optional text field `reference` of up to 128 characters. It is returned to the caller and has no authorization meaning. For a batch album, send `albumTitle` (1–120 characters) and optionally `albumDescription` (up to 1,000 characters). Fields must appear at most once each, except the repeated `files` parts. Files are mapped to results in multipart arrival order.

Every upload requires `Idempotency-Key`. Use 1–128 characters from letters, digits, `.`, `_`, `:` and `-`. Generate a key for each logical upload and keep it with the report before the first call. Repeat the same endpoint, ordered file bytes and filenames, and normalized fields for retry. Boundary and caller-supplied MIME differences do not affect identity. The key belongs to the service and survives credential rotation. A new upload returns 201, an identical committed retry returns 200 with the original IDs, different input on the same committed key returns 409, and an identical replay after an image was deleted returns 410. Rejected uploads do not consume a key. Keep failed batches on the same key when retrying transient failures. Allocate a new key for a new upload after deletion.

Defaults are 12 files per batch, 10 MiB per file, 32 MiB per request including multipart overhead, an 8,192-pixel side and 16 million decoded pixels per image including animation frames. Accepted formats are JPEG, PNG, GIF and WebP. Animated PNG is unsupported. Inspect [Deployment](deployment.md) for the limit settings. A service also has its own rate and storage quota. The server accepts one or several files with the batch route. Clients should use an HTTP deadline longer than the configured proxy deadline so they can receive its errors.

```sh
# FREECDN_INTERNAL_ORIGIN and FREECDN_BEARER are backend environment variables.
curl --fail-with-body "$FREECDN_INTERNAL_ORIGIN/api/internal/v1/uploads/batch" \
  -H "Authorization: Bearer $FREECDN_BEARER" \
  -H 'Idempotency-Key: report-123-proof-v1' \
  -F 'files=@./screenshot-1.png' -F 'files=@./screenshot-2.png' \
  -F 'reference=report-123'

curl --fail-with-body "$FREECDN_INTERNAL_ORIGIN/api/internal/v1/uploads/batch" \
  -H "Authorization: Bearer $FREECDN_BEARER" \
  -H 'Idempotency-Key: report-456-proof-v1' \
  -F 'files=@./screenshot-1.png' -F 'files=@./screenshot-2.png' \
  -F 'reference=report-456' -F 'albumTitle=Report 456' \
  -F 'albumDescription=Original evidence for review'
```

## Response and delivery

A successful upload has this shape. `reference` and `album` are null when omitted. `id` values are opaque strings, `index` is zero-based, and sizes and dimensions are numbers.

```json
{
  "batchId": "7d63cc694ebf4bd3acfa0e59242878a2",
  "status": "complete",
  "reference": "report-123",
  "album": null,
  "images": [
    {
      "id": "fd61e063b0d84c689cc0c10e1a29d82f",
      "index": 0,
      "originalFilename": "screenshot-1.png",
      "contentType": "image/png",
      "width": 1920,
      "height": 1080,
      "sizeBytes": 245000,
      "visibility": "private",
      "contentPath": "/api/internal/v1/uploads/fd61e063b0d84c689cc0c10e1a29d82f/content"
    }
  ]
}
```

A created `album` object has `id`, `title`, `description`, `visibility` and `path` (an origin-relative path to its metadata). The album GET returns these fields plus an ordered `images` array in the same shape as upload results. The upload metadata GET returns a single image object without `index`. DELETE has an empty body. On a successful DELETE, metadata and access are removed immediately. Durable cleanup removes the underlying file asynchronously.

The ID and `contentPath` are stable for the lifetime of the image. They require a valid service credential with `read` on every call and carry no independent access lifetime. The content response is `private, no-store` and contains the exact accepted bytes. Fetch it with the bearer token from the same private origin, for example:

```sh
curl --fail-with-body "$FREECDN_INTERNAL_ORIGIN$CONTENT_PATH" \
  -H "Authorization: Bearer $FREECDN_BEARER" --output proof.png
```

Free CDN supplies no browser-facing proof link or signed URL. The report application should authorize a staff member in its own backend, fetch the corresponding image using its stored service credential, and stream the bytes to its browser on an authenticated route. Forward the validated content type, set `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`, and exclude these responses from any shared CDN cache.

An API error has a single `error` object with `code` and `message`. File-specific errors include `details.index`. An ingress-generated error may use its own response format.

```json
{"error":{"code":"invalid_image","message":"The image could not be fully decoded.","details":{"index":1}}}
```

| HTTP | Possible codes |
| --- | --- |
| 400 | `invalid_idempotency_key`, `invalid_multipart`, `missing_files`, `invalid_album`, `invalid_field` |
| 401 | `unauthorized` |
| 403 | `insufficient_scope` |
| 404 | `not_found` for unknown, deleted or other-service resources |
| 409 | `idempotency_conflict`, `album_limit`, `album_full` |
| 410 | `batch_media_deleted` |
| 413 | `request_too_large`, `file_too_large`, `too_many_files`, `quota_exceeded` |
| 415 | `unsupported_image` |
| 422 | `invalid_image`, `image_dimensions` |
| 429 | `rate_limited` |
| 500 / 503 | `server_error`, `upload_busy`, `media_unavailable` |

Retry a network failure, 429 or transient 5xx with backoff and the same key. Respect `Retry-After` when present. A 409 key conflict indicates different input for an already accepted operation. Malformed, over-limit or unauthorized requests need correction. A batch is published only after all its bytes have been written and its database transaction commits. Files from a failed or interrupted transaction remain inaccessible and are tracked for asynchronous cleanup.

## Ban-proof adapter handoff

1. Keep the report resource's screenshot-specific rules in its backend. Persist a stable key such as `report-<id>-proof-v1` with the report.
2. Send one `POST /api/internal/v1/uploads/batch` on the private origin. Pass the backend bearer secret and `Idempotency-Key`. Append each original screenshot as a `files` part in report order. Optionally send `reference` and `albumTitle`.
3. Accept 201 or 200 when the JSON `status` is `complete` and the returned array matches the expected count and indices. Save `batchId`, each `images[index].id` and optional `album.id` against the report.
4. To show proof, authorize staff in the report backend, then fetch `GET /api/internal/v1/uploads/<id>/content` with the same service credential. Store IDs as references. Keep bearer headers and private origin details in backend configuration.
