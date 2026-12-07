import json
import math
from datetime import datetime, timezone
from statistics import mean

from .config import ROOT
from .geo import bearing, distance

RULES = json.loads((ROOT / "src" / "india-aqi.json").read_text(encoding="utf-8"))
UNIT = {"co": "mg/m³", **dict.fromkeys(("pm25", "pm10", "no2", "so2", "o3", "nh3", "pb"), "µg/m³")}
AQI_SOURCE = "CPCB India AQI breakpoints"


def numeric(raw):
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def subindex(key, concentration):
    bands = RULES["bands"]
    limits = RULES["limits"][key]
    factor = 10 if key in ("co", "pb") else 1
    value = math.floor(concentration * factor + .5) / factor
    for (low, high), (start, end) in zip(limits, bands):
        if value <= high:
            return math.floor(start + (end - start) * (max(low, value) - low) / (high - low) + .5)
    low, high = limits[-1]
    return min(500, max(401, math.floor(400 + 99 * (value - high) / (high - low) + .5)))


def aqi(concentrations, ozone_hour=None):
    valid = {key: value for key, value in concentrations.items() if key in RULES["limits"] and value is not None and value >= 0}
    if valid.get("o3", 0) > 208:
        if ozone_hour is not None and ozone_hour > 208:
            valid["o3"] = ozone_hour
        else:
            del valid["o3"]
    if len(valid) < 3 or not {"pm25", "pm10"}.intersection(valid):
        return None
    indices = {key: subindex(key, value) for key, value in valid.items()}
    dominant = max(indices, key=indices.get)
    value = indices[dominant]
    category = next(name for (_, high), name in zip(RULES["bands"], RULES["categories"]) if value <= high)
    return {"value": value, "unit": "AQI", "dominant": dominant, "category": category, "subIndices": indices}


def observed_at(row):
    return datetime.fromtimestamp(row["time"] / 1000, tz=timezone.utc).isoformat()


