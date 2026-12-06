import { createApp } from '../src/server.js';

const bengaluru = [
  { name: 'Indiranagar', area: 'indiranagar' },
  { name: 'Whitefield', area: 'whitefield' },
  { name: 'Yelahanka', area: 'yelahanka' }
].map(location => ({ ...location, expect: report => report.coverage.air.coverage !== 'none'
  && report.location.id === location.area && report.location.name === location.name + ', Bengaluru' }));
bengaluru.push({
  name: 'Koramangala', area: 'koramangala', expect: report => report.compliance.some(row => row.domain === 'air'
    && ['pm25', 'pm10'].includes(row.key) && row.coverage === 'ground' && row.sample !== null)
});
const providers = [
  { name: 'Amsterdam', lat: 52.3666, lon: 4.8805, expect: report => report.aqi.mode === 'ground' && report.quality.validation.some(row => row.count >= 3) },
  { name: 'New York', lat: 40.7128, lon: -74.006, expect: report => report.coverage.water.coverage.startsWith('ground') && report.trends.water.some(row => row.points.length > 1) },
  { name: 'Dublin', lat: 53.3498, lon: -6.2603, expect: report => report.coverage.noise.coverage.startsWith('ground') && report.compliance.some(row => row.domain === 'noise' && row.sample !== null) },
  { name: 'Point Nemo', lat: -48.8767, lon: -123.3933, expect: report => report.coverage.water.coverage === 'none' && report.coverage.noise.coverage === 'none' }
];
const scenarios = process.argv.includes('--providers') ? [...bengaluru, ...providers] : bengaluru;
const server = createApp({ audit: false });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
try {
  for (const { expect, ...location } of scenarios) {
    const url = base + '/api/monitor?' + new URLSearchParams(location);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      const report = await response.json();
      if (!response.ok) throw new Error(report.error);
      const result = await fetch(base + '/api/reports/' + report.id + '.pdf?waterProfile=b');
      const pdf = Buffer.from(await result.arrayBuffer());
      const pdfOK = result.ok && pdf.subarray(0, 8).toString() === '%PDF-1.4'
        && pdf.includes('Water profile: CPCB Class B');
      const ids = new Set(report.logs.map(item => item.id));
      const refs = [
        ...Object.values(report.coverage).flatMap(domain => domain.readings.filter(row => row.measurement).map(row => row.measurement.ref)),
        ...Object.values(report.trends).flatMap(lines => lines.flatMap(line => line.points.map(point => point.ref))),
        ...[...report.compliance, ...report.aqi.subIndices, ...report.quality.validation, ...report.quality.anomalies]
          .flatMap(row => row.refs)
      ];
      const traceOK = refs.every(id => ids.has(id));
      const coverage = Object.entries(report.coverage).map(([key, item]) => key + '=' + item.coverage).join(' ');
      const ok = expect(report) && pdfOK && traceOK;
      console.log(location.name + ': ' + (ok ? 'PASS' : 'CHECK') + ' · ' + coverage + ' · AQI ' + (report.aqi.value ?? 'unavailable')
        + ' (' + report.aqi.coverage + ') · ' + report.logs.length + ' requests · ' + report.quality.validation.filter(row => row.count >= 3).length
        + ' validated series · PDF ' + (pdfOK ? 'OK' : 'failed') + ' · trace ' + (traceOK ? 'OK' : 'failed'));
      if (!ok) {
        for (const [domain, item] of Object.entries(report.coverage)) console.log('  ' + domain + ': ' + item.reason);
        for (const log of report.logs.filter(row => row.outcome !== 'OK').slice(0, 8)) console.log('  ' + log.provider + ': ' + log.endpoint + ' · ' + log.outcome);
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(location.name + ': ' + error.message);
      process.exitCode = 1;
    }
  }
} finally {
  server.close();
}
