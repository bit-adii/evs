import { HOUR, latest, PARAMETERS } from './data.js';

export const REFERENCES = [
  ['India NAAQS (2009)', 'https://www.pib.gov.in/newsite/erelcontent.aspx?lang=2&reg=48&relid=54189'],
  ['WHO Air Quality Guidelines (2021)', 'https://www.who.int/news-room/questions-and-answers/item/who-global-air-quality-guidelines'],
  ['India National Air Quality Index', 'https://www.pib.gov.in/newsite/PrintRelease.aspx?lang=2&reg=48&relid=110654'],
  ['CPCB Designated Best Use classes', 'https://cpcb.nic.in/NGTMC/T_1_d.pdf#page=8'],
  ['BIS IS 10500', 'https://consumerhelpline.gov.in/bis/IS10500-2012.pdf'],
  ['Noise Pollution Rules (2000)', 'https://hspcb.gov.in/uploads/laws/Noise_Rules.pdf']
];

const naaqs = [
  ['pm25', 24, 60], ['pm10', 24, 100], ['no2', 24, 80], ['so2', 24, 80],
  ['o3', 8, 100], ['o3', 1, 180], ['co', 8, 2], ['co', 1, 4], ['nh3', 24, 400], ['pb', 24, 1]
];
const who = [
  ['pm25', 24, 15], ['pm10', 24, 45], ['no2', 24, 25], ['so2', 24, 40],
  ['o3', 8, 100, 'max'], ['co', 24, 4], ['co', 8, 10], ['co', 1, 35]
];
const limits = {
  pm25: [[0,30],[31,60],[61,90],[91,120],[121,250]],
  pm10: [[0,50],[51,100],[101,250],[251,350],[351,430]],
  no2: [[0,40],[41,80],[81,180],[181,280],[281,400]],
  so2: [[0,40],[41,80],[81,380],[381,800],[801,1600]],
  o3: [[0,50],[51,100],[101,168],[169,208],[209,748]],
  co: [[0,1],[1.1,2],[2.1,10],[10,17],[17,34]],
  nh3: [[0,200],[201,400],[401,800],[801,1200],[1201,1800]],
  pb: [[0,.5],[.5,1],[1.1,2],[2.1,3],[3.1,3.5]]
};
const bands = [[0,50],[51,100],[101,200],[201,300],[301,400],[401,500]];
export const categories = ['Good', 'Satisfactory', 'Moderately polluted', 'Poor', 'Very poor', 'Severe'];
export const zones = { industrial: [75,70], commercial: [65,55], residential: [55,45], silence: [50,40] };
const uniq = values => [...new Set(values)];

function hourly(points, now, hours) {
  const byHour = new Map();
  for (const p of points) {
    if (p.time <= now && p.time > now - hours * HOUR) byHour.set(Math.floor(p.time / HOUR), p);
  }
  return [...byHour.values()];
}

export function average(points, now, hours, minimum = Math.ceil(hours * .75)) {
  const samples = hourly(points, now, hours);
  return {
    value: samples.length >= minimum ? samples.reduce((sum, p) => sum + p.value, 0) / samples.length : null,
    count: samples.length, required: minimum, refs: uniq(samples.map(p => p.ref)),
    flags: uniq(samples.flatMap(p => p.flags ?? [])),
    latest: samples.at(-1)?.time ?? null
  };
}

function maxEightHour(points, now) {
  const averages = Array.from({ length: 24 }, (_, n) => average(points, now - n * HOUR, 8))
    .filter(item => item.value !== null);
  const maximum = averages.reduce((best, item) => best && best.value >= item.value ? best : item, null);
  return { value: averages.length >= 18 ? maximum.value : null, count: averages.length,
    required: 18, refs: uniq(averages.flatMap(item => item.refs)),
    flags: maximum?.flags ?? [], latest: maximum?.latest ?? null };
}

