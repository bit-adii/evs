import { PARAMETERS, WATER_PROFILES } from './data.js';

const printable = value => String(value ?? '').replace(/[₀-₉]/g, char => String(char.charCodeAt(0) - 8320))
  .replace(/[µμ]/g, 'u').replace(/³/g, '3').replace(/²/g, '2').replace(/°/g, ' deg ')
  .replace(/≤/g, '<=').replace(/≥/g, '>=').replace(/[·–—]/g, '-')
  .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
  .normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\x20-\x7E]/g, '?');
const escaped = value => printable(value).replace(/[\\()]/g, '\\$&');
const format = value => value == null ? 'Unavailable' : Number(value.toFixed(3)).toString();
const date = value => value == null ? '' : new Date(value).toISOString();
const refs = values => [...new Set(values)].map(value => value.slice(0, 8)).join(', ') || 'none';

function wrap(value, width = 49) {
  const lines = [];
  let remainder = printable(value);
  while (remainder) {
    let used = 0;
    let end = 0;
    let space = -1;
    for (const char of remainder) {
      const size = 'mwMW@%&'.includes(char) ? 1.04
        : " .,;:!|ijl'()".includes(char) ? .37 : /[A-Z]/.test(char) ? .82 : .66;
      if (used + size > width) break;
      if (char === ' ') space = end;
      used += size;
      end++;
    }
    if (end < remainder.length && space > 0) end = space;
    lines.push(remainder.slice(0, end));
    remainder = remainder.slice(end).trimStart();
  }
  return lines;
}

function reportLines(report, profile) {
  const items = [];
  const heading = value => items.push({ title: true, lines: wrap(value, 37) });
  const line = (...values) => items.push({ lines: values.flatMap(value => wrap(value)) });
  heading(report.location.name);
  line(report.location.lat.toFixed(4) + ', ' + report.location.lon.toFixed(4) + ' | ' + date(report.generatedAt));
  line('Snapshot ' + report.id + ' | Noise zone: ' + report.zone);
  line('Water profile: ' + WATER_PROFILES[profile]);
  line('Values are compared against specific averaging windows and benchmarks. Model results are estimates. The water criteria cover only measured parameters.');
  heading('India Air Quality Index');
  const aqi = report.aqi;
  line(aqi.value == null ? aqi.reason
    : aqi.value + ' / 500 | ' + aqi.category + ' | Dominant: ' + PARAMETERS[aqi.dominant][0]
      + ' | ' + aqi.coverage + ' | ' + (aqi.provider ?? '') + ' | Fetches ' + refs(aqi.refs));
  if (aqi.value != null && aqi.station) {
    if (aqi.mode === 'ground') line(aqi.station.name + ' | Distance ' + format(aqi.station.km) + ' km | Latest input ' + date(aqi.time));
    else line('Model grid point ' + aqi.station.lat.toFixed(4) + ', ' + aqi.station.lon.toFixed(4) + ' | Latest input ' + date(aqi.time));
  }
  if (aqi.coverage === 'model' && aqi.reason) line(aqi.reason);
  if (aqi.coverage === 'model' && report.location.name.endsWith(', Bengaluru')) {
    line('For Bengaluru, the underlying CAMS global model has roughly 45 km native resolution. The estimate describes broad conditions.');
  }
  for (const sub of aqi.subIndices) {
    line(PARAMETERS[sub.key][0] + ': ' + sub.score + ' | ' + format(sub.sample) + ' ' + PARAMETERS[sub.key][1]
      + ' | ' + sub.hours + ' h mean | ' + sub.count + ' of ' + sub.required + ' required hours | Fetches ' + refs(sub.refs));
  }
  for (const [key, domain] of Object.entries(report.coverage)) {
    heading(key[0].toUpperCase() + key.slice(1) + ' coverage: ' + domain.coverage.toUpperCase());
    line(domain.reason);
    for (const item of domain.readings.filter(row => row.measurement)) {
      const { measurement: p, station } = item;
      const [name, unit] = PARAMETERS[item.key];
      const source = station && item.coverage !== 'model' ? station.name + ', ' + station.km.toFixed(1) + ' km | ' : '';
      line(name + ': ' + format(p.value) + ' ' + unit + ' | ' + item.coverage + ' | ' + date(p.time) + ' | '
        + item.provider + ' | ' + source + 'Fetches ' + refs([p.ref, item.discoveryRef, station?.metadataRef].filter(Boolean)));
      if (p.flags.length) line('Quality: ' + p.flags.join(' | '));
      if (station?.license) line('Attribution: ' + station.attribution + ' via ' + station.provider + ' | ' + station.license.name + ' | ' + station.license.url);
    }
  }
  heading('Benchmark comparisons');
  for (const row of report.compliance) {
    if (row.domain === 'water' && profile !== 'all' && row.profile !== profile) continue;
    const sample = row.sample == null ? 'Unavailable' : format(row.sample) + ' ' + row.unit;
    const evidence = [row.note, row.time ? date(row.time) : null, row.provider,
      row.station && row.coverage !== 'model' ? row.station.name + ', ' + format(row.station.km) + ' km' : null,
      ...(row.flags ?? []), ...(row.sensorFlags ?? [])].filter(Boolean);
    if (row.coverage === 'model') evidence.push('Model estimate compared with benchmark');
    if (row.sensorChecks === 0) evidence.push('Insufficient history for sensor checks');
    else if (row.sensorChecks && !row.sensorFlags?.length) evidence.push(row.sensorChecks + ' sensor checks, no flags');
    if (row.pairedHours != null) evidence.push(row.pairedHours + ' paired ground and model hours');
    line(row.standard + ' | ' + PARAMETERS[row.key][0] + ' | ' + row.window + ' | ' + sample + ' / ' + row.limit + ' '
      + row.unit + ' | ' + row.status + (row.refs.length ? ' | ' + row.coverage + ' | Fetches ' + refs(row.refs) : ''),
    evidence.join(' | '));
  }
  heading('Water profile assessment');
  for (const row of [...report.waterClasses, report.bisProfile].filter(row => row && (profile === 'all' || row.profile === profile))) {
    line(row.standard + ' | ' + row.use + ' | ' + row.checked + '/' + row.total
      + ' measured criteria | ' + row.status + (row.station ? ' | ' + row.station.name : ''));
  }
  heading('Data quality');
  if (!report.quality.validation.length) line('Ground-to-model validation requires live ground data.');
  for (const row of report.quality.validation) {
    line(PARAMETERS[row.key][0] + ' | ' + row.station.name + ' | ' + row.count + ' paired hours | '
      + (row.reason ?? 'Bias ' + format(row.bias) + ', MAE ' + format(row.mae) + ', RMSE ' + format(row.rmse) + ' ' + PARAMETERS[row.key][1])
      + ' | Fetches ' + refs(row.refs));
  }
  if (!report.quality.anomalies.length) {
    line(report.quality.checks?.some(row => row.checks.length) ? 'No anomaly flags were raised by the checks that could run.'
      : 'Recent station history is insufficient to run anomaly checks.');
  }
  for (const flag of report.quality.anomalies) line(flag.type + ' | ' + PARAMETERS[flag.key][0] + ' | ' + flag.station.name
    + ' | ' + flag.detail + ' | Fetches ' + refs(flag.refs));
  heading('Upstream fetch log');
  if (!report.logs.length) line('No upstream fetches were recorded.');
  for (const entry of report.logs) {
    line(entry.id.slice(0, 8) + ' | ' + entry.provider + ' | ' + entry.outcome + ' | ' + entry.at + ' | ' + entry.ms + ' ms',
      entry.method + ' ' + entry.endpoint + (Object.keys(entry.request).length ? ' | ' + new URLSearchParams(entry.request).toString() : ''));
  }
  heading('Standards sources');
  for (const [name, url] of report.sources) line(name + ' | ' + url);
  return items;
}

