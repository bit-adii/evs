import math
import os

import numpy as np
import rasterio
from rasterio.windows import Window, from_bounds
from shapely import from_wkb
from shapely.affinity import affine_transform
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

from .overture import get_features
from .sources import SourceError, request

EARTH_KM = 6371.0088
RADIUS_M = 2000
AIRPORT = {"id": "vobl", "name": "Kempegowda International Airport", "lat": 13.1979, "lon": 77.706299,
           "domain": "noise", "provider": "OurAirports aerodrome coordinates", "kind": "Airport"}
OVERPASS = os.getenv("ENVMON_OVERPASS_URL")
WORLD_COVER = "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/"


def distance(a, b):
    lat1, lat2 = math.radians(a["lat"]), math.radians(b["lat"])
    delta = math.radians(b["lon"] - a["lon"])
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(delta / 2) ** 2
    return 2 * EARTH_KM * math.asin(math.sqrt(min(1, h)))


def bearing(a, b):
    lat1, lat2 = math.radians(a["lat"]), math.radians(b["lat"])
    delta = math.radians(b["lon"] - a["lon"])
    y = math.sin(delta) * math.cos(lat2)
    x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(delta)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def axes(place):
    return 111_320 * math.cos(math.radians(place["lat"])), 111_132


def bounds(place):
    mx, my = axes(place)
    return (place["lon"] - RADIUS_M / mx, place["lat"] - RADIUS_M / my,
            place["lon"] + RADIUS_M / mx, place["lat"] + RADIUS_M / my)


def land_cover(place):
    lon, lat = place["lon"], place["lat"]
    west, south, east, north = bounds(place)
    tile_lat, tile_lon = math.floor(lat / 3) * 3, math.floor(lon / 3) * 3
    tile = ("N" if tile_lat >= 0 else "S") + f"{abs(tile_lat):02d}" + ("E" if tile_lon >= 0 else "W") + f"{abs(tile_lon):03d}"
    # Bengaluru and its supported 2 km catchments lie in a single WorldCover tile.
    url = WORLD_COVER + f"ESA_WorldCover_10m_2021_v200_{tile}_Map.tif"
    try:
        with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_TIMEOUT="10", GDAL_HTTP_MAX_RETRY="0"):
            with rasterio.open("/vsicurl/" + url) as dataset:
                window = from_bounds(west, south, east, north, dataset.transform).round_offsets().round_lengths()
                window = window.intersection(Window(0, 0, dataset.width, dataset.height))
                classes = dataset.read(1, window=window)
                transform = dataset.window_transform(window)
    except (rasterio.errors.RasterioError, OSError, ValueError) as error:
        raise SourceError("ESA WorldCover raster was unavailable") from error
    rows, cols = np.indices(classes.shape)
    mx, my = axes(place)
    xx = ((cols + .5) * transform.a + transform.c - lon) * mx
    yy = ((rows + .5) * transform.e + transform.f - lat) * my
    samples = classes[(xx * xx + yy * yy <= RADIUS_M ** 2) & (classes > 0)]
    if samples.size < 100:
        return None
    share = lambda mask: round(float(np.count_nonzero(mask) / samples.size * 100), 2)
    return {
        "greenCover": share(np.isin(samples, (10, 20, 30, 95))), "treeCover": share(np.isin(samples, (10, 95))),
        "builtCover": share(samples == 50), "waterCover": share(samples == 80),
        "source": "ESA WorldCover 2021 v200", "sourceUrl": url, "year": 2021, "resolutionM": 10, "radiusKm": 2,
        "reliability": "Satellite land-cover classification from 2021. Local redevelopment and mapped tree counts are separate."
    }


