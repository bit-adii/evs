import { PARAMETERS, WATER_PROFILES } from '/data.js';
import { gauge, stationMap, trendChart } from './visuals.js';

const paths = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  pin: '<path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  map: '<path d="m9 18-6 3V6l6-3 6 3 6-3v15l-6 3zM9 3v15m6-12v15"/>',
  trend: '<path d="M3 4v16h18M7 15l4-5 4 2 5-6"/>',
  file: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>',
  shield: '<path d="M12 22s7-3 7-9V5l-7-3-7 3v8c0 6 7 9 7 9Z"/><path d="m9 12 2 2 4-5"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>',
  pulse: '<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  locator: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2-5.3L21 10m0-6v6h-6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  external: '<path d="M13 5h6v6m0-6-8 8m6 0v6H5V7h6"/>',
  air: '<path d="M3 8h11a2.5 2.5 0 1 0-2.5-2.5M2 12h17a2 2 0 1 0-2-2M4 16h10a2.5 2.5 0 1 1-2.5 2.5"/>',
  water: '<path d="M12 3s-6 7-6 11a6 6 0 0 0 12 0c0-4-6-11-6-11zm-3 12c0 1.8 1.1 3 3 3"/>',
  noise: '<path d="M3 10v4m4-7v10m5-14v18m5-14v10m4-7v4"/>'
};
const $ = selector => document.querySelector(selector);
const node = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
};
function insertIcon(el, name) {
  el.dataset.icon = name;
  el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths[name] + '</svg>';
  return el;
}
document.querySelectorAll('[data-icon]').forEach(el => insertIcon(el, el.dataset.icon));

const domains = { air: 'Air quality', water: 'Water quality', noise: 'Noise levels' };
const coverageLabels = { ground: 'Ground', 'ground-far': 'Ground-far', model: 'Model', none: 'No data' };
const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const time = value => value == null ? '—' : timeFmt.format(new Date(value));
const number = value => value == null ? '—' : fmt.format(value);
const readable = (key, value) => number(value) + (value == null ? '' : ' ' + PARAMETERS[key][1]);
const age = value => {
  const minutes = Math.max(0, Math.floor((Date.now() - value) / 60_000));
  return minutes < 1 ? 'Just now' : minutes < 60 ? minutes + ' min ago' : Math.floor(minutes / 60) + ' h ago';
};
const chip = (type, label = coverageLabels[type]) => node('span', 'chip ' + type, label);
const verdict = value => chip(value.includes('Outside') || value.includes('Above') ? 'bad'
  : value === 'Insufficient data' ? 'none' : 'ground', value);
const coords = ({ lat, lon }) => Math.abs(lat).toFixed(4) + '° ' + (lat >= 0 ? 'N' : 'S') + ', '
  + Math.abs(lon).toFixed(4) + '° ' + (lon >= 0 ? 'E' : 'W');

let place;
let zone = 'residential';
let snapshot = null;
let activeRequest;
let searchRequest;
let activeDomain = 'air';
let traceIds = [];
let locationAction = 0;
let picking = false;
const waterProfile = $('#water-profile');
waterProfile.replaceChildren(...Object.entries(WATER_PROFILES).map(([key, label]) => new Option(label, key)));

const map = stationMap($('#map'), (point, stationCount) => {
  const user = point.id === 'user';
  const heading = node('strong', '', point.name);
  const detail = node('span', '', user ? coords(point) + ' · ' + stationCount + ' station or model markers'
    : point.provider + (point.provider.includes('CAMS') ? ' · Model grid point' : ' · ' + number(point.km) + ' km away')
      + ' · ' + (point.selected ? 'Selected source' : 'Discovered'));
  if (point.license) {
    const link = node('a', '', point.license.name);
    link.href = point.license.url;
    link.target = '_blank';
    link.rel = 'noopener';
    detail.append(document.createTextNode(' · ' + point.attribution + ' · '), link);
  }
  $('#station-detail').replaceChildren(heading, detail);
});
const chart = trendChart($('#chart'), detail => {
  const box = $('#chart-info');
  if (!detail) { box.replaceChildren(); return; }
  const { value, line } = detail;
  box.replaceChildren(node('span', '', time(value.time) + ' · ' + readable(line.key, value.value) + ' · ' + line.provider),
    traceButton([line.discoveryRef, value.ref], 'Source request'));
});

