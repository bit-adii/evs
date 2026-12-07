import json
from datetime import datetime, timedelta, timezone
from math import sqrt
from threading import Lock

from .air import UNIT, estimate_air, numeric, observed_at, rolling
from .config import PILOT, ROOT
from .forecast import build_forecast, daily_station, daily_weather
from .geo import AIRPORT, bearing, distance, infrastructure, land_cover
from .sources import AIR, IST, WEATHER, WEATHER_NAMES, cached, cams, concurrent, historical_weather, licensed_station, monitor, safely, station_history, weather
from .store import Store, stamp

WATER_UNITS = {"ph": "pH", "oxygen": "mg/L", "bod": "mg/L", "cod": "mg/L", "tds": "mg/L", "turbidity": "NTU",
               "turbidityFnu": "FNU", "temperature": "°C", "conductivity": "µS/cm", "coliform": "MPN/100 mL"}
WATER_OBJECTIVES = {"ph": (6.5, 8.5), "oxygen": (5, None), "bod": (None, 3), "coliform": (None, 500)}


class EnvironmentService:
    def __init__(self, store=None):
        self.store = store or Store()
        data = json.loads((ROOT / "src" / "bengaluru-areas.json").read_text(encoding="utf-8"))
        self.places = {row["id"]: {key: row[key] for key in ("id", "name", "lat", "lon")} for row in data["places"]}
        self.order = [self.places[id_] for id_ in PILOT] + [row for id_, row in self.places.items() if id_ not in PILOT]
        self.locks = {name: Lock() for name in self.places}
        self.training_lock = Lock()

    def startup(self):
        self.store.init(self.order)

    def external(self, kind, place, ttl, source, action):
        entity = place.get("provider", "") + ":" + place["id"]
        return cached(self.store, kind, entity, ttl, lambda: action(place), source, place)

    def weather(self, place):
        return self.external("weather", place, 1200, "Open-Meteo", weather)

    def land(self, place):
        return self.external("land-cover", place, 30 * 86400, "ESA WorldCover", land_cover)

    def infrastructure(self, place):
        return self.external("infrastructure", place, 7 * 86400, "OpenStreetMap", infrastructure)

    def primary(self, place):
        return self.external("monitoring-spatial-v2", place, 90, "EnvMon live providers", monitor)

    def weather_view(self, payload):
        now = (payload or {}).get("current", {})
        units = (payload or {}).get("current_units", {})
        return {
            "current": {name: {"value": numeric(now.get(key)), "unit": units.get(key), "timestamp": now.get("time"),
                               "source": "Open-Meteo", "type": "estimated", "confidence": "model"}
                        for name, key in zip(WEATHER_NAMES, WEATHER) if numeric(now.get(key)) is not None},
            "available": bool(now), "source": "Open-Meteo", "type": "estimated",
            "timezone": "Asia/Kolkata", "reason": None if now else "Weather provider unavailable."
        }

    def collocated(self, station, used, report):
        id_ = station["provider"] + ":" + station["id"]
        lines = [line for line in report.get("trends", {}).get("air", []) if line.get("coverage") == "model"
                 and (line.get("station") or {}).get("id") == "cams-" + id_]
        ms = int(datetime.fromisoformat(report["generatedAt"].replace("Z", "+00:00")).timestamp() * 1000)
        direct = {line["key"]: result for line in lines if (result := rolling(line, ms))}
        if used.issubset(direct):
            return direct
        payload = self.external("station-current-cams", station, 1800, "Open-Meteo / CAMS", cams)
        if not payload:
            return direct
        data = payload.get("hourly", {})
        for key in used.difference(direct):
            field = AIR.get(key, "")
            rows = []
            for time, raw in zip(data.get("time", []), data.get(field, [])):
                value = numeric(raw)
                if value is not None:
                    date = datetime.fromisoformat(time).replace(tzinfo=IST).astimezone(timezone.utc)
                    rows.append({"time": int(date.timestamp() * 1000), "value": value / 1000 if key == "co" else value,
                                 "ref": f"CAMS archive at {station['lat']:.4f},{station['lon']:.4f}"})
            value = rolling({"key": key, "points": rows}, ms)
            if value:
                direct[key] = value
        return direct

    def environment(self, place):
        with self.locks[place["id"]]:
            hit = self.store.get("environment-v2", place["id"], 240)
            if hit:
                return hit
            inputs = concurrent({"report": lambda: self.primary(place), "weather": lambda: self.weather(place),
                                 "land": lambda: self.land(place), "infrastructure": lambda: self.infrastructure(place)})
            report = inputs["report"]
            wx = self.weather_view(inputs["weather"])
            air = {"aqi": None, "observed": {}, "estimated": {}, "reason": "The observation service is unavailable.",
                   "timestamp": stamp()}
            if report:
                groups = {}
                for item in report.get("spatialAir", []):
                    station = item["station"]
                    id_ = station["provider"] + ":" + station["id"]
                    group = groups.setdefault(id_, {"station": station, "keys": set()})
                    group["keys"].add(item["key"])
                collocated = concurrent({key: lambda g=group: self.collocated(g["station"], g["keys"], report)
                                        for key, group in list(groups.items())[:10]})
                air = estimate_air(place, report, {key: item or {} for key, item in collocated.items()}, wx["current"])
                self.store.stations(report["stations"])
            geo = {"cover": inputs["land"], "infrastructure": inputs["infrastructure"], "airport": AIRPORT,
                   "airportDistanceKm": round(distance(place, AIRPORT), 2)}
            water = water_view(report, place)
            noise = self.noise_view(report, geo, place)
            result = {"location": place, "timestamp": stamp(), "air": air, "weather": wx, "geography": geo, "water": water,
                      "noise": noise, "stations": report["stations"] if report else [], "database": self.store.backend,
                      "insights": insights(air, wx, water, noise, geo)}
            self.store.add("environment-v2", place["id"], "EnvMon", result, at=place)
            return result

    def noise_view(self, report, geo, place):
        values = (report or {}).get("coverage", {}).get("noise", {})
        rows = []
        for row in values.get("readings", []):
            if row.get("measurement"):
                rows.append({"value": row["measurement"]["value"], "unit": "dB(A)", "type": "observed",
                             "timestamp": observed_at(row["measurement"]), "source": row["provider"], "station": row["station"]})
        nearby = geo.get("infrastructure")
        pilot = [data for id_ in PILOT if (data := self.store.get("infrastructure", ":" + id_, 7 * 86400))]
        score = None
        if nearby and len(pilot) >= 4:
            dimensions = ("roadDensity", "railDensity", "industryPercent")
            ranks = [sum(sample[key] < nearby[key] for sample in pilot) / len(pilot) * 100 for key in dimensions]
            score = {"value": round(max(ranks)), "unit": "relative score / 100", "type": "estimated",
                     "confidence": "low", "timestamp": nearby.get("timestamp"), "source": nearby["source"],
                     "referenceAreas": len(pilot), "features": dict(zip(dimensions, map(lambda x: round(x), ranks))),
                     "method": "Highest relative percentile across mapped major roads, rail and industrial area within 2 km."}
        return {"observations": rows, "screeningScore": score, "aircraftActivity": None,
                "airportDistanceKm": geo["airportDistanceKm"], "airport": geo["airport"],
                "reason": values.get("reason", "Live noise observations are unavailable."),
                "screeningNote": "Mapped ground-source potential. Actual activity, aircraft tracks and acoustics require separate observations."}

    def forecast(self, place, days=10):
        today = datetime.now(IST).date()
        key = "spatial-v2:" + place["id"] + ":" + today.isoformat()
        hit = self.store.get("forecast", key, 6 * 3600)
        if not hit:
            with self.training_lock:
                hit = self.store.get("forecast", key, 6 * 3600)
                if not hit:
                    hit = self.train(place, today)
                    self.store.add("forecast", key, "EnvMon models and Open-Meteo", hit, at=place)
        return {**hit, "days": hit["days"][:days]}

    def train(self, place, today):
        primary = self.primary(place)
        ground = [station for station in (primary or {}).get("stations", []) if licensed_station(station)
                  and any(line["station"]["id"] == station["id"] and line["points"]
                          for line in (primary or {}).get("spatialAir", []))]
        nearest = min(ground, key=lambda item: distance(place, item), default=None)
        if nearest:
            nearest = {**nearest, "distanceKm": round(distance(place, nearest), 2)}
        baseline = {
            "weather": lambda: self.weather(place),
            "archive": lambda: self.external("historical-weather", place, 18 * 3600, "Open-Meteo archive", historical_weather),
            "cams": lambda: self.external("historical-air", place, 18 * 3600, "Open-Meteo / CAMS", lambda loc: cams(loc, 92))
        }
        if nearest:
            baseline.update({
                "station-forecast": lambda: self.weather(nearest),
                "station-archive": lambda: self.external("historical-weather", nearest, 18 * 3600, "Open-Meteo archive", historical_weather),
                "station-cams": lambda: self.external("historical-air", nearest, 18 * 3600, "Open-Meteo / CAMS", lambda loc: cams(loc, 92))
            })
            for name in ("pm25", "pm10"):
                baseline[name] = lambda key=name: self.external("station-history-" + key, nearest, 4 * 3600, nearest["provider"],
                                                               lambda station: station_history(station, key))
        sources = concurrent(baseline)
        observations = {key: daily_station(sources.get(key), today) for key in ("pm25", "pm10")}
        ref_wx = {**daily_weather(sources.get("station-archive")), **daily_weather(sources.get("station-forecast"))}
        result = build_forecast(place, today, sources["weather"], sources["archive"], sources["cams"], nearest,
                                observations, ref_wx, sources.get("station-cams"))
        return {**result, "generatedAt": stamp()}


