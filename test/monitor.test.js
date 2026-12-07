import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOUR, bbox, normalize, readingSeries } from '../src/data.js';
import { anomalies, monitor, validation } from '../src/monitor.js';
import { createApp } from '../src/server.js';
import { airCompliance, average, calculateAqi, noiseCompliance, subIndex, waterCompliance } from '../src/standards.js';

const now = Date.parse('2026-12-06T16:00:00Z');
const station = { id: 'test-station', name: 'Test station', km: 2, timezone: 'Asia/Kolkata' };
const hours = (key, values) => readingSeries(key, 'test', station, values.map((value, i) =>
  ({ value, time: now - (values.length - 1 - i) * HOUR, ref: 'fixture-ref', flags: [] })), now, 'station-ref');

test('normalizes units without turning missing or incompatible measurements into values', () => {
  assert.equal(normalize('co', 2000, 'µg/m³').value, 2);
  assert.equal(normalize('ph', '7.4', 'std units').value, 7.4);
  assert.equal(normalize('pm25', 0, 'µg/m³').value, 0);
  assert.equal(normalize('pm25', null, 'µg/m³'), null);
  assert.equal(normalize('turbidity', 2, 'FNU'), null);
  assert.equal(normalize('laeq', 50, 'dBC'), null);
  assert.equal(bbox({ lat: 0, lon: 179.9 }, 70).length, 2);
});

test('requires completeness and builds AQI from a single source with particulate data', () => {
  const pm25 = hours('pm25', Array(24).fill(45));
  const no2 = hours('no2', Array(24).fill(30));
  const so2 = hours('so2', Array(24).fill(20));
  assert.equal(average(pm25.points.slice(-17), now, 24).value, null);
  assert.equal(average(pm25.points.slice(-18), now, 24).value, 45);
  assert.equal(calculateAqi({ pm25, no2 }, now).value, null);
  const aqi = calculateAqi({ pm25, no2, so2 }, now);
  assert.equal(aqi.value, 75);
  assert.equal(aqi.dominant, 'pm25');
  assert.equal(aqi.subIndices[0].hours, 24);
  assert.equal(aqi.subIndices[0].count, 24);
  assert.deepEqual(aqi.refs, ['station-ref', 'fixture-ref']);
  assert.equal(subIndex('pm25', 60), 100);
  assert.equal(subIndex('pm25', 61), 101);
  assert.equal(subIndex('pm25', 800), 500);
  const checks = airCompliance({ pm25: { series: pm25, coverage: 'ground' } }, now);
  assert.equal(checks.find(row => row.standard === 'WHO 2021' && row.key === 'pm25').status, 'Above benchmark');
  assert.equal(checks.find(row => row.standard === 'India NAAQS' && row.key === 'pm25').status, 'Within benchmark');
});

test('water class and noise verdicts require the actual criteria and averaging intervals', () => {
  const ph = hours('ph', [7.2]);
  const oxygen = hours('oxygen', [5]);
  const water = waterCompliance({ ph: { series: ph, coverage: 'ground' }, oxygen: { series: oxygen, coverage: 'ground' } }, station);
  assert.equal(water.classes[0].status, 'Outside benchmark');
  assert.equal(water.classes[1].status, 'Insufficient data');
  assert.equal(water.classes[1].checked, 2);
  const dayStart = Date.parse('2026-12-05T06:00:00+05:30');
  const dayEnd = Date.parse('2026-12-05T22:00:00+05:30');
  const sound = readingSeries('laeq', 'test', station, [{ value: 56, start: dayStart, time: dayEnd, ref: 'a', flags: [] }], now, 'b');
  const rows = noiseCompliance({ series: sound, coverage: 'ground' }, 'residential', now);
  assert.equal(rows[0].status, 'Above benchmark');
  assert.equal(rows[1].status, 'Insufficient data');
});

test('matches model and ground hours and flags unusual station history', () => {
  const ground = hours('pm25', [...Array(16).fill(5), 20]);
  const model = hours('pm25', [...Array(16).fill(7), 22]);
  const result = validation(ground, model, now);
  assert.equal(result.count, 17);
  assert.equal(result.bias, 2);
  assert.equal(result.mae, 2);
  assert.equal(result.rmse, 2);
  assert.equal(anomalies(ground)[0].type, 'Possible spike');
  assert.equal(anomalies(hours('pm25', Array(12).fill(5)))[0].type, 'Possible stuck sensor');
});

