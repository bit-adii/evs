CREATE TABLE IF NOT EXISTS locality (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    lat DOUBLE PRECISION NOT NULL,
    lon DOUBLE PRECISION NOT NULL
);
CREATE TABLE IF NOT EXISTS station (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    lat DOUBLE PRECISION NOT NULL,
    lon DOUBLE PRECISION NOT NULL
);
CREATE TABLE IF NOT EXISTS environmental_record (
    kind TEXT NOT NULL,
    entity TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    source TEXT NOT NULL,
    revision TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    payload TEXT NOT NULL,
    PRIMARY KEY (kind, entity, observed_at, source, revision)
);
CREATE INDEX IF NOT EXISTS record_latest ON environmental_record (kind, entity, fetched_at DESC);