def water_view(report, place):
    coverage = (report or {}).get("coverage", {}).get("water", {})
    by_station = {}
    for row in coverage.get("readings", []):
        obs, station = row.get("measurement"), row.get("station")
        if obs and station:
            id_ = station["provider"] + ":" + station["id"]
            group = by_station.setdefault(id_, {"station": station, "readings": {}, "history": {},
                                                "distanceKm": round(distance(place, station), 2)})
            group["readings"][row["key"]] = {"value": obs["value"], "unit": WATER_UNITS.get(row["key"]),
                                            "type": "observed", "timestamp": observed_at(obs), "source": row["provider"]}
    for series in (report or {}).get("trends", {}).get("water", []):
        station = series["station"]
        group = by_station.get(station["provider"] + ":" + station["id"])
        if group:
            group["history"][series["key"]] = [
                {"value": point["value"], "timestamp": observed_at(point), "unit": WATER_UNITS.get(series["key"]),
                 "source": series["provider"], "type": "observed"}
                for point in series["points"]]
    for group in by_station.values():
        group["index"] = water_index(group["history"])
    return {"sites": sorted(by_station.values(), key=lambda item: item["distanceKm"]),
            "profile": (report or {}).get("waterClasses", []), "reason": coverage.get("reason", "Water data unavailable."),
            "indexMethod": "CCME WQI with CPCB Class B objectives, using four parameters on at least four shared sample dates at one site."}