test('selects the closest fresh station per pollutant with ground-far and model fallbacks', async () => {
  const calls = [];
  async function fixture(url, options) {
    calls.push(url);
    if (url.hostname === 'api.openaq.org') {
      assert.equal(options.headers['X-API-Key'], 'local-test-token');
      if (url.pathname.endsWith('/locations')) return Response.json({ results: [
        { id: 1, name: 'Near station', coordinates: { latitude: 12, longitude: 77.01 },
          sensors: [{ id: 1, parameter: { name: 'pm25', units: 'µg/m³' } }] },
        { id: 2, name: 'Far station', coordinates: { latitude: 12, longitude: 77.42 },
          sensors: [{ id: 2, parameter: { name: 'pm25', units: 'µg/m³' } }, { id: 3, parameter: { name: 'no2', units: 'µg/m³' } }] }
      ] });
      const id = Number(url.pathname.split('/').at(-2));
      const end = id === 1 ? now - 8 * HOUR : now - HOUR;
      return Response.json({ results: [{
        value: id, period: { datetimeFrom: { utc: new Date(end - HOUR).toISOString() }, datetimeTo: { utc: new Date(end).toISOString() } }
      }] });
    }
    if (url.hostname === 'air-quality-api.open-meteo.com') {
      return Response.json({ latitude: 12, longitude: 77,
        hourly: { time: [new Date(now - HOUR).toISOString().slice(0, 16), new Date(now + HOUR).toISOString().slice(0, 16)], pm10: [33, 123] },
        hourly_units: { pm10: 'μg/m³' } });
    }
    return Response.json({ features: [] });
  }
  const report = await monitor({ lat: 12, lon: 77, name: 'Test location' }, 'residential', {
    now, fetcher: fixture, env: { OPENAQ_API_KEY: 'local-test-token' }
  });
  const readings = report.coverage.air.readings;
  const pm = readings.find(row => row.key === 'pm25');
  assert.equal(pm.coverage, 'ground-far');
  assert.equal(pm.station.id, '2');
  assert.equal(readings.find(row => row.key === 'pm10').measurement.value, 33);
  assert.equal(readings.find(row => row.key === 'pm10').coverage, 'model');
  assert.equal(report.coverage.water.coverage, 'none');
  assert.equal(report.coverage.noise.coverage, 'none');
  assert.ok(calls.length > 4);
  assert.ok(report.logs.some(log => log.id === pm.measurement.ref));
  assert.ok(!JSON.stringify(report).includes('local-test-token'));
});

test('HTTP serves an honest empty report and exports the exact snapshot', async t => {
  const server = createApp({ env: {}, fetcher: async () => { throw Error('test transport unavailable'); }, audit: false, clock: () => now });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/api/monitor?lat=91&lon=0')).status, 400);
  assert.equal((await fetch(base + '/')).status, 200);
  const url = base + '/api/monitor?lat=0&lon=0&name=Verification';
  const response = await fetch(url);
  const report = await response.json();
  assert.equal(response.status, 200);
  assert.equal(report.coverage.air.coverage, 'none');
  assert.equal(report.logs.every(row => row.outcome === 'Network unavailable'), true);
  const cached = await (await fetch(url)).json();
  assert.equal(cached.id, report.id);
  const pdf = await fetch(base + '/api/reports/' + report.id + '.pdf');
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const content = Buffer.from(await pdf.arrayBuffer()).toString();
  assert.ok(content.startsWith('%PDF-1.4'));
  assert.ok(content.includes(report.id));
  assert.ok(content.includes('Verification'));
  assert.ok(content.includes('Network unavailable'));
  const classBPdf = await fetch(base + '/api/reports/' + report.id + '.pdf?waterProfile=b');
  const classBContent = Buffer.from(await classBPdf.arrayBuffer()).toString();
  assert.ok(classBContent.includes('Water profile: CPCB Class B'));
  assert.ok(classBContent.includes('CPCB class B'));
  assert.ok(!classBContent.includes('CPCB class A'));
  assert.equal((await fetch(base + '/api/reports/' + report.id + '.pdf?waterProfile=invalid')).status, 400);
});

