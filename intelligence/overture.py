from threading import Lock

import duckdb

from .config import DATA
from .sources import SourceError, request

CATALOG = "https://stac.overturemaps.org/catalog.json"
LOCK = Lock()


def extract():
    DATA.mkdir(exist_ok=True)
    database = duckdb.connect(str(DATA / "bengaluru-map.duckdb"))
    try:
        database.execute("SET threads=4; SET http_timeout=14; SET http_retries=1")
        if database.execute("SELECT count(*) FROM information_schema.tables WHERE table_name='envmon_map_release'").fetchone()[0]:
            return database
        metadata = request(CATALOG)
        release = metadata["latest"]
        database.execute("ATTACH 'https://stac.overturemaps.org/latest.ddb' AS overture (READ_ONLY)")
        area = "bbox.xmin <= 77.86 AND bbox.xmax >= 77.33 AND bbox.ymin <= 13.26 AND bbox.ymax >= 12.73"
        database.begin()
        database.execute(f"""CREATE TABLE envmon_map AS
            SELECT id, names.primary AS name, CASE WHEN subtype='rail' THEN 'rail' ELSE 'road' END AS kind,
                bbox, ST_AsWKB(geometry) AS wkb
            FROM overture.segment
            WHERE {area}
              AND ((subtype='road' AND class IN ('motorway','trunk','primary','secondary','tertiary'))
                   OR (subtype='rail' AND coalesce(class,'unknown') <> 'subway'))
            UNION ALL
            SELECT id,names.primary,CASE WHEN class='industrial' THEN 'industrial' ELSE 'park' END,bbox,ST_AsWKB(geometry)
            FROM overture.land_use WHERE {area} AND (class IN ('industrial','park') OR subtype='park')
            UNION ALL
            SELECT id,names.primary,'water',bbox,ST_AsWKB(geometry)
            FROM overture.water WHERE {area} AND names.primary IS NOT NULL AND subtype IN ('lake','pond','reservoir','river')""")
        database.execute("CREATE TABLE envmon_map_release AS SELECT ? AS name", [release])
        database.commit()
        database.execute("DETACH overture")
        return database
    except Exception as exc:
        database.close()
        raise SourceError("Overture Bengaluru map data unavailable") from exc


def get_features(bounds):
    with LOCK:
        db = extract()
        try:
            west, south, east, north = bounds
            rows = db.execute("""SELECT id,name,kind,wkb FROM envmon_map
                WHERE bbox.xmin <= ? AND bbox.xmax >= ? AND bbox.ymin <= ? AND bbox.ymax >= ?""",
                [east, west, north, south]).fetchall()
            release = db.execute("SELECT name FROM envmon_map_release").fetchone()[0]
            return rows, release
        finally:
            db.close()
