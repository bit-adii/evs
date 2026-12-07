import { stationMap } from './visuals.js';

const $ = selector => document.querySelector(selector);
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const observationTime = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata'
});
let localities = [];
let controller;

async function json(path, signal) {
  const response = await fetch(path, { signal });
  const data = await response.json();
  if (!response.ok) throw Error(data.detail || data.error || 'AQI request failed.');
  return data;
}

function status(message) {
  $('#intel-status').textContent = message;
  $('#intel-status').hidden = !message;
}

function stationLine(result) {
  return result.station.name + ' · ' + result.distanceKm + ' km away';
}

function render(result, place, reference) {
  const card = el('article', null, 'panel intel-profile');
  card.append(el('h3', place.name));
  if (result.status === 'rejected') {
    card.append(el('p', result.reason.message));
    return card;
  }
  const data = result.value;
  const aqi = reference ? data.publishedAqi : data.estimatedAqi;
  if (!aqi) {
    card.append(el('h3', 'AQI unavailable', 'intel-aqi'), el('p', reference
      ? 'The government feed has no recent published AQI from a station within 25 km.'
      : 'This estimate needs at least two recent CPCB station AQIs within 25 km and reported within an hour of one another.'));
    return card;
  }
  const reading = el('div', null, 'aqi-reading');
  reading.append(el('strong', String(aqi.value)), el('span', 'India AQI'));
  const band = [[50,'Good'],[100,'Satisfactory'],[200,'Moderate'],[300,'Poor'],[400,'Very poor'],[500,'Severe']].find(([limit]) => aqi.value <= limit);
  if (band) reading.append(el('span', band[1], 'aqi-category'));
  card.append(reading,
    el('p', reference ? 'Published by CPCB for the nearest reporting station' : 'Locality estimate from CPCB station AQIs'),
    el('p', observationTime.format(new Date(aqi.timestamp)) + ' IST'));
  if (reference) {
    card.append(el('p', stationLine(aqi)));
  } else {
    const details = el('details', null, 'intel-details');
    details.append(el('summary', 'Station inputs and weights'),
      el('p', 'Each station has weight 1/d², where d is the straight-line distance in km, floored at 0.1 km. The result is a weighted average.'));
    const stations = el('ul');
    for (const row of aqi.stations) {
      const weight = (row.weight * 100).toFixed(1);
      stations.append(el('li', stationLine(row) + ' · ' + row.value + ' published AQI · ' + weight + '% weight'));
    }
    details.append(stations);
    card.append(details);
  }
  return card;
}

function selected(input) {
  const term = $(input).value.trim().toLocaleLowerCase();
  return localities.find(place => place.id === term || place.name.toLocaleLowerCase() === term);
}

const fmt = value => Number.isFinite(value) ? value.toLocaleString('en-IN', {maximumFractionDigits: 1}) : 'Unavailable';
const indicators = {aqi:'India AQI', pm25:'PM₂.₅', pm10:'PM₁₀', no2:'Nitrogen dioxide', o3:'Ozone', so2:'Sulphur dioxide', co:'Carbon monoxide', temperature:'Temperature', rain:'Rainfall', windSpeed:'Wind speed'};
const wxUnits = {temperature:'°C', rain:'mm', windSpeed:'km/h'};
let profileResults = [], predictions = [], selectedPlaces = [], governmentStations = [];
const map = stationMap($('#local-map'), point => { $('#map-selection').textContent = point.name; });
function updateMap() {
  if (!selectedPlaces.length) return;
  const layer = $('#map-layer').value;
  const profiles = profileResults.filter(Boolean);
  const points = [...governmentStations, ...profiles.flatMap(p => [...p.stations, ...(p.geography.infrastructure?.markers || []), p.geography.airport])].filter(p => p?.domain === layer);
  const unique = new Map(points.map(p => [p.provider + ':' + p.id, p]));
  map.update(selectedPlaces[1], [{...selectedPlaces[0], domain:'locality'}, ...unique.values()]);
  const kinds = {water:['water'], noise:['road','rail','industrial'], green:['park'], air:[]};
  map.setOverlays(profiles.flatMap(p => p.geography.infrastructure?.overlays || []).filter(s => kinds[layer].includes(s.kind)));
}
$('#map-layer').addEventListener('change', updateMap);