function notice(message = '') {
  $('#notice').textContent = message;
  $('#notice').hidden = !message;
}

function topStatus(label, state) {
  const status = $('#status');
  status.dataset.state = state;
  status.lastElementChild.textContent = label;
}

async function fetchJson(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

async function load(location = place, refresh = false) {
  if (!location) return;
  activeRequest?.abort();
  locationAction++;
  setMapPicker(false);
  const request = new AbortController();
  activeRequest = request;
  place = location;
  snapshot = null;
  traceIds = [];
  notice();
  $('#place-name').textContent = place.name;
  $('#place-coords').textContent = 'Bengaluru · ' + coords(place);
  $('#download').disabled = true;
  $('#updated').textContent = 'Checking live sources…';
  topStatus('Checking sources', 'loading');
  map.update(place, []);
  render();
  const selection = place.id ? { area: place.id } : { lat: place.lat, lon: place.lon, scope: 'bengaluru' };
  const query = new URLSearchParams({ ...selection, zone, refresh: refresh ? '1' : '0' });
  const pageUrl = new URL(window.location.href);
  if (place.id) pageUrl.searchParams.set('area', place.id);
  else pageUrl.searchParams.delete('area');
  const intelligence = $('#intel-link');
  if (intelligence) intelligence.href = '/intelligence' + (place.id ? '?target=' + encodeURIComponent(place.id) : '');
  history.replaceState(null, '', pageUrl);
  try {
    const report = await fetchJson('/api/monitor?' + query, request.signal);
    if (activeRequest !== request) return;
    snapshot = report;
    $('#updated').textContent = 'Checked ' + shortTime.format(new Date(report.generatedAt));
    $('#download').disabled = false;
    const available = Object.values(snapshot.coverage).filter(domain => domain.coverage !== 'none').length;
    topStatus(available === 3 ? 'Sources available' : available ? 'Limited coverage' : 'No readings available', available === 3 ? 'ok' : 'limited');
    if (!report.auditSaved) notice('The fetch log is available here for this snapshot. The server could not save it to disk.');
    map.update(place, report.stations);
  } catch (error) {
    if (activeRequest !== request || error.name === 'AbortError') return;
    $('#updated').textContent = 'Check failed';
    topStatus('Report unavailable', 'limited');
    notice(error.message || 'EnvMon could not load this report.');
  }
  render();
}

function cards() {
  const output = Object.entries(domains).map(([domain, title]) => {
    const source = snapshot?.coverage[domain];
    const available = source?.readings.filter(item => item.measurement) ?? [];
    const aqi = snapshot?.aqi;
    const first = (domain === 'water' ? available.find(item => item.key === 'ph') : null) ?? available[0];
    const airIndex = domain === 'air' && aqi?.value != null;
    const metricValue = airIndex ? aqi.value : first?.measurement.value;
    const defaultCaption = domain === 'air' ? 'India AQI' : domain === 'water' ? 'Monitoring station' : 'Ambient sound';
    const metric = node('div', 'metric' + (metricValue == null ? ' unavailable' : ''), number(metricValue));
    if (metricValue != null) metric.append(node('small', '', airIndex ? ' / 500' : ' ' + PARAMETERS[first.key][1]));
    const label = airIndex ? aqi.category + ' · ' + PARAMETERS[aqi.dominant][0]
      : first ? PARAMETERS[first.key][0] : defaultCaption;
    const titleRow = node('div', 'card-head');
    const badge = source ? chip((airIndex ? aqi.coverage : first?.coverage) ?? source.coverage) : chip('none', 'Checking');
    if (source?.reason) badge.title = (airIndex ? aqi.reason : first?.reason) || source.reason;
    titleRow.append(insertIcon(node('span', 'domain-icon ' + domain), domain), node('h3', '', title), badge);
    const mainRow = node('div', 'card-main');
    const values = node('div');
    values.append(metric, node('p', 'metric-caption', label));
    mainRow.append(values);
    if (domain === 'air') {
      const canvas = node('canvas', 'gauge');
      canvas.width = 200;
      canvas.height = 114;
      canvas.setAttribute('aria-hidden', 'true');
      gauge(canvas, airIndex ? aqi.value : null);
      mainRow.append(canvas);
    }
    const detail = node('div', 'card-detail');
    const selectedStation = airIndex ? aqi.station : first?.station;
    if (metricValue != null) {
      const text = airIndex ? (aqi.mode === 'model' ? 'Estimated India AQI · CAMS' : aqi.station.name + ' · ' + number(aqi.station.km) + ' km')
        + ' · ' + age(aqi.time)
        : (first.coverage === 'model' ? 'CAMS estimate' : selectedStation.name + ' · ' + number(selectedStation.km) + ' km')
          + ' · ' + age(first.measurement.time);
      detail.append(node('span', '', text));
      if (domain === 'air' && !airIndex) detail.append(node('span', '', 'India AQI needs more complete data.'));
      if (first?.measurement.flags.length && !airIndex) detail.append(node('span', '', first.measurement.flags.join(' · ')));
      detail.append(traceButton(airIndex ? aqi.refs : [first.discoveryRef, first.measurement.ref, selectedStation?.metadataRef], 'Trace'));
    } else {
      detail.append(node('span', '', source?.reason || 'Checking the latest available sources.'));
    }
    if (metricValue != null && source?.reason) detail.append(node('span', 'coverage-reason', source.reason));
    if (domain === 'air' && aqi) {
      const aqiButton = node('button', 'link-button', 'AQI calculation');
      aqiButton.type = 'button';
      aqiButton.addEventListener('click', () => showAqi(aqi));
      detail.append(aqiButton);
    }
    const detailsLink = node('a', 'link-button', 'Readings');
    detailsLink.href = '#compliance';
    detailsLink.addEventListener('click', () => {
      selectDomain(domain);
      $('#reading-details').open = true;
    });
    detail.append(detailsLink);
    const card = node('article', 'coverage-card');
    card.append(titleRow, mainRow, detail);
    return card;
  });
  $('#coverage').replaceChildren(...output);
}

function trendOptions() {
  const select = $('#trend-parameter');
  const previous = select.value;
  const domain = $('#trend-domain').value;
  const observed = [...new Set(snapshot?.trends[domain].map(series => series.key) ?? [])];
  const defaults = { air: ['pm25', 'pm10', 'no2', 'o3', 'so2', 'co'], water: ['ph', 'oxygen', 'temperature'], noise: ['laeq'] };
  const keys = observed.length ? observed : defaults[domain];
  select.replaceChildren(...keys.map(key => new Option(PARAMETERS[key][0], key)));
  if (keys.includes(previous)) select.value = previous;
  updateChart();
}

function updateChart() {
  const domain = $('#trend-domain').value;
  const key = $('#trend-parameter').value;
  const lines = snapshot?.trends[domain].filter(series => series.key === key) ?? [];
  const shown = chart.update(lines, snapshot ? Date.parse(snapshot.generatedAt) : Date.now(), Number($('#trend-window').value));
  const empty = $('#chart-empty');
  empty.hidden = shown;
  empty.lastElementChild.textContent = snapshot ? 'No readings in this time window' : 'Waiting for source data';
  if (shown) {
    const comparison = lines.some(line => line.coverage !== 'model');
    $('#chart-info').append(node('span', '', PARAMETERS[key][1] + ' · ' + lines.map(line =>
      line.coverage === 'model' ? 'CAMS at ' + (comparison ? 'station' : 'selected area') : line.station.name).join(' / ')));
  }
}

function traceButton(ids, label = 'Fetch log') {
  const valid = [...new Set((ids ?? []).filter(Boolean))];
  if (!valid.length) return node('span');
  const button = node('button', 'link-button', label);
  button.type = 'button';
  button.addEventListener('click', () => {
    button.closest('dialog')?.close();
    traceIds = valid;
    renderLog();
    $('#sources').scrollIntoView();
    $('#clear-trace').focus({ preventScroll: true });
  });
  return button;
}

function emptyRow(count, label) {
  const tr = node('tr');
  const td = node('td', 'quiet', label);
  td.colSpan = count;
  tr.append(td);
  return tr;
}

function cell(value, note) {
  const td = node('td');
  td.append(value instanceof Node ? value : document.createTextNode(value ?? ''));
  if (note) td.append(node('small', '', note));
  return td;
}

function showAqi(aqi) {
  $('#aqi-source').textContent = aqi.value == null ? 'AQI unavailable'
    : aqi.value + ' / 500 · ' + aqi.category + ' · ' + coverageLabels[aqi.coverage]
      + (aqi.mode === 'ground' ? ' · ' + aqi.station.name + ' · ' + number(aqi.station.km) + ' km' : ' · Open-Meteo / CAMS');
  $('#aqi-explanation').textContent = aqi.value == null ? aqi.reason : [
    'The highest single-source sub-index determines the AQI.',
    aqi.reason, aqi.mode === 'model' ? 'Bengaluru’s CAMS global model has roughly 45 km native resolution.' : ''
  ].filter(Boolean).join(' ');
  $('#aqi-subindex-table').hidden = !aqi.subIndices.length;
  $('#aqi-subindex-body').replaceChildren(...aqi.subIndices.map(item => {
    const row = node('tr');
    row.append(cell(PARAMETERS[item.key][0], item.key === aqi.dominant ? 'Dominant pollutant' : ''),
      cell(readable(item.key, item.sample)), cell(item.hours + ' h mean', item.count + ' of ' + item.required + ' required hours'),
      cell(number(item.score)), cell(traceButton(item.refs)));
    return row;
  }));
  $('#aqi-dialog').showModal();
}

function selectDomain(domain) {
  activeDomain = domain;
  for (const button of $('#compliance-tabs').children) button.setAttribute('aria-pressed', String(button.dataset.domain === domain));
  $('#zone-control').hidden = domain !== 'noise';
  $('#water-profile-control').hidden = domain !== 'water';
  renderCompliance();
}

function renderCompliance() {
  const message = {
    air: 'Short-term comparisons use the displayed averaging window. Model rows use estimated concentrations.',
    water: 'CPCB classes use one assessment station. BIS rows cover selected drinking-water criteria and cannot certify potability.',
    noise: 'Leq represents an entire local day or night period. Indian limits are comparison benchmarks outside India.'
  };
  $('#compliance-note').textContent = message[activeDomain];
  const classes = $('#water-classes');
  classes.hidden = activeDomain !== 'water' || !snapshot;
  classes.className = 'class-grid';
  if (!classes.hidden) {
    classes.replaceChildren(...[...snapshot.waterClasses, snapshot.bisProfile].filter(item =>
      item && (waterProfile.value === 'all' || item.profile === waterProfile.value)).map(item => {
      const box = node('article', 'class-box');
      const origin = item.station ? item.station.name + ' · ' + number(item.station.km) + ' km' : 'Assessment station unavailable';
      box.append(node('h3', '', item.standard), node('p', '', item.use),
        node('p', '', item.checked + ' of ' + item.total + ' criteria measured · ' + origin), verdict(item.status));
      return box;
    }));
  }
  const rows = snapshot?.compliance.filter(item => item.domain === activeDomain
    && (activeDomain !== 'water' || waterProfile.value === 'all' || item.profile === waterProfile.value)) ?? [];
  $('#compliance-body').replaceChildren(...(rows.length ? rows.map(item => {
    const row = node('tr');
    const source = node('div');
    source.append(chip(item.coverage));
    if (item.provider) source.append(node('small', '', item.provider + (item.station && item.coverage !== 'model'
      ? ' · ' + item.station.name + ' · ' + number(item.station.km) + ' km' : '')));
    if (item.refs.length) source.append(traceButton(item.refs));
    const quality = [item.note, ...(item.flags ?? []), ...(item.sensorFlags ?? [])];
    if (item.coverage === 'model') quality.push('Model estimate compared with benchmark');
    if (item.sensorChecks === 0) quality.push('Insufficient history for sensor checks');
    else if (item.sensorChecks && !item.sensorFlags?.length) quality.push(item.sensorChecks + ' sensor checks, no flags');
    if (item.pairedHours != null) quality.push(item.pairedHours + ' matched model hours');
    const comparison = item.coverage === 'model' && item.sample != null
      ? chip('model', item.status + ' · model') : verdict(item.status);
    row.append(cell(node('strong', '', item.standard), PARAMETERS[item.key][0]),
      cell(item.window, item.time ? time(item.time) + ' · ' + age(item.time) : ''),
      cell(readable(item.key, item.sample)), cell(item.limit + ' ' + item.unit), cell(comparison, quality.filter(Boolean).join(' · ')), cell(source));
    return row;
  }) : [emptyRow(6, 'Benchmark comparisons appear after the source check.')]));
  const readings = snapshot?.coverage[activeDomain].readings ?? [];
  $('#reading-body').replaceChildren(...(readings.length ? readings.map(item => {
    const tr = node('tr');
    const measurement = item.measurement;
    const station = item.station;
    const remarks = [item.reason, ...(measurement?.flags ?? []), station?.license ? station.attribution + ' · ' + station.license.name : '']
      .filter(Boolean).join(' · ');
    tr.append(cell(node('strong', '', PARAMETERS[item.key][0])),
      cell(readable(item.key, measurement?.value), measurement ? time(measurement.time) + ' · ' + age(measurement.time) : ''),
      cell(item.provider ?? '—', station ? station.name + (item.coverage === 'model' ? '' : ' · ' + number(station.km) + ' km') : ''),
      cell(chip(item.coverage), remarks), cell(traceButton([item.discoveryRef, measurement?.ref, station?.metadataRef])));
    return tr;
  }) : [emptyRow(5, 'Latest readings appear after the source check.')]));
}

function renderQuality() {
  const validation = snapshot?.quality.validation ?? [];
  const anomalies = snapshot?.quality.anomalies ?? [];
  const checks = snapshot?.quality.checks ?? [];
  const evaluated = checks.filter(row => row.checks.length).length;
  const agreement = node('article', 'quality-box');
  agreement.append(node('h3', '', 'Ground-to-model agreement'));
  if (!validation.length) agreement.append(node('p', '', 'Comparison requires recent air station readings and matching CAMS estimates.'));
  for (const row of validation) {
    const item = node('div');
    const unit = PARAMETERS[row.key][1];
    item.append(node('strong', '', PARAMETERS[row.key][0] + ' · ' + row.station.name),
      node('p', '', row.count + ' paired hours · ' + (row.reason ?? 'Bias ' + number(row.bias) + ', MAE ' + number(row.mae) + ', RMSE ' + number(row.rmse) + ' ' + unit)),
      traceButton(row.refs));
    agreement.append(item);
  }
  const flags = node('article', 'quality-box');
  flags.append(node('h3', '', 'Sensor anomaly flags'));
  flags.append(node('p', '', evaluated ? evaluated + ' of ' + checks.length + ' station series had enough history for at least one check.'
    : 'Recent station history is insufficient to run anomaly checks.'));
  if (evaluated && !anomalies.length) flags.append(node('p', '', 'No flags from the checks that ran.'));
  for (const row of anomalies) {
    const item = node('div');
    item.append(node('strong', '', row.type + ' · ' + PARAMETERS[row.key][0]),
      node('p', '', row.station.name + ' · ' + row.detail), traceButton(row.refs));
    flags.append(item);
  }
  $('#quality-content').replaceChildren(agreement, flags);
}

function renderLog() {
  const entries = (snapshot?.logs ?? []).filter(row => !traceIds.length || traceIds.includes(row.id));
  $('#trace-controls').hidden = !traceIds.length;
  $('#trace-caption').textContent = entries.length + ' matching upstream requests';
  $('#fetch-body').replaceChildren(...(entries.length ? entries.map(item => {
    const row = node('tr');
    const detail = Object.entries(item.request).map(([key, value]) => key + '=' + value).join(' · ');
    row.append(cell(node('strong', '', item.provider), item.id.slice(0, 8)), cell(item.method + ' ' + item.endpoint, detail),
      cell(time(item.at)), cell(chip(item.outcome === 'OK' ? 'ground' : 'bad', item.outcome)), cell(item.ms + ' ms'));
    return row;
  }) : [emptyRow(5, 'No upstream requests to display.')]));
}

function render() {
  cards();
  trendOptions();
  renderCompliance();
  renderQuality();
  renderLog();
  if (snapshot) {
    const links = [...snapshot.sources, ['OpenAQ', 'https://docs.openaq.org/'], ['Open-Meteo / CAMS', 'https://open-meteo.com/en/docs/air-quality-api'],
      ['AirGradient public monitoring data', 'https://www.airgradient.com/air-quality-api'], ['USGS Water Data', 'https://api.waterdata.usgs.gov/docs/'],
      ['Bengaluru ward data', 'https://github.com/urbanmorph/notf'], ['GeoNames place coordinates', 'https://www.geonames.org/'], ['OpenStreetMap boundary data', 'https://www.openstreetmap.org/copyright']];
    $('#reference-links').replaceChildren(...links.map(([label, href]) => {
      const link = node('a', '', label);
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener';
      return link;
    }));
  }
}

$('#compliance-tabs').addEventListener('click', event => {
  const domain = event.target.dataset.domain;
  if (domain) selectDomain(domain);
});
waterProfile.addEventListener('change', renderCompliance);
$('#clear-trace').addEventListener('click', () => { traceIds = []; renderLog(); });
$('#trend-domain').addEventListener('change', trendOptions);
$('#trend-parameter').addEventListener('change', updateChart);
$('#trend-window').addEventListener('change', updateChart);
$('#zone').addEventListener('change', event => { zone = event.target.value; load(); });
$('#refresh').addEventListener('click', () => { if (place) load(place, true); else initializeAreas(); });
$('#download').addEventListener('click', async () => {
  const report = snapshot;
  if (!report) return;
  const button = $('#download');
  button.disabled = true;
  try {
    const response = await fetch('/api/reports/' + report.id + '.pdf?' + new URLSearchParams({ waterProfile: waterProfile.value }));
    if (!response.ok) throw new Error((await response.json()).error);
    const url = URL.createObjectURL(await response.blob());
    const link = node('a');
    link.href = url;
    link.download = 'EnvMon-' + report.id.slice(0, 8) + '.pdf';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (error) { notice(error.message || 'PDF export failed.'); }
  finally { if (snapshot === report) button.disabled = false; }
});

const locationDialog = $('#location-dialog');
$('#location-open').addEventListener('click', () => {
  locationAction++;
  setMapPicker(false);
  $('#coordinates-feedback').hidden = true;
  locationDialog.showModal();
});
for (const id of ['method-open', 'references-open']) $('#' + id).addEventListener('click', () => $('#method-dialog').showModal());
document.querySelectorAll('[data-close]').forEach(el => el.addEventListener('click', () => $('#' + el.dataset.close).close()));
function choosePlace(location) {
  locationDialog.close();
  load(location);
}
function areaButton(area) {
  const button = node('button', 'button outline', area.name);
  button.type = 'button';
  button.addEventListener('click', () => choosePlace(area));
  return button;
}

async function resolvePoint({ lat, lon }) {
  const result = await fetchJson('/api/areas?' + new URLSearchParams({ lat, lon }));
  return result.place;
}

$('#coordinates-form').addEventListener('submit', async event => {
  event.preventDefault();
  const values = new FormData(event.currentTarget);
  const feedback = $('#coordinates-feedback');
  const action = ++locationAction;
  feedback.hidden = false;
  feedback.textContent = 'Checking this point…';
  try {
    const location = await resolvePoint({ lat: values.get('lat'), lon: values.get('lon') });
    if (action === locationAction && locationDialog.open) choosePlace(location);
  } catch (error) {
    if (action === locationAction && locationDialog.open) feedback.textContent = error.message;
  }
});
$('#area-form').addEventListener('submit', async event => {
  event.preventDefault();
  searchRequest?.abort();
  const request = new AbortController();
  searchRequest = request;
  const feedback = $('#search-feedback');
  const results = $('#search-results');
  feedback.textContent = 'Searching…';
  results.replaceChildren();
  try {
    const result = await fetchJson('/api/search?' + new URLSearchParams({ q: $('#area-search').value }), request.signal);
    if (searchRequest !== request) return;
    feedback.textContent = result.places.length ? '' : 'No matching area. Try another spelling or pick a point on the map.';
    results.replaceChildren(...result.places.map(areaButton));
  } catch (error) { if (searchRequest === request && error.name !== 'AbortError') feedback.textContent = error.message; }
});
$('#locate').addEventListener('click', () => {
  if (!navigator.geolocation) { notice('Geolocation is unavailable. Choose an area or pick a point on the map.'); return; }
  setMapPicker(false);
  notice('Requesting your location…');
  const action = ++locationAction;
  navigator.geolocation.getCurrentPosition(async result => {
    if (action !== locationAction) return;
    try {
      const location = await resolvePoint({ lat: result.coords.latitude, lon: result.coords.longitude });
      if (action === locationAction) load(location);
    } catch (error) {
      if (action === locationAction) notice(error.message);
    }
  }, () => {
    if (action === locationAction) notice('Your location could not be retrieved. Choose an area or pick a point on the map.');
  }, { timeout: 12_000, maximumAge: 300_000 });
});

const pickButton = $('#pick-point');
const pickMessage = $('#map-pick-message');
function setMapPicker(enabled) {
  picking = enabled;
  pickButton.setAttribute('aria-pressed', String(enabled));
  pickButton.lastElementChild.textContent = enabled ? 'Cancel selection' : 'Pick a point';
  pickMessage.hidden = !enabled;
  if (enabled) pickMessage.textContent = 'Click or tap a point. With the map focused, press Enter to select its centre.';
  map.setPicker(enabled ? async position => {
    const action = ++locationAction;
    pickMessage.textContent = 'Checking this point…';
    try {
      const location = await resolvePoint(position);
      if (action === locationAction && picking) load(location);
    } catch (error) {
      if (action === locationAction && picking) pickMessage.textContent = error.message;
    }
  } : null);
}
function changeMapPicker(enabled) {
  locationAction++;
  setMapPicker(enabled);
  if (enabled) $('#map').focus({ preventScroll: true });
}
pickButton.addEventListener('click', () => changeMapPicker(!picking));
$('#pick-from-dialog').addEventListener('click', () => {
  locationDialog.close();
  $('#stations').scrollIntoView();
  changeMapPicker(true);
});
$('#map').addEventListener('keydown', event => {
  if (event.key === 'Escape' && picking) {
    changeMapPicker(false);
    pickButton.focus();
  }
});

let loadingAreas = false;
async function initializeAreas() {
  if (loadingAreas) return;
  loadingAreas = true;
  try {
    const area = new URLSearchParams(window.location.search).get('area');
    const query = area ? '?' + new URLSearchParams({ area }) : '';
    const directory = await fetchJson('/api/areas' + query);
    $('#presets').replaceChildren(...directory.popular.map(areaButton));
    if (!place) load(directory.selected ?? directory.initial);
  } catch (error) {
    topStatus('Area list unavailable', 'limited');
    notice(error.message);
  } finally {
    loadingAreas = false;
  }
}
const navLinks = [...document.querySelectorAll('.nav a')];
for (const link of navLinks) link.addEventListener('click', () => navLinks.forEach(item => {
  item.classList.toggle('active', item === link);
  if (item === link) item.setAttribute('aria-current', 'location');
  else item.removeAttribute('aria-current');
}));
initializeAreas();
