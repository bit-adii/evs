from datetime import datetime, time, timedelta
from math import sin
from pathlib import Path
from tempfile import TemporaryDirectory

from .air import estimate_air
from .forecast import build_forecast
from .geo import AIRPORT, distance
from .service import EnvironmentService, water_view
from .sources import AIR, IST, WEATHER
from .store import Store, stamp

SOURCE = "Synthetic development data"
HOUR = timedelta(hours=1)
DEMO_POLLUTANTS = {"pm25": 36, "pm10": 57, "no2": 23}


def fixture_hourly(today, place, *, before, after):
    start = datetime.combine(today - timedelta(days=before), time(), IST)
    phase = 12 * (place["lat"] - 13)
    hourly = {"time": []} | {key: [] for key in (*WEATHER, *(AIR[key] for key in DEMO_POLLUTANTS))}
    for i in range(24 * (before + after + 1)):
        wave = sin(i / 258 + phase)
        hourly["time"].append((start + i * HOUR).isoformat(timespec="minutes"))
        parameters = (24 + 4 * wave, 66 - 10 * wave, 9 + wave, 180 + 14 * wave, 0, 1011,
                      40 + 12 * wave, 9000)
        for key, value in zip(WEATHER, parameters):
            hourly[key].append(value)
        for key, baseline in DEMO_POLLUTANTS.items():
            hourly[AIR[key]].append(max(0, baseline + 7 * wave + 12 * phase + 2 * sin(i / 43)))
    return {"hourly": hourly}


class DemoEnvironmentService(EnvironmentService):
    demo = True

    def __init__(self):
        self.directory = TemporaryDirectory(prefix="envmon-demo-")
        super().__init__(Store("", Path(self.directory.name) / "demo.sqlite3"))

    def weather(self, place):
        now = datetime.now(IST).replace(minute=0, second=0, microsecond=0)
        hourly = fixture_hourly(now.date(), place, before=0, after=0)["hourly"]
        return {"current": {"time": now.isoformat(), **{key: hourly[key][now.hour] for key in WEATHER}},
                "current_units": dict(zip(WEATHER, ("°C", "%", "km/h", "°", "mm", "hPa", "%", "m")))}

    def weather_view(self, payload):
        result = super().weather_view(payload)
        for item in result["current"].values():
            item["source"] = SOURCE
        return {**result, "source": SOURCE}

    def environment(self, place):
        now = datetime.now(IST).replace(minute=0, second=0, microsecond=0)
        report = {"generatedAt": now.isoformat(), "id": None, "coverage": {"air": {"readings": []}}, "locationModel": []}
        hourly = fixture_hourly(now.date(), place, before=1, after=0)["hourly"]
        for key in DEMO_POLLUTANTS:
            points = [{"time": int(datetime.fromisoformat(t).timestamp() * 1000), "value": v, "ref": SOURCE}
                      for t, v in zip(hourly["time"], hourly[AIR[key]])]
            report["locationModel"].append({"key": key, "points": points})
        weather = self.weather_view(self.weather(place))
        air = estimate_air(place, report, {}, weather["current"])
        for item in air["estimated"].values():
            item["source"] = SOURCE
        air["method"] = "CPCB AQI breakpoints applied to synthetic pollutant inputs."
        geo = {"airport": AIRPORT, "airportDistanceKm": round(distance(place, AIRPORT), 2), "cover": None, "infrastructure": None}
        return {"location": place, "air": air, "timestamp": stamp(), "weather": weather, "geography": geo,
                "water": water_view(None, place), "noise": self.noise_view(None, geo, place), "stations": [],
                "database": "Temporary demo SQLite", "insights": ["Test fixture. Pollution and weather values are synthetic."]}

    def train(self, place, today):
        archive = fixture_hourly(today, place, before=125, after=0)
        forecast = fixture_hourly(today, place, before=0, after=10)
        result = build_forecast(place, today, forecast, archive, archive)
        result.update(generatedAt=stamp(), weatherSource=SOURCE,
                      method="Rolling 10-day backtests on synthetic inputs. These errors and ranges describe the demo data.")
        for rows in result["recent"].values():
            for item in rows:
                item["source"] = SOURCE
        for row in result["days"]:
            for item in row["pollutants"].values():
                item["source"] = SOURCE
        for item in result["validation"].values():
            item["validationSource"] = SOURCE
        return result