export function reportPdf(report, profile = 'all') {
  const pages = [[]];
  let y = 740;
  const blocks = reportLines(report, profile);
  for (const [index, item] of blocks.entries()) {
    const lineHeight = item.title ? 18 : 13;
    const nextHeight = item.title ? (blocks[index + 1]?.lines.length ?? 0) * 13 : 0;
    const needed = item.lines.length * lineHeight + (item.title ? 12 : 0) + nextHeight;
    if (y - needed < 48 && pages.at(-1).length) { pages.push([]); y = 740; }
    if (item.title) y -= 12;
    for (const value of item.lines) {
      if (y < 56) { pages.push([]); y = 740; }
      pages.at(-1).push('BT /' + (item.title ? 'F2 13' : 'F1 10') + ' Tf 0.08 0.18 0.13 rg 45 ' + y
        + ' Td (' + escaped(value) + ') Tj ET');
      y -= lineHeight;
    }
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'
  ];
  const kids = [];
  for (const [index, body] of pages.entries()) {
    const page = objects.length + 1;
    kids.push(page + ' 0 R');
    const stream = [
      '0.05 0.20 0.14 rg 0 765 595 77 re f',
      'BT /F2 21 Tf 0.96 1 0.97 rg 45 797 Td (EnvMon) Tj ET',
      'BT /F1 10 Tf 0.82 0.94 0.86 rg 45 780 Td (Environmental monitoring report) Tj ET',
      ...body, '0.78 0.86 0.82 RG 45 43 m 550 43 l S',
      'BT /F1 9 Tf 0.30 0.40 0.33 rg 45 28 Td (EnvMon  |  ' + (index + 1) + ' / ' + pages.length + ') Tj ET'
    ].join('\n');
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents '
      + (page + 1) + ' 0 R >>', '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream');
  }
  objects[1] = '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + kids.join(' ') + '] >>';
  let bytes = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((object, n) => {
    offsets.push(Buffer.byteLength(bytes));
    bytes += (n + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  const xref = Buffer.byteLength(bytes);
  bytes += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n'
    + offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
    + 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(bytes);
}