def water_index(history):
    samples = {}
    for key in WATER_OBJECTIVES:
        days = {}
        for row in history.get(key, []):
            day = datetime.fromisoformat(row["timestamp"]).astimezone(IST).date()
            days[day] = row["value"]
        samples[key] = days
    dates = set.intersection(*(set(rows) for rows in samples.values()))
    if len(dates) < 4:
        return None
    failures, failed_keys = [], set()
    for key, (low, high) in WATER_OBJECTIVES.items():
        for day in dates:
            value = samples[key][day]
            if low is not None and value < low:
                failed_keys.add(key)
                failures.append(low / value - 1 if value > 0 else float("inf"))
            elif high is not None and value > high:
                failed_keys.add(key)
                failures.append(value / high - 1)
    count = len(dates) * len(samples)
    f1, f2 = 100 * len(failed_keys) / len(samples), 100 * len(failures) / count
    nse = sum(failures) / count
    f3 = 100 if nse == float("inf") else nse / (.01 * nse + .01)
    return {"value": round(max(0, 100 - sqrt(f1 ** 2 + f2 ** 2 + f3 ** 2) / sqrt(3)), 1),
            "unit": "WQI / 100", "type": "calculated", "confidence": "limited",
            "source": "CCME WQI with CPCB Class B objectives", "sampleDates": sorted(day.isoformat() for day in dates)}


