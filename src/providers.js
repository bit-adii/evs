import { randomUUID } from 'node:crypto';
import { bbox, coordinates, distance, HOUR, latest, PARAMETERS, point, readingSeries, timestamp } from './data.js';

const OPENAQ = 'https://api.openaq.org/v3';
const METEO = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const USGS = 'https://api.waterdata.usgs.gov/ogcapi/v1/collections';
export const AIR_RANGE = { near: 25, far: 70, age: 6 * HOUR };
export const WATER_RANGE = { near: 25, far: 85, age: 24 * HOUR };
export const NOISE_RANGE = { near: 5, far: 20, age: 24 * HOUR };
export const AIR_KEYS = Object.keys(PARAMETERS).slice(0, 12);
const meteoKeys = {
  pm25: 'pm2_5', pm10: 'pm10', no2: 'nitrogen_dioxide', so2: 'sulphur_dioxide',
  o3: 'ozone', co: 'carbon_monoxide', nh3: 'ammonia'
};
const waterCodes = {
  '00010': 'temperature', '00300': 'oxygen', '00400': 'ph', '00095': 'conductivity',
  '63680': 'turbidityFnu', '00076': 'turbidity', '70300': 'tds'
};
const unique = items => [...new Set(items)];

export function requester(fetcher = fetch) {
  const logs = [];
  async function get(provider, base, query = {}, headers = {}, options = {}) {
    const url = new URL(base);
    for (const [key, value] of Object.entries({ ...query, ...options.secretQuery })) url.searchParams.set(key, value);
    const ref = randomUUID();
    const start = Date.now();
    const pathname = provider.endsWith('station feed') ? url.origin : url.origin + url.pathname;
    const method = options.method ?? 'GET';
    const detail = { id: ref, provider, method, endpoint: pathname, request: query, at: new Date(start).toISOString() };
    try {
      const response = await fetcher(url, { method,
        headers: { accept: options.text ? 'text/plain' : 'application/json', ...headers },
        signal: AbortSignal.timeout(8500), redirect: 'error' });
      detail.status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        detail.outcome = 'HTTP ' + response.status;
        return { ref, data: null, error: detail.outcome };
      }
      const data = options.text ? await response.text() : await response.json();
      if (data?.error && typeof data.error === 'string') {
        detail.outcome = 'Upstream rejected the request';
        return { ref, data: null, error: detail.outcome };
      }
      detail.outcome = 'OK';
      return { ref, data };
    } catch (error) {
      detail.outcome = ['TimeoutError', 'AbortError'].includes(error.name) ? 'Timed out'
        : detail.status ? 'Invalid response' : 'Network unavailable';
      return { ref, data: null, error: detail.outcome };
    } finally {
      logs.push({ ...detail, ms: Date.now() - start });
    }
  }
  return { logs, get };
}

export function makeStation(id, name, domain, loc, origin, provider) {
  return { id: String(id), name: String(name || id).slice(0, 180), domain, ...loc, provider, km: distance(loc, origin) };
}

