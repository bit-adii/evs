import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

DATA = ROOT / "data"
MONITOR_URL = os.getenv("ENVMON_MONITOR_URL", "http://127.0.0.1:3000").rstrip("/")
DATABASE_URL = os.getenv("ENVMON_DATABASE_URL", "").strip()
COLLECT_SECONDS = int(os.getenv("ENVMON_COLLECT_SECONDS", "10800"))
DEMO_DATA = os.getenv("ENVMON_DEMO_DATA") == "1"
DATA_GOV_IN_API_KEY = os.getenv("DATA_GOV_IN_API_KEY", "").strip()
PILOT = ("koramangala", "yelahanka", "indiranagar", "whitefield", "electronic-city", "hebbal", "jayanagar")