def insights(air, weather, water, noise, geo):
    notes = []
    for key in ("pm25", "pm10"):
        result = air.get("estimated", {}).get(key)
        if not result:
            continue
        used = result["stations"]
        if used:
            first = used[0]
            message = (f"{key.upper()} uses {len(used)} station(s), including {first['station']['name']} "
                       f"{first['distanceKm']:.1f} km away. ")
            if result["stationCorrection"] is not None:
                message += f"The matched station evidence shifts the CAMS background by {result['stationCorrection']:+.1f} {UNIT[key]}."
            if first["windAlignmentDegrees"] is not None:
                message += f" The nearest reference is {first['windAlignmentDegrees']:.0f}° from the modelled upwind direction."
            notes.append(message)
        else:
            notes.append(f"{key.upper()} uses the CAMS background because synchronized ground evidence was unavailable.")
    if land := geo.get("cover"):
        notes.append(f"ESA WorldCover classified {land['greenCover']:.1f}% of the 2 km catchment as tree, shrub, grass or mangrove cover in 2021.")
    if noise.get("screeningScore"):
        notes.append(f"The mapped noise-source score uses road, rail and industry data. Airport distance is {geo['airportDistanceKm']:.1f} km.")
    if not water["sites"]:
        notes.append("A site-specific water index requires measured samples from a monitored water body.")
    return notes


def difference(first, second):
    notes = []
    for key, label in [("pm25", "PM₂.₅"), ("pm10", "PM₁₀")]:
        a = first["air"]["estimated"].get(key)
        b = second["air"]["estimated"].get(key)
        if a and b:
            background = (b["background"] - a["background"]) if a["background"] is not None and b["background"] is not None else None
            correction = (b["stationCorrection"] - a["stationCorrection"]) if a["stationCorrection"] is not None and b["stationCorrection"] is not None else None
            notes.append({"feature": label, "value": round(b["value"] - a["value"], 2), "unit": a["unit"],
                          "source": "Difference between locality estimates", "type": "estimated",
                          "description": f"CAMS background difference {background:+.2f} {a['unit']}. Station adjustment difference {correction:+.2f} {a['unit']}."
                          if background is not None and correction is not None else "The locality profiles show the source available for each estimate."})
    land_a, land_b = first["geography"]["cover"], second["geography"]["cover"]
    if land_a and land_b:
        notes.append({"feature": "Green cover", "value": round(land_b["greenCover"] - land_a["greenCover"], 2),
                      "unit": "percentage points", "source": "ESA WorldCover 2021",
                      "type": "estimated", "description": "Difference in mapped 2021 land cover. Pollution attribution requires validation."})
    streets_a, streets_b = first["geography"].get("infrastructure"), second["geography"].get("infrastructure")
    if streets_a and streets_b:
        notes.append({"feature": "Major road density", "value": round(streets_b["roadDensity"] - streets_a["roadDensity"], 2),
                      "unit": "km/km²", "source": streets_a["source"], "type": "mapped",
                      "description": "Mapped road length in each 2 km neighbourhood. Vehicle counts require traffic observations."})
    return notes
