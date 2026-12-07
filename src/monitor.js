import { HOUR, latest, summary } from './data.js';
import { AIR_KEYS, AIR_RANGE, fresh, NOISE_RANGE, openAq, openMeteo, requester, stationFeed, usgs, WATER_RANGE } from './providers.js';
import { dublinNoise, luchtmeetnet } from './regional.js';
import { bengaluruAir } from './bengaluru-air.js';
import { airCompliance, calculateAqi, noiseCompliance, REFERENCES, waterCompliance } from './standards.js';

const median = numbers => {
  const sorted = [...numbers].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

function assessSensor(series) {
  const readings = series.points;
  const current = readings.at(-1);
  const flags = [];
  if (!current) return { checks: [], flags, points: 0 };
  const checks = [];
  const tail = readings.filter(p => p.time >= current.time - 12 * HOUR);
  const recent = tail.slice(-6);
  if (recent.length === 6 && current.time - recent[0].time >= 4 * HOUR
    && recent.slice(1).every((p, i) => p.time - recent[i].time <= 2 * HOUR)) {
    checks.push('Stuck sensor');
    if (recent.every(p => Math.abs(p.value - current.value) < 1e-6)) {
      flags.push({ type: 'Possible stuck sensor', detail: 'Six consecutive readings were unchanged over at least four hours.',
        refs: [...new Set(recent.map(p => p.ref))] });
    }
  }
  const baseline = readings.filter(p => p.time >= current.time - 24 * HOUR && p.time < current.time).slice(-48);
  if (baseline.length >= 8) {
    checks.push('Spike');
    const values = baseline.map(p => p.value);
    const center = median(values);
    const mad = median(values.map(value => Math.abs(value - center)));
    const delta = current.value - center;
    if (delta > Math.max(6 * mad * 1.4826, Math.abs(center) * .35, .05)) {
      flags.push({ type: 'Possible spike', detail: 'Latest reading is unusually high relative to its recent sensor history.',
        refs: [...new Set([current, ...baseline].map(p => p.ref))] });
    }
  }
  return { checks, flags, points: readings.length };
}

export function anomalies(series) {
  return assessSensor(series).flags;
}

export function validation(ground, model, now) {
  const hours = new Map(model?.points.map(p => [Math.floor(p.time / HOUR), p]) ?? []);
  const paired = ground.points.filter(p => p.time > now - 24 * HOUR).flatMap(p => {
    const m = hours.get(Math.floor((p.compareTime ?? p.time) / HOUR));
    return m ? [{ difference: m.value - p.value, refs: [p.ref, m.ref] }] : [];
  });
  const count = paired.length;
  const refs = [...new Set(paired.flatMap(p => p.refs))];
  if (count < 3) return { count, refs, reason: model ? 'At least three matching hours at the station are required.'
    : 'CAMS supplied no matching pollutant series at this station.' };
  return {
    count, refs, bias: paired.reduce((sum, p) => sum + p.difference, 0) / count,
    mae: paired.reduce((sum, p) => sum + Math.abs(p.difference), 0) / count,
    rmse: Math.sqrt(paired.reduce((sum, p) => sum + p.difference ** 2, 0) / count)
  };
}

function perKey(series, range) {
  const selected = {};
  for (const item of series) {
    const { key, station } = item;
    if (selected[key]) continue;
    const coverage = station.km <= range.near ? 'ground' : 'ground-far';
    selected[key] = {
      series: item, coverage,
      reason: coverage === 'ground' ? 'Closest fresh monitoring station among the checked sources.'
        : 'Closest fresh monitoring station among the checked sources is outside the nearby range.'
    };
  }
  return selected;
}

function domain(items, keys, noData) {
  const available = keys.filter(key => items[key]);
  const order = ['ground', 'ground-far', 'model'];
  const coverage = order.find(type => available.some(key => items[key].coverage === type)) ?? 'none';
  const labels = { ground: 'nearby station', 'ground-far': 'farther station', model: 'CAMS model' };
  const mix = order.flatMap(type => {
    const count = available.filter(key => items[key].coverage === type).length;
    return count ? [count + ' from ' + labels[type]] : [];
  });
  return {
    coverage, reason: available.length ? available.length + ' of ' + keys.length + ' parameters available (' + mix.join(', ') + ').'
      : noData,
    readings: keys.map(key => items[key] ? summary(items[key].series, items[key].coverage, items[key].reason)
      : { key, coverage: 'none', reason: noData })
  };
}

function combineStations(stations, selected) {
  const preferred = new Set(selected.filter(Boolean).map(stationId));
  return [...new Map(stations.map(station => [station.domain + ':' + station.provider + ':' + station.id, station])).values()]
    .sort((a, b) => a.km - b.km).map(station => ({ ...station, selected: preferred.has(stationId(station)) }));
}

const stationId = station => station.provider + ':' + station.id;
const seriesId = series => stationId(series.station) + ':' + series.key;

export async function monitor(location, zone, { now = Date.now(), fetcher = fetch, env = process.env } = {}) {
  const { get, logs } = requester(fetcher);
  const [air, models, water, localWater, noise, dutch, dublin, localAir] = await Promise.all([
    openAq(get, location, now, env), openMeteo(get, [{ lat: location.lat, lon: location.lon }], now), usgs(get, location, now, env),
    stationFeed(get, 'water', location, now, env), stationFeed(get, 'noise', location, now, env),
    luchtmeetnet(get, location, now), dublinNoise(get, location, now, env), bengaluruAir(get, location, now)
  ]);
  const airReason = [air.reason, localAir.reason, dutch.reason].filter(Boolean).join(' ');
  const groundAir = fresh([...air.series, ...localAir.series, ...dutch.series], AIR_RANGE, now);
  const selectedAir = perKey(groundAir, AIR_RANGE);
  const locationModel = (models.output.get('location') ?? []).filter(series => latest(series)?.time >= now - 2 * HOUR);
  for (const series of locationModel) {
    selectedAir[series.key] ??= { series, coverage: 'model', reason: airReason + ' Using the CAMS model estimate.' };
  }
  const waterGround = fresh([...water.series, ...localWater.series], WATER_RANGE, now);
  const selectedWater = perKey(waterGround, WATER_RANGE);
  const selectedNoise = perKey(fresh([...noise.series, ...dublin.series], NOISE_RANGE, now), NOISE_RANGE);
  const waterAssessmentKeys = new Set(['ph', 'oxygen', 'conductivity', 'turbidity', 'bod', 'coliform', 'eColi', 'ammoniaN', 'sar', 'boron', 'tds']);
  const waterStation = (waterGround.find(item => waterAssessmentKeys.has(item.key)) ?? waterGround[0])?.station;
  const sameWater = waterGround.filter(item => item.station.id === waterStation?.id && item.station.provider === waterStation?.provider);
  const selectedWaterAssessment = perKey(sameWater, WATER_RANGE);
  const waterChecks = waterCompliance(selectedWaterAssessment, waterStation);
  const airByStation = new Map();
  for (const series of groundAir) {
    const id = stationId(series.station);
    if (!airByStation.has(id)) airByStation.set(id, {});
    airByStation.get(id)[series.key] ??= series;
  }
  let qualified;
  for (const group of airByStation.values()) {
    const result = calculateAqi(group, now);
    if (result.value !== null) { qualified = { result, group }; break; }
  }
  const aqi = qualified?.result ?? calculateAqi(Object.fromEntries(locationModel.map(series => [series.key, series])), now, true);
  aqi.coverage = qualified ? aqi.station.km <= AIR_RANGE.near ? 'ground' : 'ground-far' : aqi.value === null ? 'none' : 'model';
  if (aqi.coverage === 'model') {
    aqi.reason = groundAir.length ? 'The available ground stations lack sufficient single-station data for an AQI. Using the CAMS estimate.'
      : airReason + ' Using the CAMS estimate.';
  }
  const selectedAirGround = Object.values(selectedAir).filter(item => item.coverage !== 'model').map(item => item.series);
  const aqiSeries = qualified ? aqi.subIndices.map(row => qualified.group[row.key]) : [];
  const chosenGround = [...new Map([...selectedAirGround, ...aqiSeries].map(item => [seriesId(item), item])).values()];
  const validationStations = [...new Map(chosenGround.map(item => [stationId(item.station), { ...item.station, id: stationId(item.station) }])).values()];
  const atStations = await openMeteo(get, validationStations, now);
  const verification = chosenGround.map(item => ({
    key: item.key, station: item.station, ...validation(item, atStations.output.get(stationId(item.station))?.find(series => series.key === item.key), now)
  }));
  const waterKeys = ['ph', 'oxygen', 'temperature', 'conductivity', 'turbidity', 'turbidityFnu', 'bod', 'cod', 'coliform', 'eColi', 'ammoniaN', 'sar', 'boron', 'tds'];
  const selected = [...Object.values(selectedAir), ...Object.values(selectedWater), ...Object.values(selectedNoise)];
  const trends = {
    air: AIR_KEYS.flatMap(key => {
      const ground = selectedAir[key]?.coverage !== 'model' && selectedAir[key]?.series;
      const model = ground ? atStations.output.get(stationId(ground.station))?.find(s => s.key === key && s.points.length)
        : locationModel.find(s => s.key === key);
      return [ground && { ...ground, coverage: selectedAir[key].coverage }, model && { ...model, coverage: 'model' }].filter(Boolean);
    }),
    water: Object.values(selectedWater).map(({ series, coverage }) => ({ ...series, coverage })),
    noise: Object.values(selectedNoise).map(({ series, coverage }) => ({ ...series, coverage }))
  };
  const groundSeries = [...new Map([
    ...selected.filter(item => item.coverage.startsWith('ground')).map(item => item.series),
    ...aqiSeries, ...Object.values(selectedWaterAssessment).map(item => item.series)
  ].map(item => [seriesId(item), item])).values()];
  const checks = groundSeries.map(series => ({ key: series.key, station: series.station, ...assessSensor(series) }));
  const flags = checks.flatMap(item => item.flags.map(flag => ({ ...flag, key: item.key, station: item.station })));
  const checkBySeries = new Map(checks.map(item => [seriesId(item), item]));
  const validationBySeries = new Map(verification.map(item => [seriesId(item), item]));
  const compliance = [...airCompliance(selectedAir, now), ...waterChecks.rows, ...noiseCompliance(selectedNoise.laeq, zone, now)].map(row => {
    if (!row.station || row.coverage === 'model') return row;
    const check = checkBySeries.get(seriesId(row));
    const agreement = validationBySeries.get(seriesId(row));
    return {
      ...row, sensorChecks: check?.checks.length,
      sensorFlags: check?.flags.map(flag => flag.type),
      pairedHours: agreement?.count
    };
  });
  return {
    location, zone, generatedAt: new Date(now).toISOString(), aqi,
    coverage: {
      air: domain(selectedAir, AIR_KEYS, [airReason, locationModel.length ? '' : models.reason].filter(Boolean).join(' ')),
      water: domain(selectedWater, waterKeys, [water.reason, localWater.reason].join(' ')),
      noise: domain(selectedNoise, ['laeq'], [dublin.reason, noise.reason].filter(Boolean).join(' '))
    },
    stations: combineStations([...air.stations, ...localAir.stations, ...dutch.stations, ...water.stations, ...localWater.stations, ...noise.stations, ...dublin.stations,
      ...selected.map(item => item.series.station).filter(station => station?.id.startsWith('cams-')), aqi.station].filter(Boolean),
    [...selected.map(item => item.series.station), aqi.station, waterStation]),
    compliance,
    waterClasses: waterChecks.classes, bisProfile: waterChecks.bisProfile, trends, quality: { validation: verification, anomalies: flags, checks },
    spatialAir: [...airByStation.values()].flatMap(group => Object.values(group)),
    locationModel,
    sources: REFERENCES, logs
  };
}