export async function openAq(get, origin, now, env) {
  const provider = 'OpenAQ';
  const token = env.OPENAQ_API_KEY?.trim();
  if (!token) return { series: [], stations: [], reason: 'OpenAQ ground readings require a server API key.' };
  const headers = { 'X-API-Key': token };
  const pages = await Promise.all(bbox(origin, AIR_RANGE.far).map(async box => {
    const rows = [];
    for (let page = 1; page <= 3; page++) {
      const result = await get(provider, OPENAQ + '/locations', { bbox: box, limit: 1000, page }, headers);
      if (!Array.isArray(result.data?.results)) return { rows, error: result.error ?? 'Invalid station response' };
      rows.push(...result.data.results.filter(Boolean).map(row => ({ row, ref: result.ref })));
      if (result.data.results.length < 1000) return { rows };
    }
    return { rows, error: 'Station discovery reached its page limit' };
  }));
  const locations = new Map();
  for (const { row, ref } of pages.flatMap(page => page.rows)) {
    const loc = coordinates(row.coordinates?.latitude, row.coordinates?.longitude);
    if (!loc || row.isMobile || !row.id) continue;
    const station = makeStation(row.id, row.name, 'air', loc, origin, provider);
    if (station.km <= AIR_RANGE.far) locations.set(station.id, { station, row, ref });
  }
  const ordered = [...locations.values()].sort((a, b) => a.station.km - b.station.km);
  const specs = AIR_KEYS.flatMap(key => ordered.flatMap(({ row, station, ref }) => {
    const sensors = Array.isArray(row.sensors) ? row.sensors : [];
    return sensors.filter(sensor => {
      const seen = timestamp(sensor?.datetimeLast?.utc ?? row.datetimeLast?.utc);
      return sensor?.id && typeof sensor.parameter?.name === 'string' && sensor.parameter.name.toLowerCase() === key
        && (seen === null || seen >= now - AIR_RANGE.age - HOUR);
    }).map(sensor => ({ key, station, ref, sensor }));
  }).slice(0, 4));
  const series = [];
  let failures = 0;
  for (let offset = 0; offset < specs.length; offset += 12) {
    await Promise.all(specs.slice(offset, offset + 12).map(async ({ key, station, ref, sensor }) => {
      const result = await get(provider, OPENAQ + '/sensors/' + encodeURIComponent(sensor.id) + '/hours', {
        datetime_from: new Date(now - 73 * HOUR).toISOString(),
        datetime_to: new Date(now).toISOString(), limit: 100
      }, headers);
      if (!Array.isArray(result.data?.results)) { failures++; return; }
      const points = result.data.results.map(row => {
        if (!row || row.coverage?.observedCount === 0) return null;
        return point(key, row.value, row.parameter?.units ?? sensor.parameter?.units,
          timestamp(row.period?.datetimeTo?.utc), result.ref, [],
          { compareTime: timestamp(row.period?.datetimeFrom?.utc) });
      });
      series.push(readingSeries(key, provider, station, points, now, ref));
    }));
  }
  const error = pages.find(page => page.error)?.error;
  const reason = error ? 'OpenAQ station search: ' + error + '.'
    : failures ? 'Some OpenAQ sensor requests failed or returned no usable data.'
    : ordered.length ? 'No fresh, compatible ground reading for this pollutant among the checked OpenAQ sensors.'
    : 'No OpenAQ stations found within ' + AIR_RANGE.far + ' km.';
  return { series, stations: ordered.slice(0, 40).map(item => item.station), reason };
}

export async function openMeteo(get, locations, now) {
  const provider = 'Open-Meteo / CAMS';
  const output = new Map();
  if (!locations.length) return { output };
  // CAMS ammonia is regional and generally unavailable outside Europe.
  const result = await get(provider, METEO, {
    latitude: locations.map(location => location.lat.toFixed(4)).join(','),
    longitude: locations.map(location => location.lon.toFixed(4)).join(','),
    hourly: Object.values(meteoKeys).join(','), past_days: 4, forecast_days: 1, timezone: 'GMT'
  });
  if (!result.data) return { output, reason: 'Open-Meteo request failed: ' + result.error + '.' };
  const responses = Array.isArray(result.data) ? result.data : [result.data];
  locations.forEach((location, index) => {
    const item = responses[index];
    if (!Array.isArray(item?.hourly?.time)) return;
    const grid = coordinates(item.latitude, item.longitude);
    const station = grid && makeStation('cams-' + (location.id ?? 'location'), 'CAMS model grid point', 'air', grid, location, provider);
    const series = Object.entries(meteoKeys).flatMap(([key, field]) => {
      if (!Array.isArray(item.hourly[field])) return [];
      const points = item.hourly.time.map((time, n) => typeof time === 'string'
        ? point(key, item.hourly[field][n], item.hourly_units?.[field], timestamp(time.endsWith('Z') ? time : time + 'Z'),
          result.ref, ['Model estimate']) : null);
      return [readingSeries(key, provider, station, points, now, result.ref)];
    });
    output.set(location.id ?? 'location', series);
  });
  return { output, reason: 'Open-Meteo supplied no recent, compatible estimate for this pollutant.' };
}

