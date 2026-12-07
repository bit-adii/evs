import { bbox, coordinates, distance, HOUR, point, readingSeries, timestamp } from './data.js';
import { AIR_RANGE, makeStation } from './providers.js';

const ROOT = 'https://map-data.airgradient.com/map/api/v1';
const BENGALURU = { lat: 12.9716, lon: 77.5946 };
const PROVIDER = 'AirGradient';
const LICENSE = { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' };
const PARTICULATES = ['pm25', 'pm10'];

export async function bengaluruAir(get, origin, now) {
  const empty = { stations: [], series: [], reason: '' };
  if (distance(origin, BENGALURU) > 40) return empty;
  const [xmin, ymin, xmax, ymax] = bbox(origin, AIR_RANGE.far)[0].split(',');
  const results = await Promise.all(PARTICULATES.map(async key => ({
    key, ...await get(PROVIDER, ROOT + '/measurements/current/area', {
      measure: key, xmin, ymin, xmax, ymax, zoom: 15, dataSources: PROVIDER
    })
  })));
  const candidates = results.flatMap(({ key, data, ref }) => {
    const rows = Array.isArray(data?.data) ? data.data : [];
    return rows.flatMap(row => {
      const loc = coordinates(row?.latitude, row?.longitude);
      const time = timestamp(row?.measuredAt);
      if (!loc || row.dataSource !== PROVIDER || !Number.isSafeInteger(row.locationId)
        || time === null || time < now - AIR_RANGE.age || time > now + HOUR) return [];
      const station = makeStation(row.locationId, row.locationName, 'air', loc, origin, PROVIDER);
      return station.km <= AIR_RANGE.far ? [{ key, row, station, time, ref }] : [];
    }).sort((a, b) => a.station.km - b.station.km).slice(0, 4);
  });
  const metadata = new Map();
  for (const { station } of candidates) {
    if (!metadata.has(station.id)) metadata.set(station.id, get(PROVIDER, ROOT + '/locations/' + station.id));
  }
  const series = (await Promise.all(candidates.map(async ({ key, row, station, time, ref }) => {
    const location = await metadata.get(station.id);
    const info = location.data;
    if (info?.dataSource !== PROVIDER || !Array.isArray(info.licenses) || !info.licenses.includes(LICENSE.name)) return null;
    if (/\bindoors?\b/i.test([info.sensorType, info.locationName, info.ownerName, row.locationName].join(' '))) return null;
    station.name = String(info.locationName || station.name).slice(0, 180);
    station.metadataRef = location.ref;
    station.license = LICENSE;
    station.attribution = String(info.ownerName || PROVIDER).slice(0, 120);
    const flags = info.sensorType === 'Reference' ? [] : ['Indicative particulate sensor'];
    const history = await get(PROVIDER, ROOT + '/locations/' + station.id + '/measures/history', {
      measure: key, start: new Date(now - 73 * HOUR).toISOString(), end: new Date(now).toISOString(), bucketSize: '1h'
    });
    const points = (Array.isArray(history.data?.data) ? history.data.data : []).flatMap(sample => {
      const start = timestamp(sample?.timebucket);
      if (start === null || start + HOUR > now) return [];
      return [point(key, sample.value, 'µg/m³', start + HOUR, history.ref, flags, { compareTime: start })];
    });
    const data = readingSeries(key, PROVIDER, station, points, now, ref);
    if (time <= now) data.current = point(key, row[key], 'µg/m³', time, ref, [...flags, 'Latest sensor observation']);
    return data;
  }))).filter(Boolean);
  const checked = results.every(item => Array.isArray(item.data?.data));
  return {
    series, stations: [...new Map(series.map(item => [item.station.id, item.station])).values()],
    reason: series.length ? 'AirGradient supplied public particulate measurements where available.'
      : checked ? 'AirGradient supplied no eligible nearby fresh ambient particulate station with a verified reuse licence.'
        : 'AirGradient ground discovery was unavailable.'
  };
}
