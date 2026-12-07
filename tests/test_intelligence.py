import math
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from fastapi.testclient import TestClient

from intelligence.air import aqi, estimate_air
from intelligence.api import create_app
from intelligence.demo import DemoEnvironmentService
from intelligence.forecast import DAY, hindcast, run
from intelligence.geo import distance
from intelligence.service import EnvironmentService, water_index
from intelligence.store import Store

HOUR = 3_600_000


class IntelligenceTests(TestCase):
    def test_cpcb_route_uses_published_aqi_and_inverse_square_weights(self):
        with TemporaryDirectory() as path:
            engine = EnvironmentService(Store("", Path(path) / "cpcb.sqlite"))
            place = engine.places["koramangala"]
            recent = datetime.now(timezone.utc)
            rows = [
                {"stationName": "Near station", "latitude": place["lat"] + .01, "longitude": place["lon"],
                 "lastUpdate": recent.isoformat(), "airQualityIndexValue": "120"},
                {"stationName": "Far station", "latitude": place["lat"] + .02, "longitude": place["lon"],
                 "lastUpdate": recent.isoformat(), "airQualityIndexValue": "200"},
                {"stationName": "Stale station", "latitude": place["lat"], "longitude": place["lon"],
                 "lastUpdate": (recent - timedelta(days=1)).isoformat(), "airQualityIndexValue": "160"},
                {"stationName": "No official AQI", "latitude": place["lat"], "longitude": place["lon"],
                 "lastUpdate": recent.isoformat(), "pollutants": [{"avg": "160"}]},
            ]
            with TestClient(create_app(engine, scheduled=False)) as client, patch(
                "intelligence.api.published_stations", return_value=rows
            ) as upstream:
                url = "/api/localities/koramangala/cpcb-air-quality"
                result = client.get(url)
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.json()["publishedAqi"]["value"], 120)
                self.assertEqual(result.json()["estimatedAqi"]["value"], 136)
                self.assertEqual(result.json()["estimatedAqi"]["stations"][0]["weight"], 0.8)
                client.get(url)
                upstream.assert_called_once()
                self.assertEqual(client.get("/api/localities/koramangala/google-air-quality").status_code, 404)

    def test_demo_api_labels_synthetic_data(self):
        engine = DemoEnvironmentService()
        self.addCleanup(engine.directory.cleanup)
        with TestClient(create_app(engine, scheduled=False)) as client:
            summary = client.get("/api/localities")
            self.assertEqual(summary.headers["X-EnvMon-Data-Mode"], "synthetic-demo")
            self.assertEqual(summary.json()["dataMode"], "synthetic-demo")
            response = client.get("/api/localities/yelahanka/air-quality")
            self.assertEqual(response.json()["estimated"]["pm25"]["source"], "Synthetic development data")
            self.assertEqual(response.json()["observed"], {})
            forecast = client.get("/api/localities/yelahanka/forecast").json()
            self.assertEqual(len(forecast["days"]), 10)
            self.assertTrue(all(day["aqi"] for day in forecast["days"]))
            self.assertEqual(forecast["validation"]["pm25"]["validationSource"], "Synthetic development data")

    def test_distance_and_pollutant_residual_idw(self):
        location = {"id": "target", "lat": 13.10073, "lon": 77.59632}
        station_a = {"provider": "Test", "id": "a", "name": "A", "lat": 12.93204, "lon": 77.6227}
        station_b = {"provider": "Test", "id": "b", "name": "B", "lat": 13.05, "lon": 77.56511}
        self.assertAlmostEqual(distance(location, station_a), 18.97, places=2)
        first = datetime(2026, 12, 5, 10, tzinfo=timezone.utc)
        now = int(first.timestamp() * 1000)

        def line(value, station=None):
            return {"key": "pm25", "station": station, "points": [
                {"value": value, "time": now - i * HOUR, "ref": "test-fixture"}
                for i in range(24)
            ]}

        report = {"generatedAt": first.isoformat(), "id": "fixture", "coverage": {"air": {"readings": []}},
                  "spatialAir": [line(70, station_a), line(50, station_b)], "locationModel": [line(35)]}
        pair = {name: {"pm25": {"value": val, "time": now}} for name, val in [("Test:a", 40), ("Test:b", 40)]}
        result = estimate_air(location, report, pair, {"windDirection": {"value": 180}})["estimated"]["pm25"]
        weight_a, weight_b = 1 / distance(location, station_a) ** 2, 1 / distance(location, station_b) ** 2
        self.assertAlmostEqual(result["value"], 35 + (30 * weight_a + 10 * weight_b) / (weight_a + weight_b), 3)
        self.assertEqual(result["type"], "estimated")
        self.assertEqual(len(result["stations"]), 2)
        provisional = estimate_air(location, report, {"Test:a": pair["Test:a"]}, {})["estimated"]["pm25"]
        self.assertEqual(provisional["value"], 65)
        self.assertEqual(provisional["confidence"], "low")
        self.assertNotEqual(provisional["value"], 70)
        self.assertIsNone(aqi({"pm25": 35, "pm10": 60}))
        self.assertEqual(aqi({"pm25": 45, "pm10": 50, "no2": 40})["dominant"], "pm25")

    def test_time_backtest_and_recursive_prediction(self):
        start = date(2026, 4, 1)
        observations = {start + DAY * n: 34 + 7 * math.sin(n / 8) for n in range(145)}
        weather = {start + DAY * n: {"temperature": 24 + 2 * math.sin(n / 8), "humidity": 60, "rain": 1, "windSpeed": 7,
                                     "windDirection": 90, "pressure": 1010, "cloudCover": 40} for n in range(156)}
        outcome = hindcast(observations, weather)
        self.assertGreaterEqual(outcome["metrics"]["days"], 20)
        self.assertEqual(len(outcome["compared"]), 3)
        test_period = run(outcome["model"], observations, weather, start + DAY * 145, start + DAY * 154)
        self.assertEqual(len(test_period), 10)
        self.assertTrue(all(value >= 0 for value in test_period.values()))
        self.assertIsNone(hindcast(dict(list(observations.items())[:12]), weather))

    def test_water_index_requires_shared_dates(self):
        start = datetime(2026, 5, 1, tzinfo=timezone.utc)
        history = {key: [{"value": value, "timestamp": (start + timedelta(days=n)).isoformat()} for n in range(4)]
                   for key, value in {"ph": 7, "oxygen": 6, "bod": 2, "coliform": 100}.items()}
        self.assertEqual(water_index(history)["value"], 100)
        history["oxygen"][0]["value"] = 3
        self.assertLess(water_index(history)["value"], 100)
        history["bod"].pop()
        self.assertIsNone(water_index(history))

    def test_append_only_store_retains_a_revision(self):
        with TemporaryDirectory() as path:
            storage = Store(url="", sqlite_path=Path(path) / "test.sqlite")
            storage.init([{"id": "test", "name": "Test", "lat": 13.0, "lon": 77.6}])
            for value in (12, 15, 15):
                storage.add("weather", "test", "test-source", {"value": value}, observed_at="2026-12-01T00:00:00+00:00")
            self.assertEqual(storage.get("weather", "test"), {"value": 15})
            with storage.connection() as conn:
                rows = conn.execute("SELECT payload FROM environmental_record ORDER BY fetched_at").fetchall()
            self.assertEqual(rows, [('{"value":12}',), ('{"value":15}',)])

    def test_all_intelligence_http_routes(self):
        with TemporaryDirectory() as path:
            store = Store("", Path(path) / "api.sqlite")
            engine = EnvironmentService(store)
            engine.environment = lambda place: {
                "location": place, "air": {"aqi": None, "estimated": {}}, "water": {"sites": []},
                "weather": {"available": False}, "noise": {"observations": []}, "stations": [],
                "geography": {"cover": None, "airport": {"name": "Test marker"}}, "insights": ["Test fixture."],
                "timestamp": "2026-12-06T00:00:00Z"
            }
            engine.forecast = lambda place, days=10: {"location": place, "days": [{} for _ in range(days)]}
            engine.weather = lambda _: None
            with TestClient(create_app(engine, scheduled=False)) as client:
                for path in ("/api/intelligence/health", "/api/localities", "/api/localities/yelahanka/environment",
                             "/api/localities/yelahanka/air-quality", "/api/localities/yelahanka/weather",
                             "/api/localities/yelahanka/water-quality", "/api/localities/yelahanka/noise",
                             "/api/localities/yelahanka/environmental-insights", "/api/monitoring-stations",
                             "/api/map/pollution", "/api/compare", "/api/localities/yelahanka/forecast"):
                    with self.subTest(path=path):
                        self.assertEqual(client.get(path).status_code, 200)
                self.assertEqual(client.get("/api/localities/unknown/environment").status_code, 404)
                self.assertEqual(client.get("/api/localities/yelahanka/forecast?days=11").status_code, 422)
                self.assertEqual(len(client.get("/api/localities/yelahanka/forecast?days=3").json()["days"]), 3)
                self.assertAlmostEqual(client.get("/api/compare").json()["distanceKm"], 18.97, 2)