function usgsKey(row) { return waterCodes[row?.properties?.parameter_code]; }

export async function usgs(get, origin, now, env) {
  const provider = 'USGS Water Data';
  const headers = env.USGS_API_KEY?.trim() ? { 'X-Api-Key': env.USGS_API_KEY.trim() } : {};
  const pages = await Promise.all(bbox(origin, WATER_RANGE.far).map(box => get(provider, USGS + '/latest-continuous/items', {
    bbox: box, limit: 1000, f: 'json',
    filter: "parameter_code IN ('" + Object.keys(waterCodes).join("','") + "')",
    'filter-lang': 'cql2-text'
  }, headers)));
  const candidates = new Map();
  const stations = new Map();
  for (const page of pages) {
    if (!Array.isArray(page.data?.features)) continue;
    for (const row of page.data.features) {
      const key = usgsKey(row);
      if (!key) continue;
      const p = row.properties;
      const loc = coordinates(row.geometry?.coordinates?.[1], row.geometry?.coordinates?.[0]);
      if (!key || !loc || !p.monitoring_location_id || !p.time_series_id) continue;
      const station = makeStation(p.monitoring_location_id, p.monitoring_location_name, 'water', loc, origin, provider);
      if (station.km > WATER_RANGE.far) continue;
      stations.set(station.id, station);
      const flags = [p.approval_status, p.qualifier].filter(Boolean);
      const sample = point(key, p.value, p.unit_of_measure, timestamp(p.time), page.ref, flags);
      if (!sample || sample.time > now || sample.time < now - WATER_RANGE.age) continue;
      candidates.set(p.time_series_id, { key, station, sample, ref: page.ref });
    }
  }
  const selected = [...candidates].sort((a, b) => a[1].station.km - b[1].station.km || b[1].sample.time - a[1].sample.time);
  // Keep enough stations for nearest-per-parameter display and same-station class checks.
  const stationIds = unique(selected.map(([, item]) => item.station.id)).slice(0, 10);
  const retained = selected.filter(([, item]) => stationIds.includes(item.station.id));
  const knownKeys = new Set(retained.map(([, item]) => item.key));
  for (const entry of selected) {
    if (!knownKeys.has(entry[1].key)) { retained.push(entry); knownKeys.add(entry[1].key); }
  }
  const history = new Map();
  const nearestPerKey = unique(retained.map(([, item]) => item.key)).map(key => retained.find(([, item]) => item.key === key));
  const namedStations = unique([...nearestPerKey.map(([, item]) => item.station.id), ...stationIds.slice(0, 3)]);
  await Promise.all([
    ...nearestPerKey.map(async ([id, item]) => {
      const result = await get(provider, USGS + '/continuous/items', {
        time_series_id: id, datetime: new Date(now - 73 * HOUR).toISOString() + '/' + new Date(now).toISOString(),
        limit: 1000, f: 'json', sortby: '-time'
      }, headers);
      if (!Array.isArray(result.data?.features)) return;
      history.set(id, result.data.features.map(row => {
        const p = row?.properties;
        if (!p) return null;
        return point(item.key, p.value, p.unit_of_measure, timestamp(p.time), result.ref, [p.approval_status, p.qualifier].filter(Boolean));
      }));
    }),
    ...namedStations.map(async id => {
      const result = await get(provider, USGS + '/monitoring-locations/items/' + encodeURIComponent(id), { f: 'json' }, headers);
      const name = result.data?.properties?.monitoring_location_name;
      if (typeof name !== 'string' || !name) return;
      stations.get(id).name = name.slice(0, 180);
      stations.get(id).metadataRef = result.ref;
      for (const [, item] of retained.filter(([, candidate]) => candidate.station.id === id)) {
        item.station.name = stations.get(id).name;
        item.station.metadataRef = result.ref;
      }
    })
  ]);
  const series = retained.map(([id, item]) => readingSeries(item.key, provider, item.station,
    [...(history.get(id) ?? []), item.sample], now, item.ref));
  const failure = pages.find(page => !Array.isArray(page.data?.features));
  const limited = pages.some(page => page.data?.links?.some?.(link => link.rel === 'next'));
  const reason = failure ? 'USGS station query failed: ' + (failure.error ?? 'invalid response') + '.'
    : limited ? 'USGS discovery reached the upstream result limit; some stations may be absent.'
    : 'No fresh USGS water-quality readings within ' + WATER_RANGE.far + ' km. USGS coverage is primarily in the United States.';
  return { series, stations: [...stations.values()].sort((a, b) => a.km - b.km).slice(0, 40), reason };
}

