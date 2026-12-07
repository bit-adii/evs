import json
import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from .config import MONITOR_URL

LOG = logging.getLogger("envmon.sources")
IST = ZoneInfo("Asia/Kolkata")
AIR_GRADIENT = "https://map-data.airgradient.com/map/api/v1"
CAMS = "https://air-quality-api.open-meteo.com/v1/air-quality"
FORECAST = "https://api.open-meteo.com/v1/forecast"
ARCHIVE = "https://archive-api.open-meteo.com/v1/archive"
AIR = {"pm25": "pm2_5", "pm10": "pm10", "no2": "nitrogen_dioxide", "so2": "sulphur_dioxide", "o3": "ozone", "co": "carbon_monoxide"}
WEATHER = ("temperature_2m", "relative_humidity_2m", "wind_speed_10m", "wind_direction_10m",
           "rain", "pressure_msl", "cloud_cover", "visibility")
WEATHER_NAMES = ("temperature", "humidity", "windSpeed", "windDirection", "rain", "pressure", "cloudCover", "visibility")


class SourceError(Exception):
    pass


def request(url, query=None, *, timeout=16, mode="json"):
    href = url + ("?" + urlencode(query) if query else "")
    try:
        with urlopen(Request(href, headers={"User-Agent": "EnvMon educational environmental research/1.0"}), timeout=timeout) as response:
            result = response.read()
        return json.loads(result) if mode == "json" else result
    except (HTTPError, URLError, TimeoutError, ValueError, OSError) as error:
        raise SourceError(urlsplit(url).hostname + " returned " + str(getattr(error, "code", "an unavailable response"))) from error


def safely(action):
    try:
        return action()
    except (SourceError, KeyError, TypeError, ValueError) as exc:
        LOG.warning("Source unavailable: %s", exc)
        return None


def concurrent(jobs):
    if not jobs:
        return {}
    with ThreadPoolExecutor(max_workers=min(8, len(jobs))) as pool:
        futures = {name: pool.submit(safely, task) for name, task in jobs.items()}
        return {name: job.result() for name, job in futures.items()}


def cached(store, kind, entity, age, action, source, place):
    current = store.get(kind, entity, age)
    if current is not None:
        return current
    payload = safely(action)
    if payload is not None:
        store.add(kind, entity, source, payload, at=place)
    return payload


def coords(place):
    return {"latitude": float(place["lat"]), "longitude": float(place["lon"])}


def monitor(place):
    return request(MONITOR_URL + "/api/monitor", {"area": place["id"]}, timeout=55)


def weather(place):
    return request(FORECAST, {
        **coords(place), "timezone": "Asia/Kolkata", "current": ",".join(WEATHER),
        "hourly": ",".join(WEATHER), "past_days": 10, "forecast_days": 11
    })


def historical_weather(place, days=155):
    today = datetime.now(IST).date()
    return request(ARCHIVE, {
        **coords(place), "timezone": "Asia/Kolkata", "start_date": today - timedelta(days=days),
        "end_date": today - timedelta(days=4), "hourly": ",".join(WEATHER[:-1])
    })


def cams(place, days=2):
    return request(CAMS, {
        **coords(place), "timezone": "Asia/Kolkata", "past_days": days, "forecast_days": 1,
        "hourly": ",".join(AIR.values())
    })


def licensed_station(station):
    return station.get("provider") == "AirGradient" and station.get("license", {}).get("name") == "CC BY-SA 4.0"


def station_history(station, pollutant, days=155):
    if not licensed_station(station) or pollutant not in {"pm25", "pm10"} or not str(station["id"]).isdigit():
        return None
    now = datetime.now(timezone.utc)
    return request(AIR_GRADIENT + "/locations/" + station["id"] + "/measures/history", {
        "measure": pollutant, "bucketSize": "1h",
        "start": (now - timedelta(days=days)).isoformat(), "end": now.isoformat()
    }, timeout=24)
