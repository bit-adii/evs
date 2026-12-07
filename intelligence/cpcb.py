from datetime import datetime, timedelta

from .air import numeric
from .geo import distance
from .sources import IST, SourceError, request

ENDPOINT = "https://api.data.gov.in/resource/3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69"
SOURCE = "CPCB via Data.gov.in"
OFFICIAL_ENDPOINT = "https://airquality.cpcb.gov.in/caaqms/iit_rss_feed_with_coordinates"
OFFICIAL_SOURCE = "CPCB National AQI feed"


def published_stations():
    payload = request(OFFICIAL_ENDPOINT, timeout=12)
    if not isinstance(payload, dict) or not isinstance(payload.get("country"), list):
        raise SourceError("CPCB returned an unexpected station feed.")
    return [station for state in payload["country"] if state.get("stateId") == "Karnataka"
            for city in state.get("citiesInState", []) if city.get("cityId") in {"Bengaluru", "Bangalore"}
            for station in city.get("stationsInCity", [])]


def government_aqi(place, rows, now=None):
    now = now or datetime.now(IST)
    stations = []
    for row in rows:
        at = record_time(row.get("lastUpdate"))
        lat, lon = numeric(row.get("latitude")), numeric(row.get("longitude"))
        value = numeric(row.get("airQualityIndexValue"))
        if (not at or not now - timedelta(hours=6) <= at <= now + timedelta(minutes=15)
                or value is None or not 0 <= value <= 500 or lat is None or lon is None
                or not (-90 <= lat <= 90 and -180 <= lon <= 180) or not row.get("stationName")):
            continue
        station = {"id": row.get("siteId"), "name": row["stationName"], "lat": lat, "lon": lon}
        km = distance(place, station)
        if km <= 25:
            stations.append({"station": station, "km": km, "at": at, "value": int(value),
                             "dominantPollutant": row.get("predominantParameter")})
    stations.sort(key=lambda row: row["km"])
    if not stations:
        return {"publishedAqi": None, "estimatedAqi": None}
    nearest = stations[0]

    def public(row):
        return {"station": row["station"], "distanceKm": round(row["km"], 2), "timestamp": row["at"].isoformat(),
                "value": row["value"], "dominantPollutant": row["dominantPollutant"], "source": OFFICIAL_SOURCE}

    nearby = [row for row in stations if abs(nearest["at"] - row["at"]) <= timedelta(hours=1)][:4]
    estimate = None
    if len(nearby) >= 2:
        weights = [1 / max(row["km"], 0.1) ** 2 for row in nearby]
        total = sum(weights)
        estimate = {"value": int(sum(row["value"] * w for row, w in zip(nearby, weights)) / total + 0.5),
                    "timestamp": nearest["at"].isoformat(), "method": "Inverse-square distance weighting",
                    "stations": [{**public(row), "weight": round(w / total, 4)} for row, w in zip(nearby, weights)]}
    return {"publishedAqi": public(nearest), "estimatedAqi": estimate}


def bengaluru_records(key):
    for city in ("Bengaluru", "Bangalore"):
        payload = request(ENDPOINT, {"api-key": key, "format": "json", "filters[state]": "Karnataka",
                                     "filters[city]": city, "limit": 1000}, timeout=12)
        records = payload.get("records") if isinstance(payload, dict) else None
        if not isinstance(records, list):
            raise SourceError("Data.gov.in returned no records. Check the key and resource access.")
        if records:
            return records
    return []


def record_time(value):
    if not isinstance(value, str):
        return None
    try:
        date = datetime.fromisoformat(value)
    except ValueError:
        try:
            date = datetime.strptime(value, "%d-%m-%Y %H:%M:%S")
        except ValueError:
            return None
    return date.astimezone(IST) if date.tzinfo else date.replace(tzinfo=IST)


def nearest_station(place, rows, now=None):
    now = now or datetime.now(IST)
    fresh_after = now - timedelta(hours=6)
    stations = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        lat, lon = numeric(row.get("latitude")), numeric(row.get("longitude"))
        name = row.get("station")
        timestamp = record_time(row.get("last_update"))
        if not isinstance(name, str) or not name.strip() or lat is None or lon is None or not timestamp:
            continue
        if not (12.4 <= lat <= 13.6 and 77.0 <= lon <= 78.3) or timestamp > now + timedelta(minutes=15):
            continue
        value = numeric(row.get("avg_value", row.get("pollutant_avg")))
        pollutant = str(row.get("pollutant_id") or "").strip()
        if not pollutant or value is None or value < 0:
            continue
        station = stations.setdefault(name, {"name": name, "lat": lat, "lon": lon, "readings": {}})
        previous = station["readings"].get(pollutant)
        if not previous or timestamp > previous["time"]:
            unit = str(row.get("pollutant_unit") or "").strip()
            station["readings"][pollutant] = {"value": value, "unit": unit if unit.upper() not in ("", "NA", "N/A") else None,
                                               "time": timestamp}
    candidates = [(distance(place, station), station) for station in stations.values()]
    if not candidates:
        return None
    def score(candidate):
        km, station = candidate
        latest = max(reading["time"] for reading in station["readings"].values())
        return latest < fresh_after, km
    km, station = min(candidates, key=score)
    readings = station.pop("readings")
    return {"station": station, "distanceKm": round(km, 2), "source": SOURCE,
            "pollutants": {name: {"value": row["value"], "unit": row["unit"], "timestamp": row["time"].isoformat(),
                                  "stale": row["time"] < fresh_after} for name, row in readings.items()}}