function profileCard(place, result, section) {
  const card = el('article', null, 'panel intel-profile');
  card.append(el('h3', place.name));
  if (result.status === 'rejected') { card.append(el('p', result.reason.message)); return card; }
  const {water, noise, weather, geography} = result.value;
  if (section === 'water') {
    if (!water.sites.length) card.append(el('p', 'No water-quality samples available for a nearby monitored water body.'));
    for (const site of water.sites) {
      const details = el('details', null, 'intel-details');
      details.append(el('summary', site.station.name + ' · ' + fmt(site.distanceKm) + ' km · WQI ' + fmt(site.index?.value)));
      for (const [key, r] of Object.entries(site.readings)) details.append(el('p', key + ' · ' + fmt(r.value) + ' ' + r.unit + ' · ' + observationTime.format(new Date(r.timestamp)) + ' IST'));
      card.append(details);
    }
    return card;
  }
  if (section === 'noise') {
    for (const obs of noise.observations) card.append(el('p', fmt(obs.value) + ' ' + obs.unit + ' · ' + obs.station.name));
    const score = noise.screeningScore;
    if (score) {
      card.append(el('div', fmt(score.value) + '/100', 'intel-aqi'), el('p','Mapped noise-source score'));
      const details = el('details', null, 'intel-details');
      details.append(el('summary','How this score was calculated'), el('p',score.method), el('p','Compared across ' + score.referenceAreas + ' localities · ' + score.confidence + ' confidence'));
      card.append(details);
    }
    if (!noise.observations.length) card.append(el('p', 'No measured sound level available.'));
    return card;
  }
  const list = el('dl');
  function metric(name, value, unit) {
    const row = el('div'); row.append(el('dt', name), el('dd', Number.isFinite(value) ? fmt(value) + ' ' + unit : 'Unavailable')); list.append(row);
  }
  for (const [key, label] of Object.entries({temperature:'Temperature', humidity:'Humidity', rain:'Rain', windSpeed:'Wind', windDirection:'Wind direction', pressure:'Pressure', visibility:'Visibility', cloudCover:'Cloud cover'})) {
    const r = weather.current[key]; metric(label, r?.value, r?.unit || '');
  }
  metric('Green cover (2021)', geography.cover?.greenCover, '%');
  metric('Major road density', geography.infrastructure?.roadDensity, 'km/km²');
  card.append(list);
  return card;
}

for (const [key, name] of Object.entries(indicators)) $('#forecast-key').add(new Option(name, key));
function renderForecast() {
  const root = $('#forecast-results'), key = $('#forecast-key').value;
  const available = predictions.filter(Boolean);
  if (!available.length) { root.textContent = 'Forecast data unavailable.'; return; }
  const dates = [...new Set(available.flatMap(f => f.days.map(d => d.date)))].sort();
  const scroll = el('div', null, 'table-scroll'), table = el('table'), head = table.createTHead().insertRow();
  head.append(el('th','Date'), ...selectedPlaces.map(p => el('th',p.name)));
  const body = table.createTBody(), lines = predictions.map(() => []);
  for (const date of dates) {
    const tr = body.insertRow(); tr.append(el('th', date));
    predictions.forEach((f, i) => {
      const day = f?.days.find(d => d.date === date);
      const r = key === 'aqi' ? day?.aqi : wxUnits[key] ? {value:day?.weather?.[key], unit:wxUnits[key]} : day?.pollutants[key];
      const cell = tr.insertCell();
      cell.textContent = Number.isFinite(r?.value) ? fmt(r.value) + ' ' + r.unit : 'Unavailable';
      if (Number.isFinite(r?.low)) cell.append(el('small', fmt(r.low) + '–' + fmt(r.high) + ' · ' + r.confidence + ' confidence'));
      lines[i].push(r?.value);
    });
  }
  scroll.append(table);
  const chart = el('canvas'); chart.width=800; chart.height=180;
  chart.style.cssText='display:block;width:100%;max-width:800px;height:auto'; chart.setAttribute('aria-label','Forecast trends. Daily values and ranges follow in the table.');
  const ctx=chart.getContext('2d'), values=lines.flat().filter(Number.isFinite);
  const colors=['#18724f','#764798'];
  if(values.length){
    const lo=Math.min(...values), span=Math.max(1,Math.max(...values)-lo);
    lines.forEach((line,i)=>{ctx.strokeStyle=colors[i];ctx.lineWidth=3;ctx.beginPath();let connected=false;
      line.forEach((v,j)=>{if(!Number.isFinite(v)){connected=false;return;} const x=45+710*j/Math.max(1,dates.length-1), y=145-110*(v-lo)/span;
        if(connected)ctx.lineTo(x,y);else ctx.moveTo(x,y);connected=true;});ctx.stroke();});
    ctx.fillStyle='#384c42';ctx.font='14px sans-serif';ctx.fillText(fmt(lo+span),4,35);ctx.fillText(fmt(lo),4,145);
    ctx.fillText(dates[0] || '',45,173);ctx.fillText(dates.at(-1) || '',680,173);
  }
  const legend=el('p'); selectedPlaces.forEach((p,i)=>{const label=el('strong',p.name+'   ');label.style.color=colors[i];legend.append(label);});
  const validation=el('details'); validation.append(el('summary','Training sources and backtesting'));
  predictions.forEach((f,i)=>{if(!f)return; validation.append(el('h4',selectedPlaces[i].name));
    for(const [pollutant,v] of Object.entries(f.validation)) validation.append(el('p', (indicators[pollutant] || pollutant)+' · '+v.model+' · '+v.trainingDays+' training days · '+v.validationSource+' · MAE '+fmt(v.validation.mae)+' · RMSE '+fmt(v.validation.rmse)+' · R² '+fmt(v.validation.r2)));
  });
  root.replaceChildren(el('p','Model predictions using pollution history and Open-Meteo weather. Ranges show forecast uncertainty.'),legend,chart,scroll,validation);
}
$('#forecast-key').addEventListener('change',renderForecast);