export async function stationFeed(get, domain, origin, now, env) {
  const title = domain === 'noise' ? 'Noise' : 'Water';
  const provider = title + ' station feed';
  const prefix = domain.toUpperCase() + '_FEED_';
  const noFeed = { series: [], stations: [], reason: 'No live ' + domain + ' station feed is configured.' };
  if (!env[prefix + 'URL']) return noFeed;
  let url;
  try {
    url = new URL(env[prefix + 'URL']);
    if (url.protocol !== 'https:' || url.username || url.password) throw Error();
  } catch {
    return { ...noFeed, reason: title + ' station feed URL must be an HTTPS URL without embedded credentials.' };
  }
  const radius = domain === 'noise' ? NOISE_RANGE.far : WATER_RANGE.far;
  const token = env[prefix + 'TOKEN'];
  const result = await get(provider, url, {
    lat: origin.lat, lon: origin.lon, radius_km: radius, since: new Date(now - 73 * HOUR).toISOString()
  }, token ? { Authorization: 'Bearer ' + token } : {});
  if (!Array.isArray(result.data?.stations)) {
    return { ...noFeed, reason: title + ' feed unavailable: ' + (result.error ?? 'invalid response') + '.' };
  }
  const stations = [];
  const series = [];
  for (const row of result.data.stations) {
    const loc = coordinates(row?.lat, row?.lon);
    if (!loc || !row.id || !Array.isArray(row.readings)) continue;
    const station = makeStation(row.id, row.name, domain, loc, origin, provider);
    if (station.km > radius) continue;
    station.timezone = typeof row.timezone === 'string' ? row.timezone : null;
    stations.push(station);
    const readings = row.readings.filter(Boolean);
    for (const key of unique(readings.map(item => item.key))) {
      const waterKey = Object.keys(PARAMETERS).slice(AIR_KEYS.length, -1).includes(key);
      if (!(domain === 'noise' ? key === 'laeq' : waterKey)) continue;
      const valid = readings.filter(item => item.key === key && !['invalid', 'rejected'].includes(String(item.quality).toLowerCase()));
      const points = valid.map(item => point(key, item.value, item.unit, timestamp(item.time), result.ref,
        typeof item.quality === 'string' ? [item.quality.slice(0, 120)] : [], { start: timestamp(item.start) }));
      series.push(readingSeries(key, provider, station, points, now, result.ref));
    }
  }
  return { stations, series, reason: 'No fresh, compatible ' + domain + ' station reading within ' + radius + ' km.' };
}

export function fresh(series, range, now) {
  return series.filter(item => latest(item) && latest(item).time >= now - range.age)
    .sort((a, b) => a.station.km - b.station.km || latest(b).time - latest(a).time);
}
