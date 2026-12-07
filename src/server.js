import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { areaDirectory, getArea, resolveAreaPoint, searchAreas } from './areas.js';
import { coordinates, WATER_PROFILES } from './data.js';
import { monitor } from './monitor.js';
import { reportPdf } from './pdf.js';
import { zones } from './standards.js';

const ASSETS = new Map([
  ['/', ['intelligence.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/visuals.js', ['visuals.js', 'text/javascript; charset=utf-8']],
  ['/intelligence', ['intelligence.html', 'text/html; charset=utf-8']],
  ['/intelligence.js', ['intelligence.js', 'text/javascript; charset=utf-8']],
  ['/intelligence.css', ['intelligence.css', 'text/css; charset=utf-8']],
  ['/data.js', ['../src/data.js', 'text/javascript; charset=utf-8']],
  ['/banner.webp', ['banner.webp', 'image/webp']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']]
]);
const auditDir = new URL('../data/', import.meta.url);
const auditFile = new URL('fetch-log.jsonl', auditDir);
const cacheTime = 90_000;
const snapshotTime = 3_600_000;
const intelligenceRoute = /^\/api\/(?:intelligence\/health|localities(?:\/[a-z0-9-]+\/(?:environment|air-quality|cpcb-air-quality|weather|water-quality|noise|forecast|environmental-insights))?|compare|monitoring-stations|map\/pollution)$/;

const send = (res, status, type, body, extra = {}) =>
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...extra }).end(body);
const json = (res, status, body) =>
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), { 'Cache-Control': 'no-store' });