function airRow(standard, selected, now, [key, hours, limit, type]) {
  const source = selected[key];
  const agg = type === 'max' ? maxEightHour(source?.series.points ?? [], now)
    : average(source?.series.points ?? [], now, hours);
  return { domain: 'air', standard, key, unit: PARAMETERS[key][1],
    window: type === 'max' ? '24 h maximum of 8 h averages' : hours + ' h mean',
    sample: agg.value, limit: '≤ ' + limit,
    status: agg.value === null ? 'Insufficient data' : agg.value <= limit ? 'Within benchmark' : 'Above benchmark',
    coverage: source?.coverage ?? 'none', station: source?.series.station, provider: source?.series.provider,
    note: agg.count + ' of ' + agg.required + ' required ' + (type === 'max' ? 'valid 8-hour windows' : 'hourly values'),
    flags: agg.flags, refs: uniq([source?.series.discoveryRef, source?.series.station?.metadataRef, ...agg.refs].filter(Boolean)), time: agg.latest };
}

export function airCompliance(selected, now) {
  return [
    ...naaqs.map(rule => airRow('India NAAQS', selected, now, rule)),
    ...who.map(rule => airRow('WHO 2021', selected, now, rule))
  ];
}

export function subIndex(key, value) {
  const table = limits[key];
  if (!table || !Number.isFinite(value) || value < 0) return null;
  const precision = ['co', 'pb'].includes(key) ? 10 : 1;
  const normalized = Math.round(value * precision) / precision;
  for (const [i, [low, high]] of table.entries()) {
    if (normalized > high) continue;
    const [start, end] = bands[i];
    return Math.round(start + (end - start) * (Math.max(low, normalized) - low) / (high - low));
  }
  const [low, high] = table.at(-1);
  return Math.min(500, Math.max(401, Math.round(400 + 99 * (normalized - high) / (high - low))));
}

export function calculateAqi(series, now, model = false) {
  const subIndices = [];
  for (const [key, rows] of Object.entries(series)) {
    if (!limits[key] || !latest(rows)) continue;
    const daily = average(rows.points, now, 24, 16);
    if (daily.value === null) continue;
    let hours = ['co', 'o3'].includes(key) ? 8 : 24;
    let agg = hours === 24 ? daily : average(rows.points, now, hours, 6);
    // CPCB uses one-hour ozone concentrations for the upper categories.
    if (key === 'o3' && agg.value > 208) {
      const hour = average(rows.points, now, 1);
      if (!(hour.value > 208)) continue;
      hours = 1;
      agg = hour;
    }
    const score = subIndex(key, agg.value);
    if (score !== null) {
      subIndices.push({ key, score, sample: agg.value, hours, count: agg.count, required: agg.required, time: agg.latest,
        refs: uniq([rows.discoveryRef, rows.station?.metadataRef, ...daily.refs, ...agg.refs].filter(Boolean)) });
    }
  }
  subIndices.sort((a, b) => b.score - a.score);
  if (subIndices.length < 3 || !subIndices.some(row => ['pm25', 'pm10'].includes(row.key))) {
    return { value: null, subIndices, reason: 'AQI requires three complete pollutant series, including PM₂.₅ or PM₁₀, from one station or the same model grid point.' };
  }
  const value = subIndices[0].score;
  const { provider, station } = series[subIndices[0].key];
  return { value, category: categories[bands.findIndex(([, high]) => value <= high)], dominant: subIndices[0].key,
    provider, station, mode: model ? 'model' : 'ground',
    time: Math.max(...subIndices.map(row => row.time)),
    subIndices, refs: uniq(subIndices.flatMap(row => row.refs)) };
}

