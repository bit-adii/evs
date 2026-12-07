# Hyperlocal environmental intelligence

EnvMon's public dashboard compares CPCB's published AQI for the nearest reporting station to a locality estimate based on nearby published CPCB AQIs. The first comparison is Koramangala and Yelahanka. The catalogue has 382 searchable Bengaluru localities and wards. Earlier environment, reporting and forecast APIs remain accessible through their existing endpoints.

## Run on Windows

Set up the Python environment once.

```powershell
uv venv --python 3.12 .venv
uv pip install --python .venv\Scripts\python.exe -r requirements.txt
```

If `npm.cmd run dev` is already running, keep it open and run `npm.cmd run intelligence` in a second terminal. From a stopped workspace, `npm.cmd run full` launches both services. Open [Locality intelligence](http://127.0.0.1:3000/intelligence) or the [FastAPI documentation](http://127.0.0.1:8000/docs). Use Ctrl+C to stop the servers you started.

The first comparison fetches source data and creates a local Overture map extract. The first forecast collects historical data and trains models. Later requests reuse current snapshots. Outbound HTTPS is required for fresh source data.

SQLite is the default local store. To use PostGIS, run `docker compose up -d spatial`, add `ENVMON_DATABASE_URL=postgresql://envmon:envmon-dev-local@127.0.0.1:5432/envmon` to `.env` for the example Compose credentials, and start the services again. Set `ENVMON_DB_PASSWORD` and the matching connection string to use a different local password. The migrations create locality and station records, append-only environmental snapshots, and spatial indexes in PostGIS. The background collector refreshes the pilot areas at the configured interval. Set `ENVMON_COLLECT_SECONDS=0` to disable scheduled queries.

## How each indicator is calculated

| Indicator | Calculation and evidence |
| --- | --- |
| Straight-line distance | Haversine distance between representative locality coordinates or station coordinates. Koramangala and Yelahanka are about 18.97 km apart. |
| Air pollutants | Calculate pollutant windows first. Align the end times of fresh stations, the CAMS background at the stations and the target background. Apply inverse-square distance weighting to station-minus-model differences, then add the estimated correction to the target background. Two synchronized stations also support pollutant IDW when CAMS is unavailable. |
| Air with one reference | Show a single-station residual transfer only when station, collocated CAMS and target CAMS are synchronized. Confidence is low. If the station cannot support the window, show the locality's CAMS background or missing data. Wind alignment is shown as an evidence feature. It requires cross-station validation to learn a local directional weighting relationship. |
| India AQI | Use the strongest valid pollutant sub-index, with at least three input pollutants and a particulate pollutant. Node.js and FastAPI share the same CPCB breakpoint table. Station AQI snapshots and estimated locality AQI carry separate source labels. |
| Weather | Current and 11 calendar days including today from Open-Meteo. The feature set includes temperature, relative humidity, rainfall, wind direction and speed, pressure and cloud cover. Visibility is shown when available. Historical weather is supplied by the Open-Meteo archive. |
| Green cover and built-up share | Sample ESA WorldCover 2021 v200 pixels within 2 km of the locality centre. Green cover includes mapped tree cover, shrubs, grass and mangroves. Tree cover and permanent water coverage are computed separately. These percentages describe classified land cover in 2021. |
| Roads, rail, industry and parks | Clip Overture geometries to the same 2 km area. Calculate mapped major-road and surface railway length per km², industrial land share, and the closest mapped feature. Traffic counts, emissions, construction and resident population are separate datasets. |
| Water quality | Keep measured chemistry, history and standards tied to each monitoring site. A CCME WQI uses CPCB Class B objectives when pH, dissolved oxygen, BOD and coliform have at least four common sample dates at that site. Mapped lakes are geographic features with separate measurement availability. |
| Noise | Show measured dB(A) if a station supplies it. The estimated mapped noise-source score uses the highest pilot-area percentile for road density, rail density or industrial coverage and requires geography for at least four pilot areas. The score describes mapped ground sources. Actual traffic, aircraft activity and acoustics require separate data. Airport distance is shown as context. |

The 25/70 km ground readings in the original report are station-selection cutoffs. Estimated local values in the new report carry their own source, distance, timestamp and confidence. Station spread describes disagreement between inputs. Its interpretation differs from a validated prediction interval.

## Forecast and validation

The forecast uses the next 10 complete local calendar days. It compares a persistence baseline, Ridge regression and Random Forest with rolling, chronological 10-day backtests. Each candidate uses prior pollution trends and available weather features. The model with the lowest MAE is selected independently for each pollutant. MAE, RMSE and R² are shown with the training source and sample count. Training requires at least 60 complete examples before a qualifying backtest. Pollutant ranges use the 10th and 90th percentiles of forecast errors measured during backtesting.

When eligible station history is available, EnvMon evaluates the station-trained relationship using target weather and adjusts the forecast by the median paired target–reference CAMS difference where supported. Transfer confidence is low because holdout errors come from the reference station. The public Koramangala AirGradient monitor is identified as indoor by its provider and is excluded from ambient estimates and forecasts. The Bengaluru pilot currently uses historical CAMS model fields and validates against those fields. Daily forecast AQI uses the predicted concentrations, with within-day maximum 8-hour averages for ozone and CO. The AQI envelope combines pollutant ranges and is separate from an empirically calibrated AQI prediction interval.

Static traffic, industry and vegetation layers provide comparison evidence. An independently validated correction for those features needs multiple suitable sites, sufficient history at those sites and held-out geographic validation. The pilot has insufficient licensed station coverage for that validation.

## Source access

- `GET /api/localities/{id}/cpcb-air-quality` uses the [CPCB National AQI station feed](https://airquality.cpcb.gov.in/caaqms/iit_rss_feed_with_coordinates). The reference card shows the nearest fresh published station AQI and its distance. The target card averages up to four published station AQIs within 25 km with inverse-square distance weights. Stations must report within one hour of each other and no more than six hours ago. Two stations are required for an estimate. When the official snapshot is unavailable, the API can still return raw [CPCB Data.gov.in](https://data.gov.in/resource/real-time-air-quality-index-various-locations) pollutant averages if `DATA_GOV_IN_API_KEY` is configured. Those averages are not treated as composite AQI.
- [CPCB Real time Air Quality Index](https://data.gov.in/resource/real-time-air-quality-index-various-locations) provides regulatory snapshots through India’s open-data registry. Its resource API requires registration and a key. [XKDR's CPCB archive](https://airquality.xkdr.org/) also requires a bearer key. The existing OpenAQ adapter reads licensed ground measurements after setting `OPENAQ_API_KEY`.
- [IMD API documentation](https://mausam.imd.gov.in/imd_latest/contents/api.pdf) describes official weather interfaces. The current weather endpoint required IP/domain whitelisting from the development environment. [Open-Meteo weather](https://open-meteo.com/en/docs), [weather archive](https://open-meteo.com/en/docs/historical-weather-api) and [CAMS](https://open-meteo.com/en/docs/air-quality-api) are the working sources.
- [AirGradient](https://www.airgradient.com/air-quality-api) provides licensed sensor data. The ambient pollution pipeline excludes monitors identified as indoor. [ESA WorldCover](https://esa-worldcover.org/) and [Overture Maps](https://docs.overturemaps.org/getting-data/cloud-sources/) provide land-cover and mapped infrastructure. Overture features retain source attribution to the project and its data contributors, including OpenStreetMap.
- [KSPCB Bengaluru lake reports via OpenCity](https://data.opencity.in/dataset/bengaluru-lake-monthly-water-quality-reports) are dated sampling reports. Bengaluru live water and noise measurements still need authorized regional feeds. [USGS](https://api.waterdata.usgs.gov/docs/) coverage is primarily in the United States.

## API and tests

Use `/api/localities`, `/api/localities/{id}/environment`, `/air-quality`, `/weather`, `/water-quality`, `/noise`, `/forecast?days=10` or `/environmental-insights` under the locality path. The comparison endpoint is `/api/compare?location1=koramangala&location2=yelahanka`. `/api/monitoring-stations` and `/api/map/pollution` accept `locality_id`. API v1 also retains the original dashboard routes.

Run `npm.cmd test` and `.venv\Scripts\python.exe -m unittest discover -s tests`. Live observations retain their source and timestamp, and forecast fields are separately labelled.

Set `ENVMON_DEMO_DATA=1` before starting the services to run the intelligence page with synthetic pollution and weather inputs. The page displays a demo banner and its API responses carry the `X-EnvMon-Data-Mode: synthetic-demo` header. Synthetic forecasts run the same training and backtesting pipeline and use a temporary SQLite store. The original monitoring page continues to use its normal providers.
