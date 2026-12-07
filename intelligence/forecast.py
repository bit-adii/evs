from collections import defaultdict
from datetime import date, datetime, timedelta
from math import cos, radians, sin, sqrt
from statistics import mean, median

import numpy as np
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import Ridge
from sklearn.metrics import r2_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .air import AQI_SOURCE, UNIT, aqi, numeric
from .sources import AIR, IST, WEATHER, WEATHER_NAMES

DAY = timedelta(days=1)
MIN_TRAINING = 60
PM = ("pm25", "pm10")


def daily_weather(payload):
    hourly = (payload or {}).get("hourly", {})
    day_rows = defaultdict(list)
    for n, time in enumerate(hourly.get("time", [])):
        data = [numeric(hourly.get(key, [])[n]) if n < len(hourly.get(key, [])) else None for key in WEATHER]
        day_rows[date.fromisoformat(time[:10])].append(data)
    result = {}
    for day, rows in day_rows.items():
        if len(rows) < 18:
            continue
        columns = [[value for value in column if value is not None] for column in zip(*rows)]
        if not all(len(column) >= 18 for column in columns[:-1]):
            continue
        vectors = [radians(value) for value in columns[3]]
        daily = list(map(mean, columns[:-1]))
        daily[3] = (np.degrees(np.arctan2(mean(map(sin, vectors)), mean(map(cos, vectors)))) + 360) % 360
        daily[4] = sum(columns[4])
        result[day] = dict(zip(WEATHER_NAMES, [*daily, mean(columns[-1]) if columns[-1] else None], strict=True))
    return result


def daily_cams(payload):
    hourly = (payload or {}).get("hourly", {})
    days = [date.fromisoformat(t[:10]) for t in hourly.get("time", [])]
    groups = {key: defaultdict(list) for key in AIR}
    for key, raw in AIR.items():
        values = [numeric(item) for item in hourly.get(raw, [])]
        for index, day in enumerate(days[:len(values)]):
            if values[index] is not None:
                groups[key][day].append((index, values[index] / 1000 if key == "co" else values[index]))
    result = {}
    for key, by_day in groups.items():
        result[key] = {}
        for day, values in by_day.items():
            if len(values) < 16:
                continue
            if key in {"o3", "co"}:
                day_hours = dict(values)
                windows = [[day_hours[i] for i in range(index - 7, index + 1) if i in day_hours] for index in day_hours]
                means = [mean(window) for window in windows if len(window) >= 6]
                if means:
                    result[key][day] = max(means)
            else:
                result[key][day] = mean(value for _, value in values)
    return result


def daily_station(payload, today):
    groups = defaultdict(dict)
    for item in (payload or {}).get("data", []):
        time = item.get("timebucket")
        number = numeric(item.get("value"))
        if not time or number is None or number < 0:
            continue
        day = datetime.fromisoformat(time.replace("Z", "+00:00")).astimezone(IST).date()
        if day < today:
            groups[day][time] = number
    return {day: mean(hours.values()) for day, hours in groups.items() if len(hours) >= 16}


def vector(day, known, weather):
    values = weather.get(day)
    if values is None or day - DAY not in known:
        return None
    recent = [known[day - DAY * n] for n in range(1, 11) if day - DAY * n in known]
    if len(recent) < 7:
        return None
    wind = radians(values["windDirection"])
    return [known[day - DAY], mean(recent[:3]), mean(recent), values["temperature"], values["humidity"],
            values["windSpeed"] * sin(wind), values["windSpeed"] * cos(wind),
            values["rain"], values["pressure"], values["cloudCover"]]


def examples(observed, weather):
    output = []
    for day, value in sorted(observed.items()):
        features = vector(day, observed, weather)
        if features is not None:
            output.append((day, features, value))
    return output


def fit(name, rows):
    models = {
        "Random forest": lambda: RandomForestRegressor(n_estimators=48, min_samples_leaf=4, random_state=21, n_jobs=1),
        "Ridge regression": lambda: make_pipeline(StandardScaler(), Ridge(alpha=10))
    }
    if name == "Persistence":
        return None
    model = models[name]()
    model.fit([row[1] for row in rows], [row[2] for row in rows])
    return model


def predict(model, features):
    return max(0., float(model.predict([features])[0])) if model is not None else features[0]


def run(model, observed, weather, start, end):
    seeded = {day: value for day, value in observed.items() if day < start}
    output = {}
    day = start
    while day <= end:
        features = vector(day, seeded, weather)
        if features is None:
            break
        value = predict(model, features)
        output[day] = seeded[day] = value
        day += DAY
    return output