const waterClasses = [
  ['a', 'CPCB class A', 'Source for drinking after disinfection', [['ph',6.5,8.5],['oxygen',6,null],['bod',null,2],['coliform',null,50]]],
  ['b', 'CPCB class B', 'Organised outdoor bathing', [['ph',6.5,8.5],['oxygen',5,null],['bod',null,3],['coliform',null,500]]],
  ['c', 'CPCB class C', 'Source for drinking after conventional treatment', [['ph',6,9],['oxygen',4,null],['bod',null,3],['coliform',null,5000]]],
  ['d', 'CPCB class D', 'Wildlife and fisheries', [['ph',6.5,8.5],['oxygen',4,null],['ammoniaN',null,1.2]]],
  ['e', 'CPCB class E', 'Irrigation and industrial cooling', [['ph',6,8.5],['conductivity',null,2250],['sar',null,26],['boron',null,2]]]
];
const bis = [['ph',6.5,8.5], ['turbidity',null,1], ['tds',null,500], ['boron',null,.5], ['eColi',null,0], ['coliform',null,0]];
function rangeLabel(min, max) { return min === null ? '≤ ' + max : max === null ? '≥ ' + min : min + '–' + max; }

export function waterCompliance(series, station) {
  function row(profile, standard, [key, min, max]) {
    const source = series[key];
    const p = latest(source?.series);
    const value = p?.value ?? null;
    return { domain: 'water', profile, standard, key, sample: value, unit: PARAMETERS[key][1],
      window: 'Latest sample', limit: rangeLabel(min, max), coverage: source?.coverage ?? 'none',
      status: value === null ? 'Insufficient data'
        : (min !== null && value < min) || (max !== null && value > max) ? 'Outside benchmark' : 'Within benchmark',
      station: source?.series.station, provider: source?.series.provider, flags: p?.flags ?? [],
      note: source ? '' : 'No compatible reading at assessment station',
      time: p?.time, refs: uniq([p?.ref, source?.series.discoveryRef, source?.series.station.metadataRef].filter(Boolean)) };
  }
  const rows = [];
  function evaluate([profile, standard, use, tests]) {
    const criteria = tests.map(test => row(profile, standard, test));
    rows.push(...criteria);
    const checked = criteria.filter(item => item.sample !== null).length;
    const outside = criteria.some(item => item.status === 'Outside benchmark');
    return { profile, standard, use, station, checked, total: criteria.length, status: outside ? 'Outside benchmark'
      : checked === criteria.length ? 'Sample meets criteria' : 'Insufficient data' };
  }
  const bisProfile = evaluate(['bis', 'BIS IS 10500', 'Selected drinking-water criteria', bis]);
  const classes = waterClasses.map(evaluate);
  return { rows, classes, bisProfile };
}

function localClock(time, zone) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(time).map(part => [part.type, part.value]));
    return { date: parts.year + '-' + parts.month + '-' + parts.day, clock: parts.hour + ':' + parts.minute + ':' + parts.second };
  } catch { return null; }
}

export function noiseCompliance(selected, zone, now) {
  const series = selected?.series;
  const timezone = series?.station.timezone;
  return [['Day', 16, '06:00:00', '22:00:00'], ['Night', 8, '22:00:00', '06:00:00']].map(
    ([label, hours, startClock, endClock], index) => {
      const match = timezone && [...(series.periodPoints ?? series.points)].reverse().find(p => {
        if (p.start == null || p.time < now - 48 * HOUR || Math.abs(p.time - p.start - hours * HOUR) > HOUR) return false;
        const start = localClock(p.start, timezone);
        const end = localClock(p.time, timezone);
        if (!start || !end || start.clock !== startClock || end.clock !== endClock) return false;
        const elapsed = (Date.parse(end.date) - Date.parse(start.date)) / (24 * HOUR);
        return elapsed === index;
      });
      const limit = zones[zone][index];
      return { domain: 'noise', standard: 'Noise Rules 2000', key: 'laeq', sample: match?.value ?? null, unit: 'dB(A)',
        window: label + ' Leq · ' + zone, limit: '≤ ' + limit,
        status: !match ? 'Insufficient data' : match.value <= limit ? 'Within benchmark' : 'Above benchmark',
        coverage: match ? selected.coverage : 'none', time: match?.time,
        station: series?.station, provider: series?.provider, flags: match?.flags ?? [],
        note: match ? timezone + (match.derived ? ' · Energy average of complete hourly Leq' : '')
          : 'A complete local ' + label.toLowerCase() + '-period Leq is required.',
        refs: match ? uniq([series.discoveryRef, match.ref].filter(Boolean)) : [] };
    });
}
