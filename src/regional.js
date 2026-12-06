import { coordinates, distance, HOUR, latest, point, readingSeries, timestamp } from './data.js';
import { makeStation, AIR_RANGE, NOISE_RANGE } from './providers.js';

const DUTCH = 'https://api.luchtmeetnet.nl/open_api';
const AMSTERDAM = { lat: 52.3666, lon: 4.8805 };
const AMSTERDAM_STATIONS = ['NL49014', 'NL49017', 'NL49012', 'NL49020', 'NL49007'];
const formulas = { PM25: 'pm25', PM10: 'pm10', NO2: 'no2', O3: 'o3', SO2: 'so2', CO: 'co', NH3: 'nh3', benzeen: 'benzene' };
const DUBLIN = { lat: 53.3498, lon: -6.2603 };
const SONITUS = 'https://data.smartdublin.ie/sonitus-api/api/';
const SONITUS_ACCESS = 'https://data.smartdublin.ie/dataset/8cd54ce1-ccf6-4f19-b986-96c9c639b5f6/resource/38a117c9-79b5-4e1c-9080-ed862bbe689d/download/readme.txt';

const empty = () => ({ stations: [], series: [], reason: '' });

export async function luchtmeetnet(get, location, now) {
  if (distance(location, AMSTERDAM) > AIR_RANGE.far) return empty();
  const provider = 'Luchtmeetnet';
  const discovery = await Promise.all(AMSTERDAM_STATIONS.map(id => get(provider, DUTCH + '/stations/' + id)));
  const found = discovery.flatMap((result, i) => {
    const info = result.data?.data;
    const loc = coordinates(info?.geometry?.coordinates?.[1], info?.geometry?.coordinates?.[0]);
    if (!loc || !Array.isArray(info.components)) return [];
    const station = makeStation(AMSTERDAM_STATIONS[i], info.location, 'air', loc, location, provider);
    return station.km <= AIR_RANGE.far ? [{ station, info, ref: result.ref }] : [];
  }).sort((a, b) => a.station.km - b.station.km);
  const candidates = Object.keys(formulas).flatMap(formula => found
    .filter(({ info }) => info.components.includes(formula)).slice(0, 3).map(item => ({ ...item, formula })));
  const series = await Promise.all(candidates.map(async ({ station, formula, ref }) => {
    const result = await get(provider, DUTCH + '/measurements', {
      station_number: station.id, formula,
      start: new Date(now - 73 * HOUR).toISOString(), end: new Date(now).toISOString()
    });
    const key = formulas[formula];
    const points = (Array.isArray(result.data?.data) ? result.data.data : []).filter(Boolean).map(row =>
      point(key, row.value, 'µg/m³', timestamp(row.timestamp_measured_end ?? row.timestamp_measured),
        result.ref, ['Provisional'], { compareTime: timestamp(row.timestamp_measured_start) }));
    return readingSeries(key, provider, station, points, now, ref);
  }));
  return { stations: found.map(item => item.station), series,
    reason: found.length ? 'Amsterdam’s public Luchtmeetnet stations were also checked.' : 'Amsterdam’s Luchtmeetnet stations were unavailable or outside range.' };
}

function soundPeriods(hours, now, timezone) {
  const periods = [];
  const lookup = new Map(hours.map(item => [item.start, item]));
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' });
  for (const start of lookup.keys()) {
    const startHour = formatter.format(start);
    const endHour = startHour === '06' ? '22' : startHour === '22' ? '06' : null;
    if (!endHour) continue;
    const samples = [];
    let slot = start;
    do {
      const sample = lookup.get(slot);
      if (!sample) break;
      samples.push(sample);
      slot += HOUR;
    } while (slot <= now && formatter.format(slot) !== endHour && samples.length < 18);
    if (slot > now || formatter.format(slot) !== endHour || samples.length < 7) continue;
    const energy = samples.reduce((sum, p) => sum + 10 ** (p.value / 10), 0);
    periods.push({ value: 10 * Math.log10(energy / samples.length), time: slot, start,
      ref: samples[0].ref, flags: [], derived: true });
  }
  return periods.sort((a, b) => a.time - b.time);
}

export async function dublinNoise(get, location, now, env) {
  if (distance(location, DUBLIN) > 45) return empty();
  const provider = 'Dublin City Council';
  let username = env.DUBLIN_NOISE_USERNAME?.trim();
  let password = env.DUBLIN_NOISE_PASSWORD?.trim();
  if (!username || !password) {
    // Dublin's open-data portal publishes shared read-only access details.
    const access = await get(provider, SONITUS_ACCESS, {}, {}, { text: true });
    username = access.data?.match(/^\s*\*\s*username\s*:\s*(\S+)/im)?.[1];
    password = access.data?.match(/^\s*\*\s*password\s*:\s*(\S+)/im)?.[1];
  }
  if (!username || !password) return { ...empty(), reason: 'Dublin’s published noise API access details were unavailable.' };
  const options = { method: 'POST', secretQuery: { username, password } };
  const list = await get(provider, SONITUS + 'monitors', {}, {}, options);
  if (!Array.isArray(list.data)) return { ...empty(), reason: 'Dublin’s noise station list was unavailable.' };
  const stations = list.data.flatMap(item => {
    const loc = coordinates(item?.latitude, item?.longitude);
    if (!loc || !/^noise\b/i.test(item.label) || !item.serial_number) return [];
    const station = makeStation(item.serial_number, item.location, 'noise', loc, location, provider);
    station.timezone = 'Europe/Dublin';
    return station.km <= NOISE_RANGE.far ? [station] : [];
  }).sort((a, b) => a.km - b.km);
  const series = await Promise.all(stations.slice(0, 4).map(async station => {
    const result = await get(provider, SONITUS + 'hourly-averages', {
      monitor: station.id, start: Math.floor((now - 73 * HOUR) / 1000), end: Math.floor(now / 1000)
    }, {}, options);
    const points = (Array.isArray(result.data) ? result.data : []).filter(Boolean).map(row => {
      const start = typeof row.datetime === 'string'
        ? timestamp(row.datetime.replace(' ', 'T') + 'Z') : null;
      return point('laeq', row.laeq, 'dB(A)', start == null ? null : start + HOUR, result.ref, ['Hourly Leq'], { start });
    });
    const data = readingSeries('laeq', provider, station, points, now, list.ref);
    data.periodPoints = soundPeriods(data.points, now, station.timezone);
    return data;
  }));
  const reason = series.some(item => latest(item))
    ? 'Dublin City Council ambient sound stations were checked.'
    : 'Dublin’s noise stations supplied no compatible hourly sound readings in range.';
  return { stations, series, reason };
}
