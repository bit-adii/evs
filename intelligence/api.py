import logging
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from threading import Event, Lock, Thread
from typing import Annotated

from fastapi import FastAPI, HTTPException, Query

from .config import COLLECT_SECONDS, DATA_GOV_IN_API_KEY, DEMO_DATA, PILOT
from .cpcb import OFFICIAL_SOURCE, SOURCE as CPCB_SOURCE, bengaluru_records, government_aqi, nearest_station, published_stations
from .geo import distance
from .service import EnvironmentService, difference
from .sources import SourceError

LOG = logging.getLogger("envmon.collector")


def create_app(engine=None, scheduled=True):
    if engine is None and DEMO_DATA:
        from .demo import DemoEnvironmentService
        engine = DemoEnvironmentService()
        scheduled = False
    svc = engine or EnvironmentService()
    demo = getattr(svc, "demo", False)
    cpcb_lock = Lock()

    def collect(stop):
        while not stop.wait(25):
            for id_ in PILOT:
                if stop.is_set():
                    return
                try:
                    svc.environment(svc.places[id_])
                    if id_ in ("koramangala", "yelahanka"):
                        svc.forecast(svc.places[id_])
                except Exception:
                    LOG.exception("Scheduled collection failed for %s", id_)
            if stop.wait(max(60, COLLECT_SECONDS - 25)):
                return

    @asynccontextmanager
    async def lifespan(app):
        svc.startup()
        stop = Event()
        worker = None
        if scheduled and COLLECT_SECONDS > 0:
            worker = Thread(target=collect, args=(stop,), name="envmon-collector", daemon=True)
            worker.start()
        yield
        stop.set()

    app = FastAPI(title="EnvMon Hyperlocal Intelligence", version="1.0.0", lifespan=lifespan)

    if demo:
        @app.middleware("http")
        async def label_demo(request, call_next):
            response = await call_next(request)
            response.headers["X-EnvMon-Data-Mode"] = "synthetic-demo"
            return response

    def locality(id_):
        if id_ not in svc.places:
            raise HTTPException(status_code=404, detail="Bengaluru locality not found.")
        return svc.places[id_]

    @app.get("/api/intelligence/health")
    def health():
        return {"status": "ok", "database": svc.store.backend}

    @app.get("/api/localities")
    def directory(q: str = ""):
        term = "".join(char for char in q.casefold() if char.isalnum())
        return {"dataMode": "synthetic-demo" if demo else "live",
                "cpcbAvailable": not demo,
                "localities": [item for item in svc.order
                               if term in "".join(char for char in item["name"].casefold() if char.isalnum())]}

    @app.get("/api/localities/{id}/environment")
    def environment(id: str):
        return svc.environment(locality(id))

    @app.get("/api/localities/{id}/air-quality")
    def air_quality(id: str):
        return environment(id)["air"]

    @app.get("/api/localities/{id}/cpcb-air-quality")
    def cpcb_air_quality(id: str):
        place = locality(id)
        if demo:
            raise HTTPException(status_code=503, detail="Government AQI is disabled in demo mode.")
        rows = []
        with cpcb_lock:
            stations = svc.store.get("cpcb-aqi", "bengaluru", 300)
            if stations is None:
                try:
                    stations = published_stations()
                    svc.store.add("cpcb-aqi", "bengaluru", OFFICIAL_SOURCE, stations)
                except SourceError:
                    stations = []
            if DATA_GOV_IN_API_KEY and not stations:
                rows = svc.store.get("cpcb-pollutants", "bengaluru", 300)
                if rows is None:
                    try:
                        rows = bengaluru_records(DATA_GOV_IN_API_KEY)
                        svc.store.add("cpcb-pollutants", "bengaluru", CPCB_SOURCE, rows)
                    except SourceError:
                        rows = []
        return {"location": place, "nearestStation": nearest_station(place, rows), **government_aqi(place, stations)}

    @app.get("/api/localities/{id}/weather")
    def locality_weather(id: str):
        place = locality(id)
        return svc.weather_view(svc.weather(place))

    @app.get("/api/localities/{id}/water-quality")
    def water_quality(id: str):
        return environment(id)["water"]

    @app.get("/api/localities/{id}/noise")
    def noise(id: str):
        return environment(id)["noise"]

    @app.get("/api/localities/{id}/environmental-insights")
    def locality_insights(id: str):
        current = environment(id)
        return {"location": current["location"], "timestamp": current["timestamp"], "insights": current["insights"]}

    @app.get("/api/localities/{id}/forecast")
    def forecast(id: str, days: Annotated[int, Query(ge=1, le=10)] = 10):
        return svc.forecast(locality(id), days)

    @app.get("/api/compare")
    def compare(location1: str = "koramangala", location2: str = "yelahanka", include_forecast: bool = True):
        a, b = locality(location1), locality(location2)
        with ThreadPoolExecutor(max_workers=4) as pool:
            env_a, env_b = pool.submit(svc.environment, a), pool.submit(svc.environment, b)
            prediction_a = pool.submit(svc.forecast, a) if include_forecast else None
            prediction_b = pool.submit(svc.forecast, b) if include_forecast else None
            first, second = env_a.result(), env_b.result()
            return {"distanceKm": round(distance(a, b), 2), "first": first, "second": second,
                    "differences": difference(first, second),
                    "forecasts": [prediction_a.result(), prediction_b.result()] if include_forecast else []}

    @app.get("/api/monitoring-stations")
    def monitoring_stations(locality_id: str = "koramangala"):
        result = environment(locality_id)
        return {"location": result["location"], "timestamp": result["timestamp"], "stations": result["stations"]}

    @app.get("/api/map/pollution")
    def pollution_map(locality_id: str = "koramangala"):
        result = environment(locality_id)
        geo = result["geography"].get("infrastructure") or {}
        return {"location": result["location"], "timestamp": result["timestamp"],
                "markers": [*result["stations"], *geo.get("markers", []), result["geography"]["airport"]],
                "overlays": geo.get("overlays", []), "estimate": result["air"].get("aqi"),
                "coverage": "Calculated at the selected locality point."}

    return app


app = create_app()
