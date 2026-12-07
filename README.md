# EnvMon

EnvMon monitors environmental conditions around a selected Bengaluru neighbourhood or ward. It combines live air, water and ambient noise observations with an interactive station map, trend charts, benchmark comparisons, and a downloadable PDF report. Every measurement and calculation in a report links to its upstream fetch records.

## Run locally

Install Node.js 22 or newer. Open a terminal in the project folder and run:

```powershell
npm.cmd start
```

Open [EnvMon](http://127.0.0.1:3000). On macOS or Linux, use `npm start`. The application uses built-in Node.js and browser APIs, so it starts without installing packages. Internet access is required for live readings and basemap tiles. The area directory and name search work locally.

To enable OpenAQ ground measurements, create a key through [OpenAQ](https://explore.openaq.org/register), then copy `.env.example` to `.env` and set `OPENAQ_API_KEY`. The app keeps credentials on the server. An optional `USGS_API_KEY` raises the USGS request allowance. Restart the app after changing its settings.

## Monitor an area

Use [Locality intelligence](http://127.0.0.1:3000/intelligence) for weather, spatial estimates, maps and forecasts. The Python service starts alongside the dashboard with `npm.cmd run full` after setup. See the [intelligence setup and methodology](docs/intelligence.md).

The dashboard opens in **Indiranagar**. Choose **Change area** to search Bengaluru neighbourhoods and wards, or select a popular area such as [Whitefield](http://127.0.0.1:3000/?area=whitefield), [Koramangala](http://127.0.0.1:3000/?area=koramangala) or [Jayanagar](http://127.0.0.1:3000/?area=jayanagar). A named area uses its representative coordinates. To monitor a specific point, use **Pick a point** on the station map, enter coordinates, or choose **Use my location** to use GPS. The picker covers the mapped Bengaluru boundary and the area around the Electronic City reference point.

Area selection changes the coordinates used for station discovery and CAMS lookup. Nearby neighbourhoods may share a station or a CAMS grid cell, so readings can match. Bengaluru water and noise readings require regional station feeds where available.

Live coverage varies with time, location, provider availability, measurement units and station freshness. **AQI calculation** opens the pollutant sub-indices with the averaging windows, sample counts and source requests. **Readings** opens each parameter's source, distance, age and missing-data reason. **Trace** filters the fetch log to the upstream requests used by that result. Choose a water profile under **Compliance → Water**. **Export PDF** downloads the current snapshot with the selected profile and its source evidence.

## Stack and data flow

- **Frontend** uses HTML, CSS, browser JavaScript, Canvas charts, and a pannable OpenStreetMap basemap. When tiles fail, location and station markers remain available.
- **Area directory** combines representative points calculated from Greater Bengaluru ward polygons with named GeoNames neighbourhoods. Bengaluru boundary checks use OpenStreetMap relation 7902476.
- **Backend** uses Node.js with a JSON API. It runs station discovery and model lookup, normalizes observations, evaluates coverage and comparison rules, and generates the PDF.
- **Storage** uses a 90-second in-memory report cache, PDF snapshots retained for up to one hour, and upstream request records appended to `data/fetch-log.jsonl`. Refresh bypasses the short cache. The local audit file can contain queried coordinates and station identifiers. Credentials are omitted.
- **Air** uses [OpenAQ v3](https://docs.openaq.org/resources/locations) and licensed [AirGradient](https://www.airgradient.com/air-quality-api) outdoor PM₂.₅ and PM₁₀ observations near Bengaluru. The coordinate API also supports [Luchtmeetnet](https://api-docs.luchtmeetnet.nl/) for a subset of stations in the Amsterdam area. [Open-Meteo CAMS](https://open-meteo.com/en/docs/air-quality-api) supplies model estimates at the selected location and at stations used for validation. AirGradient records retain owner attribution and the sensor's reuse licence. The latest sensor sample is shown separately from its completed hourly readings.
- **Water** uses the [USGS Water Data OGC API](https://api.waterdata.usgs.gov/docs/ogcapi/migration/) for continuous water-quality observations, plus an optional regional station feed. USGS primarily covers the United States.
- **Noise** uses [Dublin City Council's Sonitus API](https://data.smartdublin.ie/dataset/sonitus) around Dublin, plus an optional regional station feed. EnvMon obtains the shared read-only access settings published by Smart Dublin. `DUBLIN_NOISE_USERNAME` and `DUBLIN_NOISE_PASSWORD` can override those settings. Credentials are redacted from request logs.

## Coverage and comparisons

| Domain | Nearby station | Farthest station checked | Freshness |
| --- | ---: | ---: | ---: |
| Air | 25 km | 70 km | 6 hours |
| Water | 25 km | 85 km | 24 hours |
| Noise | 5 km | 20 km | 24 hours |

EnvMon picks the nearest usable station it found for each parameter. A station beyond the nearby radius is marked **Ground-far**. When an air parameter has no fresh compatible station observation, EnvMon can use a recent CAMS estimate. Otherwise it shows **No data** with the reason. Search and request limits bound the candidate set. The AQI badge describes the source of the AQI itself. The same report can show measured particles and a separately calculated model AQI when the ground station has fewer than three usable pollutants.

- **Air** compares short-term averages with [India NAAQS](https://www.pib.gov.in/newsite/erelcontent.aspx?lang=2&reg=48&relid=54189) and [WHO 2021](https://www.who.int/news-room/questions-and-answers/item/who-global-air-quality-guidelines). The generic averages require at least 18 of 24 hours or 6 of 8 hours. The WHO ozone comparison uses the highest valid rolling eight-hour mean in a 24-hour period and requires at least 18 valid windows. Annual and seasonal standards are outside the recent-data window.
- **India AQI** interpolates the published [CPCB breakpoints](https://www.pib.gov.in/newsite/PrintRelease.aspx?lang=2&reg=48&relid=110654) and uses the largest sub-index as the score. A result requires at least three pollutants, including PM₂.₅ or PM₁₀, at one station or one CAMS grid point. Each pollutant needs at least 16 of the preceding 24 hourly values. CO and ozone also need at least 6 of the last 8 hours, with a one-hour ozone concentration used for the two highest bands. Severe-band scores extend the previous band slope and are capped at 500. A model AQI is labelled as an estimate.
- **Water** checks [CPCB Designated Best Use classes A–E](https://cpcb.nic.in/NGTMC/T_1_d.pdf#page=8) and selected [BIS IS 10500](https://consumerhelpline.gov.in/bis/IS10500-2012.pdf) acceptable criteria using the same assessment station. The profile selector filters the displayed criteria and the downloaded report. A class meets the displayed criteria only when all of its required observations are available and in range. These comparisons cannot certify potability. NTU and FNU are kept separate.
- **Noise** checks ambient Leq against the [Noise Pollution (Regulation and Control) Rules, 2000](https://hspcb.gov.in/uploads/laws/Noise_Rules.pdf). A valid station period covers the complete local day (06:00–22:00) or night (22:00–06:00). The Dublin adapter energy-averages complete hourly Leq intervals within those periods. Indian limits are used as benchmarks outside India.
- **Quality** shows bias (model minus ground), mean absolute error and root mean squared error when at least three hours pair at the station. It flags repeated values or spikes relative to recent history as possible anomalies. Provisional values and gas conversions are labelled.

## Add an authorized regional feed

Set `WATER_FEED_URL` or `NOISE_FEED_URL` to an HTTPS endpoint you have access to. An optional matching `*_FEED_TOKEN` is sent as a Bearer token. The app issues a GET with `lat`, `lon`, `radius_km` and an ISO 8601 `since` timestamp.

The endpoint returns an object containing a `stations` array. Each station supplies `id`, `name`, `lat`, `lon` and `readings`. A reading includes `key`, numeric `value`, `unit`, and offset-aware ISO 8601 `time`. An optional `quality` string can carry the provider's confidence label. Values marked `invalid` or `rejected` are skipped.

Water keys are `ph`, `oxygen`, `temperature`, `conductivity`, `turbidity`, `turbidityFnu`, `bod`, `coliform`, `eColi`, `ammoniaN`, `sar`, `boron` and `tds`. Feed criteria require compatible observation methods, including BOD measured for five days at 20 °C and conductivity normalized to 25 °C. Noise uses `laeq` in `dB(A)` and a station `timezone` such as `Asia/Kolkata`. Supply the offset-aware interval `start` and end `time` for a complete day or night Leq benchmark. Shorter readings can appear in the trend chart.

## Verification

```powershell
npm.cmd test
npm.cmd run check:live
```

The automated tests cover area resolution, distinct station-query coordinates, licensed ground sources, sensor history, distance and freshness selection, benchmark calculations, and water-profile PDF export. The live check queries Indiranagar, Whitefield, Yelahanka and Koramangala, verifies each PDF and checks that displayed values trace to logged upstream requests. It requires outbound HTTPS and a local test-server connection. Run `npm.cmd run check:live -- --providers` to also test ground AQI in Amsterdam, USGS water in New York, ground noise in Dublin, and sparse station coverage at Point Nemo through the coordinate API.

For the project review, open [Koramangala](http://127.0.0.1:3000/?area=koramangala), choose **Readings**, and inspect the PM₂.₅ and PM₁₀ evidence when the sensor is fresh. Expand **AQI calculation** to see which source produced the index. The water and noise cards show Bengaluru’s coverage gaps when live regional feeds are unavailable.

### Local map data

- Ward names and geometry come from the Greater Bengaluru Authority via OpenCity and [Neighbourhoods of the Future](https://github.com/urbanmorph/notf/blob/main/website/public/assets/data/boundaries/bengaluru-wards.geojson). EnvMon derived in-ward reference points from the source polygons and retained their names, including Kannada search aliases where available. The adapted NOTF catalogue data is provided under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/).
- Selected neighbourhood points came from [GeoNames](https://www.geonames.org/export/) via Open-Meteo's geocoding API. The catalogue records the GeoNames IDs for attribution under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- The local boundary is derived from [OpenStreetMap relation 7902476](https://www.openstreetmap.org/relation/7902476). The catalogue records the OpenStreetMap IDs for a few additional reference points. © OpenStreetMap contributors, under the [Open Database License](https://www.openstreetmap.org/copyright).

The map is attributed to OpenStreetMap contributors. The decorative landscape in `public/banner.webp` was created with built-in ImageGen using the following prompt.

> Create a wide 3:1 photographic website banner for EnvMon, a clean environmental monitoring dashboard. Editorial aerial photograph of an expansive real-looking south Indian tropical landscape, a curving deep emerald river with lush moss-green rainforest and pale teal mist, rolling tree canopy seen from a high drone. Keep the visual focus on the far right half where the river bends; the left two thirds fades naturally into very dark pine green shadows, with room for white UI text. Cinematic humid atmosphere, rich forest greens, fine photographic detail, restrained contrast, contemporary editorial environmental photography. Edge-to-edge image only, no letters, typography, logos, map pins, or graphic overlays.
