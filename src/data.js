export const HOUR = 3_600_000;
export const WATER_PROFILES = {
  all: 'All profiles', a: 'CPCB Class A · Source for drinking after disinfection', b: 'CPCB Class B · Outdoor bathing',
  c: 'CPCB Class C · Source for drinking after conventional treatment', d: 'CPCB Class D · Wildlife and fisheries',
  e: 'CPCB Class E · Irrigation and industrial cooling', bis: 'BIS IS 10500 · Selected drinking-water criteria'
};
export const PARAMETERS = {
  pm25: ['PM₂.₅', 'µg/m³'], pm10: ['PM₁₀', 'µg/m³'], no2: ['NO₂', 'µg/m³'],
  so2: ['SO₂', 'µg/m³'], o3: ['O₃', 'µg/m³'], co: ['CO', 'mg/m³'],
  nh3: ['NH₃', 'µg/m³'], pb: ['Lead', 'µg/m³'], benzene: ['Benzene', 'µg/m³'],
  bap: ['Benzo(a)pyrene', 'ng/m³'], arsenic: ['Arsenic', 'ng/m³'], nickel: ['Nickel', 'ng/m³'],
  ph: ['pH', 'pH'], oxygen: ['Dissolved oxygen', 'mg/L'], temperature: ['Water temperature', '°C'],
  conductivity: ['Specific conductance', 'µS/cm'], turbidity: ['Turbidity', 'NTU'],
  turbidityFnu: ['Turbidity', 'FNU'], bod: ['Biochemical oxygen demand', 'mg/L'], cod: ['Chemical oxygen demand', 'mg/L'],
  coliform: ['Total coliform', 'MPN/100 mL'], eColi: ['E. coli', 'MPN/100 mL'],
  ammoniaN: ['Ammoniacal nitrogen', 'mg/L as N'], sar: ['Sodium adsorption ratio', 'ratio'],
  boron: ['Boron', 'mg/L'], tds: ['Total dissolved solids', 'mg/L'], laeq: ['Ambient sound', 'dB(A)']
};

const molecularWeights = { no2: 46.0055, so2: 64.066, o3: 48, co: 28.01, nh3: 17.031, benzene: 78.11 };
const airUnits = { 'ng/m3': .001, 'ug/m3': 1, 'mg/m3': 1000, 'g/m3': 1_000_000 };
const canonical = unit => String(unit ?? '').toLowerCase().replace(/[µμ]/g, 'u')
  .replace(/³/g, '3').replace(/\^/g, '').replace(/\s/g, '');

export function normalize(key, raw, unit) {
  if (!(typeof raw === 'number' || (typeof raw === 'string' && raw.trim()))) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= -999 || (value < 0 && key !== 'temperature')) return null;
  const from = canonical(unit);
  const to = canonical(PARAMETERS[key]?.[1]);
  if (to === '' || from === '') return null;
  if (from === to) return { value, flag: null };
  if (airUnits[to] && airUnits[from]) return { value: value * airUnits[from] / airUnits[to], flag: null };
  if (airUnits[to] && molecularWeights[key] && ['ppm', 'ppb'].includes(from)) {
    return {
      value: value * molecularWeights[key] / 24.465 * (from === 'ppm' ? 1000 : 1) / airUnits[to],
      flag: 'Gas converted at 25 °C and 1 atm'
    };
  }
  const waterFactors = { 'ug/l': .001, 'g/l': 1000 };
  if (to === 'mg/l' && waterFactors[from]) return { value: value * waterFactors[from], flag: null };
  if (key === 'ammoniaN' && ['mg/lasn', 'ug/lasn'].includes(from)) {
    return { value: value * (from === 'ug/lasn' ? .001 : 1), flag: null };
  }
  if (key === 'ph' && ['su', 'stdunits', 'standardunits', 'phunits'].includes(from)) return { value, flag: null };
  if (key === 'conductivity' && ['us/cm@25c', 'us/cm@25°c', 'us/cm25c', 'umhos/cm'].includes(from)) return { value, flag: null };
  if (key === 'temperature' && ['degc', 'degreefahrenheit', 'degf', '°f'].includes(from)) {
    return { value: from === 'degc' ? value : (value - 32) * 5 / 9, flag: null };
  }
  if (key === 'laeq' && from === 'dba') return { value, flag: null };
  return null;
}

export function timestamp(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function point(key, raw, unit, time, ref, flags = [], extra = {}) {
  const reading = normalize(key, raw, unit);
  if (!reading || time === null) return null;
  return { time, value: reading.value, ref, flags: [...flags, reading.flag].filter(Boolean), ...extra };
}

export function sortedPoints(points, now) {
  const unique = new Map();
  for (const row of points) {
    if (row && row.time <= now && row.time >= now - 73 * HOUR) unique.set(row.time, row);
  }
  return [...unique.values()].sort((a, b) => a.time - b.time);
}

export function readingSeries(key, provider, station, points, now, discoveryRef) {
  return { key, provider, station, points: sortedPoints(points, now), discoveryRef };
}

export function distance(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function bbox(location, radius) {
  const latDelta = radius / 110.5;
  const extreme = Math.min(90, Math.abs(location.lat) + latDelta);
  const lonDelta = Math.min(180, radius / (111.2 * Math.cos(extreme * Math.PI / 180)));
  const minLat = Math.max(-90, location.lat - latDelta);
  const maxLat = Math.min(90, location.lat + latDelta);
  const west = location.lon - lonDelta;
  const east = location.lon + lonDelta;
  const ranges = lonDelta === 180 ? [[-180, 180]]
    : west < -180 ? [[-180, east], [west + 360, 180]]
    : east > 180 ? [[west, 180], [-180, east - 360]]
    : [[west, east]];
  return ranges.map(([left, right]) => [left, minLat, right, maxLat].map(value => value.toFixed(4)).join(','));
}

export function coordinates(lat, lon) {
  if (lat == null || lon == null || String(lat).trim() === '' || String(lon).trim() === '') return null;
  const a = Number(lat);
  const b = Number(lon);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 ? { lat: a, lon: b } : null;
}

export function latest(series) {
  const hourly = series?.points.at(-1);
  const current = series?.current;
  // A precise sample inside the most recent completed hour remains the latest observation.
  return current && (!hourly || current.time >= (hourly.compareTime ?? hourly.time)) ? current : hourly;
}

export function summary(series, coverage, reason) {
  const measurement = latest(series);
  return {
    key: series.key, provider: series.provider, station: series.station,
    coverage, reason, measurement, discoveryRef: series.discoveryRef
  };
}