def overpass_features(place):
    west, south, east, north = bounds(place)
    box = f"({south:.5f},{west:.5f},{north:.5f},{east:.5f})"
    query = f"""[out:json][timeout:14];
        (way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"]{box};
        way["railway"~"^(rail|light_rail|subway)$"]["tunnel"!="yes"]{box};
        way["landuse"="industrial"]{box};way["leisure"="park"]{box};);out geom;"""
    payload = request(OVERPASS, {"data": query}, timeout=18)
    if payload.get("remark") or not isinstance(payload.get("elements"), list):
        return None
    rows = []
    for item in payload["elements"]:
        tags, geometry = item.get("tags", {}), item.get("geometry", [])
        if len(geometry) < 2:
            continue
        coords = [(node["lon"], node["lat"]) for node in geometry]
        group = "road" if "highway" in tags else "rail" if "railway" in tags else "industrial" if "landuse" in tags else "park"
        if group in {"industrial", "park"} and (len(coords) < 4 or coords[0] != coords[-1]):
            continue
        shape = LineString(coords) if group in {"road", "rail"} else Polygon(coords).buffer(0)
        rows.append(("osm-" + str(item["id"]), tags.get("name"), group, shape))
    return rows, payload.get("osm3s", {}).get("timestamp_osm_base")


def infrastructure(place):
    try:
        features, version = get_features(bounds(place))
        rows = [(id_, name, kind, from_wkb(wkb)) for id_, name, kind, wkb in features if wkb]
        source, link = "Overture Maps / OpenStreetMap contributors", "https://docs.overturemaps.org/attribution/"
    except SourceError:
        if not OVERPASS or not (fallback := overpass_features(place)):
            raise
        rows, version = fallback
        source, link = "OpenStreetMap via Overpass", "https://www.openstreetmap.org/copyright"
    mx, my = axes(place)
    area = Point(0, 0).buffer(RADIUS_M)
    groups = {"road": [], "rail": [], "industrial": [], "park": [], "water": []}
    markers = []
    overlays = []
    for id_, name, group, original in rows:
        shape = affine_transform(original, [mx, 0, 0, my, -place["lon"] * mx, -place["lat"] * my])
        if not shape.is_valid:
            shape = shape.buffer(0)
        shape = shape.intersection(area)
        if shape.is_empty:
            continue
        groups[group].append(shape)
        if group in {"industrial", "park", "water"} and len(markers) < 70:
            point = shape.representative_point()
            markers.append({"id": id_, "name": name or group.title(),
                            "lat": place["lat"] + point.y / my, "lon": place["lon"] + point.x / mx,
                            "domain": {"park": "green", "water": "water"}.get(group, "noise"),
                            "provider": source, "kind": group})
        if len(overlays) < (350 if group == "road" else 800):
            reduced = shape.simplify(4, preserve_topology=True)
            for piece in getattr(reduced, "geoms", (reduced,)):
                vertices = piece.exterior.coords if piece.geom_type == "Polygon" else piece.coords if piece.geom_type == "LineString" else ()
                if vertices:
                    overlays.append({"kind": group, "polygon": piece.geom_type == "Polygon",
                                     "points": [[round(place["lat"] + y / my, 6), round(place["lon"] + x / mx, 6)] for x, y in vertices]})
    result = {key: unary_union(parts) for key, parts in groups.items()}
    area_km2 = area.area / 1_000_000
    closest = lambda shape: None if shape.is_empty else round(shape.distance(Point(0, 0)) / 1000, 2)
    return {
        "roadDensity": round(result["road"].length / 1000 / area_km2, 3),
        "railDensity": round(result["rail"].length / 1000 / area_km2, 3),
        "industryPercent": round(result["industrial"].area / area.area * 100, 3),
        "parkDistanceKm": closest(result["park"]), "industryDistanceKm": closest(result["industrial"]),
        "roadDistanceKm": closest(result["road"]), "railDistanceKm": closest(result["rail"]),
        "source": source, "sourceUrl": link, "timestamp": version, "radiusKm": 2,
        "reliability": "Mapped roads, railway, parks and industrial land. Vehicle counts, emissions and construction activity require separate sources.",
        "markers": markers, "overlays": overlays
    }