test('uses licensed Bengaluru particulate observations and labels a separate CAMS AQI accurately', async () => {
  const iso = time => new Date(time).toISOString();
  const origin = { lat: 12.93, lon: 77.62, name: 'Koramangala, Bengaluru' };
  const history = Array.from({ length: 25 }, (_, i) => ({ timebucket: iso(now - (24 - i) * HOUR), value: 42 }));
  async function fixture(url) {
    const measure = url.searchParams.get('measure');
    if (url.hostname === 'map-data.airgradient.com') {
      if (url.pathname.endsWith('/measurements/current/area')) {
        return Response.json({ data: [7, 9, 8].map((id, n) => ({ locationId: id, locationName: 'Sensor ' + id,
          latitude: 12.93 + n * .01, longitude: 77.62, dataSource: 'AirGradient',
          measuredAt: iso(now - 15 * 60_000), [measure]: 49 })) });
      }
      if (url.pathname.endsWith('/locations/7')) return Response.json({ dataSource: 'AirGradient', licenses: [] });
      if (url.pathname.endsWith('/locations/9')) return Response.json({ dataSource: 'AirGradient', licenses: ['CC BY-SA 4.0'], sensorType: 'Small Sensor', ownerName: 'Koramangala Indoor' });
      if (url.pathname.endsWith('/locations/8')) return Response.json({ dataSource: 'AirGradient', licenses: ['CC BY-SA 4.0'], ownerName: 'Verified source' });
      assert.ok(url.pathname.endsWith('/locations/8/measures/history'));
      return Response.json({ data: history });
    }
    if (url.hostname === 'air-quality-api.open-meteo.com') {
      const data = {
        latitude: 13, longitude: 77.6, hourly: { time: history.map(row => row.timebucket.slice(0, 16)) },
        hourly_units: {}
      };
      for (const key of ['pm2_5', 'pm10', 'ozone']) {
        data.hourly[key] = history.map(() => 24);
        data.hourly_units[key] = 'µg/m³';
      }
      return Response.json(data);
    }
    return Response.json({ features: [null] });
  }
  const report = await monitor(origin, 'residential', { fetcher: fixture, env: {}, now });
  assert.equal(report.coverage.air.coverage, 'ground');
  assert.equal(report.aqi.coverage, 'model');
  assert.equal(report.aqi.mode, 'model');
  assert.equal(report.coverage.air.readings.find(row => row.key === 'pm25').measurement.value, 49);
  const ground = report.compliance.find(row => row.key === 'pm25');
  assert.equal(ground.sample, 42);
  assert.equal(ground.station.id, '8');
  assert.equal(ground.station.license.name, 'CC BY-SA 4.0');
  assert.ok(!report.stations.some(station => station.id === '7'));
  assert.ok(!report.stations.some(station => station.id === '9'));
  assert.ok(ground.refs.every(ref => report.logs.some(log => log.id === ref)));
});

test('Bengaluru area reports use the selected area coordinates and retain chosen points', async t => {
  const modelRequests = [];
  const fetcher = async url => {
    if (url.hostname === 'air-quality-api.open-meteo.com') {
      modelRequests.push(url.searchParams);
      return Response.json({ latitude: 13, longitude: 77.6,
        hourly: { time: [new Date(now - HOUR).toISOString().slice(0, 16)], pm2_5: [26] },
        hourly_units: { pm2_5: 'µg/m³' } });
    }
    return Response.json({ features: [] });
  };
  const server = createApp({ env: {}, fetcher, audit: false, clock: () => now });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const read = async url => (await fetch(base + url)).json();
  const directory = await read('/api/areas');
  assert.equal(directory.initial.name, 'Indiranagar');
  assert.ok(directory.count >= 300);
  const matches = await read('/api/search?q=Kormangala');
  assert.equal(matches.places[0].name, 'Koramangala');
  assert.equal((await read('/api/search?q=Delhi')).places.length, 0);
  assert.equal(modelRequests.length, 0);
  const indiranagar = await read('/api/monitor?area=indiranagar');
  const whitefield = await read('/api/monitor?area=whitefield');
  assert.equal(indiranagar.location.name, 'Indiranagar, Bengaluru');
  assert.equal(indiranagar.coverage.air.coverage, 'model');
  assert.equal(whitefield.coverage.air.readings.find(row => row.key === 'pm25').measurement.value, 26);
  assert.notEqual(indiranagar.id, whitefield.id);
  assert.notEqual(modelRequests[0].get('longitude'), modelRequests[1].get('longitude'));
  assert.equal(modelRequests[1].get('longitude'), whitefield.location.lon.toFixed(4));
  assert.equal((await fetch(base + '/api/monitor?area=delhi')).status, 404);
  assert.equal((await fetch(base + '/api/monitor?scope=bengaluru&lat=28.6139&lon=77.209')).status, 400);
  const pin = await read('/api/monitor?scope=bengaluru&lat=12.97351&lon=77.74711');
  assert.equal(pin.location.name, 'Near Whitefield, Bengaluru');
  assert.equal(pin.location.lat, 12.97351);
  assert.equal(pin.location.lon, 77.74711);
  const electronicCity = await read('/api/areas?lat=12.85492&lon=77.6633');
  assert.equal(electronicCity.place.name, 'Near Electronic City');
});