export function createApp({ fetcher = fetch, env = process.env, clock = Date.now, audit = true } = {}) {
  const snapshots = new Map();
  const recent = new Map();
  const pending = new Map();
  let auditQueue = Promise.resolve();
  function writeAudit(id, logs) {
    if (!audit || !logs.length) return Promise.resolve(true);
    const entry = logs.map(log => JSON.stringify({ snapshot: id, ...log })).join('\n') + '\n';
    auditQueue = auditQueue.then(async () => {
      await mkdir(auditDir, { recursive: true });
      await appendFile(auditFile, entry, 'utf8');
      return true;
    }).catch(() => { console.error('EnvMon could not persist upstream fetch logs.'); return false; });
    return auditQueue;
  }
  function prune() {
    const now = clock();
    for (const [key, value] of snapshots) if (value.expires < now) snapshots.delete(key);
    for (const [key, value] of recent) if (value.expires < now) recent.delete(key);
    while (snapshots.size > 100) snapshots.delete(snapshots.keys().next().value);
    while (recent.size > 100) recent.delete(recent.keys().next().value);
  }

  return createServer(async (req, res) => {
    try {
      if (req.method !== 'GET') return json(res, 405, { error: 'Use GET for this endpoint.' });
      const url = new URL(req.url, 'http://localhost');
      const query = url.searchParams;
      if (intelligenceRoute.test(url.pathname)) {
        try {
          const backend = new URL(env.ENVMON_INTELLIGENCE_URL || 'http://127.0.0.1:8000');
          const response = await fetcher(new URL(url.pathname + url.search, backend), { signal: AbortSignal.timeout(165_000) });
          const headers = { 'Cache-Control': 'no-store' };
          const mode = response.headers.get('X-EnvMon-Data-Mode');
          if (mode) headers['X-EnvMon-Data-Mode'] = mode;
          return send(res, response.status, 'application/json; charset=utf-8', Buffer.from(await response.arrayBuffer()),
            headers);
        } catch {
          return json(res, 503, { error: 'The intelligence service is unavailable. Start it with npm run intelligence.' });
        }
      }
      if (url.pathname === '/api/health') return json(res, 200, { status: 'ok' });
      if (url.pathname === '/api/areas') {
        if (!query.has('lat') && !query.has('lon')) {
          const selected = query.has('area') ? getArea(query.get('area')) : null;
          return json(res, 200, { ...areaDirectory(), selected });
        }
        const place = resolveAreaPoint(query.get('lat'), query.get('lon'));
        return place ? json(res, 200, { place }) : json(res, 400, { error: 'Choose a point within Bengaluru.' });
      }
      if (url.pathname === '/api/monitor') {
        const zone = query.get('zone') || 'residential';
        if (!Object.hasOwn(zones, zone)) return json(res, 400, { error: 'Choose a valid noise zone.' });
        let location;
        if (query.has('area')) {
          const area = getArea(query.get('area'));
          if (!area) return json(res, 404, { error: 'That Bengaluru area is unavailable. Choose another area.' });
          location = { ...area, name: area.name + ', Bengaluru' };
        } else if (query.get('scope') === 'bengaluru') {
          const place = resolveAreaPoint(query.get('lat'), query.get('lon'));
          if (!place) return json(res, 400, { error: 'Choose a point within Bengaluru.' });
          location = { ...place, name: place.name + ', Bengaluru' };
        } else {
          const position = coordinates(query.get('lat'), query.get('lon'));
          if (!position) return json(res, 400, { error: 'Enter valid latitude and longitude.' });
          const name = query.get('name')?.trim().slice(0, 100) || position.lat.toFixed(4) + ', ' + position.lon.toFixed(4);
          location = { ...position, name };
        }
        const key = JSON.stringify([location, zone]);
        prune();
        const cached = recent.get(key);
        if (cached && query.get('refresh') !== '1') return json(res, 200, cached.report);
        if (!pending.has(key)) {
          if (pending.size >= 10) return json(res, 503, { error: 'EnvMon is busy. Please retry shortly.' });
          const run = (async () => {
            const report = { id: randomUUID(), ...await monitor(location, zone, { now: clock(), fetcher, env }) };
            report.auditSaved = await writeAudit(report.id, report.logs);
            snapshots.set(report.id, { report, expires: clock() + snapshotTime });
            recent.set(key, { report, expires: clock() + cacheTime });
            return report;
          })().finally(() => pending.delete(key));
          pending.set(key, run);
        }
        return json(res, 200, await pending.get(key));
      }
      if (url.pathname === '/api/search') {
        const name = query.get('q')?.trim();
        if (!name || name.length < 2 || name.length > 100) return json(res, 400, { error: 'Enter a Bengaluru area name with 2–100 characters.' });
        return json(res, 200, { places: searchAreas(name) });
      }
      const reportMatch = /^\/api\/reports\/([a-f0-9-]{36})\.pdf$/.exec(url.pathname);
      if (reportMatch) {
        const profile = query.get('waterProfile') ?? 'all';
        if (!Object.hasOwn(WATER_PROFILES, profile)) return json(res, 400, { error: 'Choose a valid water-quality profile.' });
        prune();
        const snapshot = snapshots.get(reportMatch[1]);
        if (!snapshot) return json(res, 404, { error: 'This report has expired. Refresh the dashboard to create a new snapshot.' });
        return send(res, 200, 'application/pdf', reportPdf(snapshot.report, profile), {
          'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="EnvMon-' + snapshot.report.id.slice(0, 8) + '.pdf"'
        });
      }
      const asset = ASSETS.get(url.pathname);
      if (!asset) return json(res, 404, { error: 'Page not found.' });
      try {
        const data = await readFile(new URL('../public/' + asset[0], import.meta.url));
        return send(res, 200, asset[1], data, {
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': "default-src 'self'; img-src 'self' https://tile.openstreetmap.org data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        });
      } catch (error) {
        if (error.code === 'ENOENT') return json(res, 404, { error: 'File not found.' });
        throw error;
      }
    } catch (error) {
      console.error('EnvMon request failed:', error.name, error.message);
      if (!res.headersSent) json(res, 500, { error: 'EnvMon could not complete this request. Please try refreshing.' });
      else res.end();
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createApp().listen(port, host, function () { console.log('EnvMon is ready at http://' + host + ':' + this.address().port); });
}
