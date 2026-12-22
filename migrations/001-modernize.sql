CREATE TABLE IF NOT EXISTS freecdn_schema (
    version INT PRIMARY KEY
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS folder_aliases (
    folder VARCHAR(255) PRIMARY KEY,
    userid VARCHAR(255) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash BINARY(32) PRIMARY KEY,
    userid VARCHAR(255) NOT NULL,
    expires_at DATETIME NOT NULL,
    INDEX session_expiry (expires_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS services (
    id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    name VARCHAR(80) NOT NULL UNIQUE,
    scopes VARCHAR(100) NOT NULL,
    quota_bytes BIGINT UNSIGNED NOT NULL,
    requests_per_minute INT UNSIGNED NOT NULL,
    revoked_at DATETIME DEFAULT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS service_credentials (
    id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    service_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    token_hash BINARY(32) NOT NULL,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME DEFAULT NULL,
    CONSTRAINT credential_service FOREIGN KEY (service_id) REFERENCES services(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS albums (
    id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    userid VARCHAR(255) DEFAULT NULL,
    service_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    title VARCHAR(120) NOT NULL,
    description VARCHAR(1000) NOT NULL,
    visibility ENUM('public', 'unlisted', 'private') NOT NULL,
    cover_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX album_user (userid, created_at),
    CONSTRAINT album_owner CHECK ((userid IS NULL) <> (service_id IS NULL)),
    CONSTRAINT album_service FOREIGN KEY (service_id) REFERENCES services(id),
    CONSTRAINT album_cover FOREIGN KEY (cover_id) REFERENCES images(media_id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS album_images (
    album_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    image_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    position INT UNSIGNED NOT NULL,
    PRIMARY KEY (album_id, image_id),
    INDEX album_position (album_id, position),
    CONSTRAINT association_album FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE,
    CONSTRAINT association_media FOREIGN KEY (image_id) REFERENCES images(media_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS upload_batches (
    id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    service_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_hash BINARY(32) NOT NULL,
    result JSON NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY caller_request (service_id, request_key),
    CONSTRAINT batch_service FOREIGN KEY (service_id) REFERENCES services(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS file_cleanup (
    id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    kind ENUM('managed', 'legacy-image') NOT NULL,
    folder VARCHAR(255) DEFAULT NULL,
    filename VARCHAR(255) NOT NULL,
    eligible_at DATETIME NOT NULL,
    INDEX cleanup_due (eligible_at)
) ENGINE=InnoDB;