function loadEnvironment(places, signal) {
  selectedPlaces=places; profileResults=[]; predictions=[]; governmentStations=[]; updateMap();
  const panels = {water: $('#water-cards'), noise: $('#noise-cards'), weather: $('#environment-cards')};
  for (const panel of Object.values(panels)) panel.textContent='Loading local conditions…';
  $('#forecast-results').textContent='Loading predictions and backtesting results…';
  for (const endpoint of ['environment','forecast']) {
    Promise.allSettled(places.map(p=>json('/api/localities/'+p.id+'/'+endpoint,signal))).then(results=>{
      if(signal.aborted)return;
      if(endpoint==='forecast'){predictions=results.map(r=>r.value);renderForecast();return;}
      profileResults=results.map(r=>r.value);
      for (const [section, panel] of Object.entries(panels)) {
        panel.replaceChildren(...results.map((r,i)=>profileCard(places[i],r,section)));
      }
      updateMap();
    });
  }
}

async function compare() {
  const first = selected('#reference');
  const second = selected('#target');
  if (!first || !second || first.id === second.id) {
    status('Choose two different Bengaluru localities from the list.');
    return;
  }
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  const page = new URL(window.location.href);
  page.searchParams.set('reference', first.id);
  page.searchParams.set('target', second.id);
  history.replaceState(null, '', page);
  status('Loading government AQI…');
  $('#compare-cards').replaceChildren();
  const places = [first, second];
  loadEnvironment(places, signal);
  const results = await Promise.allSettled(places.map(place => json('/api/localities/' + place.id + '/cpcb-air-quality', signal)));
  if (signal.aborted) return;
  governmentStations = results.flatMap(r => [r.value?.publishedAqi, ...(r.value?.estimatedAqi?.stations || [])]).filter(Boolean).map(r => ({...r.station, domain:'air', provider:'CPCB', km:r.distanceKm}));
  updateMap();
  status('');
  $('#compare-cards').replaceChildren(...results.map((result, index) => render(result, places[index], index === 0)));
}

$('#compare-form').addEventListener('submit', event => { event.preventDefault(); void compare(); });

const menu = $('#menu-toggle');
function toggleMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  $('#section-nav').classList.toggle('open', open);
}
menu.addEventListener('click', () => toggleMenu(menu.getAttribute('aria-expanded') !== 'true'));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') { toggleMenu(false); menu.focus(); }
});
for (const link of document.querySelectorAll('nav a[href^="#"], a[data-layer]')) {
  link.addEventListener('click', () => {
    toggleMenu(false);
    if (link.dataset.layer) { $('#map-layer').value = link.dataset.layer; updateMap(); }
  });
}
const sectionLinks = [...document.querySelectorAll('#section-nav a')];
function highlightSection() {
  const current = sectionLinks.filter(link => $(link.hash).getBoundingClientRect().top <= 100).at(-1) ?? sectionLinks[0];
  for (const link of document.querySelectorAll('nav a[href^="#"]')) {
    if (link.hash === current.hash) link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('scroll', highlightSection, {passive:true});
highlightSection();

try {
  const directory = await json('/api/localities');
  localities = directory.localities;
  $('#locality-options').replaceChildren(...localities.map(place => el('option', place.name)));
  const params = new URLSearchParams(window.location.search);
  for (const [field, fallback] of [['reference', 'koramangala'], ['target', 'yelahanka']]) {
    const place = localities.find(item => item.id === params.get(field)) ?? localities.find(item => item.id === fallback);
    if (place) $('#' + field).value = place.name;
  }
  $('#compare-form button').disabled = false;
  await compare();
} catch (error) {
  status(error.message);
}