def rolling(series, now_ms):
    key = series["key"]
    daily = {}
    for row in series.get("points", []):
        if now_ms - 24 * 3_600_000 < row["time"] <= now_ms:
            value = numeric(row["value"])
            if value is not None and value >= 0:
                daily[row["time"] // 3_600_000] = row
    if len(daily) < 16:
        return None
    window = 8 if key in {"o3", "co"} else 24
    chosen = [row for row in daily.values() if row["time"] > now_ms - window * 3_600_000]
    if len(chosen) < (6 if window == 8 else 16):
        return None
    return {"value": mean(row["value"] for row in chosen), "hours": len(chosen), "window": window,
            "time": max(row["time"] for row in chosen), "refs": sorted({row["ref"] for row in chosen})}


def estimate_air(place, report, background_at_station, weather):
    checked = datetime.fromisoformat(report["generatedAt"].replace("Z", "+00:00"))
    ms = int(checked.timestamp() * 1000)
    model_series = {line["key"]: line for line in report.get("locationModel", [])}
    if not model_series:
        model_series = {line["key"]: line for line in report.get("trends", {}).get("air", [])
                        if line.get("coverage") == "model" and line.get("station", {}).get("id") == "cams-location"}
    groups = {}
    for line in report.get("spatialAir", []):
        station = line["station"]
        key = line["key"]
        result = rolling(line, ms)
        if not result or result["time"] < ms - 6 * 3_600_000:
            continue
        km = distance(place, station)
        if km > 70:
            continue
        matched = background_at_station.get(station["provider"] + ":" + station["id"], {}).get(key)
        if matched and abs(matched["time"] - result["time"]) > 3_600_000:
            matched = None
        wind = weather.get("windDirection", {}).get("value")
        angle = abs((bearing(place, station) - wind + 180) % 360 - 180) if wind is not None else None
        groups.setdefault(key, []).append({
            **result, "station": station, "distanceKm": round(km, 2), "inverseDistanceWeight": 1 / max(km, .1) ** 2,
            "windAlignmentDegrees": round(angle, 1) if angle is not None else None, "collocatedBackground": matched
        })
    estimates = {}
    for key in sorted(set(model_series) | set(groups)):
        field = model_series.get(key)
        base = rolling(field, ms) if field else None
        sources = sorted(groups.get(key, []), key=lambda row: row["distanceKm"])
        paired = [item for item in sources if item["collocatedBackground"]
                  and base and abs(item["time"] - base["time"]) <= 3_600_000]
        if base:
            used = paired
            total = sum(item["inverseDistanceWeight"] for item in used)
            correction = sum(item["inverseDistanceWeight"] * (item["value"] - item["collocatedBackground"]["value"])
                             for item in used) / total if total else 0
            value = max(0, base["value"] + correction)
            method = ("IDW of station-minus-model residuals" if len(used) > 1 else "Single-station residual transfer"
                      if used else "CAMS model background")
        elif len(sources) >= 2:
            used = [row for row in sources if abs(row["time"] - sources[0]["time"]) <= 3_600_000]
            if len(used) < 2:
                continue
            total = sum(item["inverseDistanceWeight"] for item in used)
            value = sum(item["value"] * item["inverseDistanceWeight"] for item in used) / total
            method, correction = "Pollutant-level IDW", None
        else:
            continue
        scatter = None
        if len(used) > 1:
            inputs = [row["value"] - row["collocatedBackground"]["value"] if base else row["value"] for row in used]
            scatter = round(math.sqrt(sum(row["inverseDistanceWeight"] * (sample - (correction if base else value)) ** 2
                                          for row, sample in zip(used, inputs)) / total), 2)
        timestamp = datetime.fromtimestamp((base or used[0])["time"] / 1000, tz=timezone.utc).isoformat()
        eligible = len(used) >= 2
        estimates[key] = {
            "value": round(value, 3), "unit": UNIT[key], "type": "estimated", "source": method,
            "timestamp": timestamp, "confidence": "moderate" if eligible else "low",
            "reason": "Multiple stations support the estimate. Transfer error at this locality remains unmeasured." if eligible
                else "Two or more synchronized station observations are needed for spatial validation.",
            "windowHours": (base or used[0])["window"],
            "background": round(base["value"], 3) if base else None,
            "stationCorrection": round(correction, 3) if correction is not None else None,
            "stationSpread": scatter, "backgroundRefs": base["refs"] if base else [],
            "stations": [{**item, "weight": round(item["inverseDistanceWeight"] / total, 4)} for item in used]
        }
    observed = {}
    for row in report["coverage"]["air"]["readings"]:
        if row.get("coverage") in {"ground", "ground-far"} and row.get("measurement"):
            obs = row["measurement"]
            observed[row["key"]] = {"value": obs["value"], "unit": UNIT.get(row["key"]), "type": "observed",
                "timestamp": observed_at(obs), "source": row["provider"], "station": row.get("station"),
                "coverage": row["coverage"], "ref": obs["ref"]}
    result = aqi({key: val["value"] for key, val in estimates.items()})
    if result is not None:
        result.update({"type": "estimated", "source": AQI_SOURCE, "timestamp": report["generatedAt"],
                       "confidence": "low" if any(estimates[key]["confidence"] == "low" for key in result["subIndices"]) else "moderate",
                       "reason": "Calculated from estimated pollutant concentrations at the selected locality."})
    return {
        "estimated": estimates, "observed": observed, "aqi": result, "sourceReport": report["id"],
        "sourceAQI": report.get("aqi"), "timestamp": report["generatedAt"],
        "method": "When synchronized station coverage and matching model values are available, EnvMon interpolates pollutant residuals. "
                  "Distance weights use inverse square distance. Wind alignment is evidence about transport direction. "
                  "The global model covers broader conditions than street-scale measurements."
    }