def hindcast(observed, weather):
    rows = examples(observed, weather)
    if len(rows) < MIN_TRAINING + 24:
        return None
    labels = ("Persistence", "Ridge regression", "Random forest")
    final = rows[-1][0]
    windows = [final - DAY * offset for offset in (29, 19, 9)]
    results = {}
    for label in labels:
        actual, predictions = [], []
        for start in windows:
            training = [row for row in rows if row[0] < start]
            if len(training) < MIN_TRAINING:
                continue
            fold = run(fit(label, training), observed, weather, start, start + DAY * 9)
            for day, prediction in fold.items():
                if day in observed:
                    actual.append(observed[day])
                    predictions.append(prediction)
        if len(actual) < 20:
            continue
        errors = np.array(actual) - np.array(predictions)
        results[label] = {"mae": float(np.mean(np.abs(errors))),
                          "rmse": sqrt(float(np.mean(errors ** 2))),
                          "r2": float(r2_score(actual, predictions)) if min(actual) != max(actual) else None,
                          "days": len(actual), "quantiles": list(map(float, np.quantile(errors, (.1, .9))))}
    if not results:
        return None
    best = min(results, key=lambda key: results[key]["mae"])
    return {"model": fit(best, rows), "name": best, "metrics": results[best], "compared": results,
            "trainingDays": len(rows), "trainingStart": rows[0][0].isoformat()}


def build_forecast(place, today, live_weather, archive, cams, station=None,
                   station_obs=None, station_weather=None, station_cams=None, days=10):
    weather = {**daily_weather(archive), **daily_weather(live_weather)}
    historical = daily_cams(cams)
    reference_cams = daily_cams(station_cams)
    reference_weather = station_weather or {}
    station_obs = station_obs or {}
    start = today + DAY
    dates = [start + DAY * n for n in range(days)]
    rows = {day: {"date": day.isoformat(), "pollutants": {}, "aqi": None} for day in dates}
    methods = {}
    recent = {key: [] for key in AIR}
    for key in AIR:
        modeled = {day: value for day, value in historical[key].items() if day < today}
        observed = station_obs.get(key, {})
        training = {**observed} if observed else modeled
        training_weather = reference_weather if observed else weather
        result = hindcast(training, training_weather)
        if observed and not result:
            training, training_weather, observed = modeled, weather, {}
            result = hindcast(training, training_weather)
        for day, value in sorted(training.items())[-10:]:
            recent[key].append({"date": day.isoformat(), "value": round(value, 3), "unit": UNIT[key],
                 "type": "observed" if observed else "estimated",
                 "source": station["name"] + " / " + station["provider"] if observed else "CAMS"})
        if not result:
            continue
        from_day = max(training) + DAY
        transfer = bool(observed and station and station.get("distanceKm", 0) > 2)
        pairs = [value - reference_cams[key][day] for day, value in modeled.items() if day in reference_cams[key]]
        offset = float(median(pairs[-30:])) if transfer and len(pairs) >= 15 else 0.
        # Evaluate the station-trained model using target weather and apply the paired model gradient to its output.
        predictions = run(result["model"], training, weather, from_day, dates[-1])
        metrics = result["metrics"]
        methods[key] = {
            "model": result["name"], "trainingDays": result["trainingDays"], "trainingStart": result["trainingStart"],
            "validation": {name: val for name, val in metrics.items() if name != "quantiles"},
            "candidates": {name: {metric: value for metric, value in detail.items() if metric != "quantiles"}
                           for name, detail in result["compared"].items()},
            "validationSource": station["name"] + " sensor via " + station["provider"] if observed else "CAMS archived model fields",
            "reference": station if observed else None, "transfer": transfer,
            "modeledSpatialOffset": round(offset, 3) if transfer and len(pairs) >= 15 else None
        }
        lower, upper = metrics["quantiles"]
        for day in dates:
            if day not in predictions:
                continue
            value = max(0, predictions[day] + offset)
            rows[day]["pollutants"][key] = {
                "value": round(value, 3), "low": round(max(0, min(value, value + lower)), 3),
                "high": round(max(value, value + upper), 3), "unit": UNIT[key], "type": "predicted",
                "source": result["name"] + " · " + ("station observations" if observed else "CAMS model history"),
                "confidence": "low" if transfer or not observed else "moderate", "date": day.isoformat()
            }
    for day, row in rows.items():
        if day in weather:
            row["weather"] = {key: round(value, 2) if value is not None else None for key, value in weather[day].items()}
        parts = row["pollutants"]
        score = aqi({key: val["value"] for key, val in parts.items()})
        if score:
            low = aqi({key: parts[key]["low"] for key in score["subIndices"]})
            high = aqi({key: parts[key]["high"] for key in score["subIndices"]})
            score.update({"type": "predicted", "source": AQI_SOURCE, "confidence": "low",
                          "low": low["value"] if low else None, "high": high["value"] if high else None,
                          "rangeType": "component envelope", "date": day.isoformat()})
            row["aqi"] = score
    recent["aqi"] = []
    for day in sorted(weather)[-30:]:
        if today - DAY * 10 <= day < today:
            item = aqi({key: historical[key].get(day) for key in AIR})
            if item:
                recent["aqi"].append({"date": day.isoformat(), "value": item["value"], "unit": "AQI", "type": "estimated", "source": "CAMS"})
    return {"location": place, "days": list(rows.values()), "validation": methods, "recent": recent,
            "available": any(row["pollutants"] for row in rows.values()), "weatherSource": "Open-Meteo forecast",
            "method": "Rolling 10-day hindcasts select the model with the lowest MAE. Ranges use empirical 10th–90th percentile "
                      "errors at the training source. Transferred station models and CAMS-based series have low local confidence. "
                      "Daily forecast AQI uses predicted pollutant averages, including within-day maximum 8-hour ozone and CO. "
                      "Its component envelope summarizes pollutant ranges and is not a calibrated AQI prediction interval."}
