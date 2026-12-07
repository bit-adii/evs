import hashlib
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from threading import Lock

from .config import DATA, DATABASE_URL, ROOT


def stamp():
    return datetime.now(timezone.utc).isoformat()


class Store:
    def __init__(self, url=DATABASE_URL, sqlite_path=None):
        self.url = url
        self.sqlite_path = sqlite_path or DATA / "intelligence.sqlite3"
        self.backend = "PostgreSQL/PostGIS" if url else "SQLite"
        self.lock = Lock()
        self.ready = False

    @contextmanager
    def connection(self):
        if self.url:
            import psycopg
            connection = psycopg.connect(self.url, connect_timeout=8)
        else:
            DATA.mkdir(exist_ok=True)
            connection = sqlite3.connect(self.sqlite_path, timeout=12)
            if not self.ready:
                connection.execute("PRAGMA journal_mode=WAL")
        try:
            yield connection
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def run(self, conn, sql, params=()):
        return conn.execute(sql.replace("?", "%s") if self.url else sql, params)

    def init(self, localities):
        with self.lock:
            if self.ready:
                return
            folder = ROOT / "intelligence" / "migrations"
            with self.connection() as conn:
                migrations = ["001_records.sql", *(["002_postgis.sql"] if self.url else [])]
                for name in migrations:
                    for statement in (folder / name).read_text(encoding="utf-8").split(";"):
                        if statement.strip():
                            self.run(conn, statement)
                for item in localities:
                    self.run(conn, """INSERT INTO locality (id,name,lat,lon) VALUES (?,?,?,?)
                        ON CONFLICT(id) DO UPDATE SET name=excluded.name,lat=excluded.lat,lon=excluded.lon""",
                        (item["id"], item["name"], item["lat"], item["lon"]))
            self.ready = True

    def stations(self, stations):
        if not stations:
            return
        with self.connection() as conn:
            for item in stations:
                self.run(conn, """INSERT INTO station(id,domain,name,provider,lat,lon) VALUES (?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET name=excluded.name,lat=excluded.lat,lon=excluded.lon""",
                    (item["provider"] + ":" + item["id"], item["domain"], item["name"],
                     item["provider"], item["lat"], item["lon"]))

    def get(self, kind, entity, max_age=None):
        with self.connection() as conn:
            row = self.run(conn, """SELECT fetched_at,payload FROM environmental_record
                WHERE kind=? AND entity=? ORDER BY fetched_at DESC LIMIT 1""", (kind, entity)).fetchone()
        if not row:
            return None
        elapsed = datetime.now(timezone.utc) - datetime.fromisoformat(row[0])
        if max_age is not None and elapsed.total_seconds() > max_age:
            return None
        return json.loads(row[1])

    def add(self, kind, entity, source, payload, observed_at=None, at=None):
        fetched_at = stamp()
        encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":"))
        revision = hashlib.sha256(encoded.encode()).hexdigest()[:20]
        at = at or {}
        with self.connection() as conn:
            self.run(conn, """INSERT INTO environmental_record
                (kind,entity,observed_at,source,revision,fetched_at,latitude,longitude,payload)
                VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
                (kind, entity, observed_at or fetched_at, source, revision, fetched_at, at.get("lat"), at.get("lon"), encoded))
