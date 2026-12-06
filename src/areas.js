import { coordinates, distance } from './data.js';
import directory from './bengaluru-areas.json' with { type: 'json' };
import boundary from './bengaluru-boundary.json' with { type: 'json' };

const areas = new Map(directory.places.map(place => [place.id, place]));
const metroAreas = directory.places.filter(place => place.metro);
const publicArea = ({ id, name, lat, lon }) => ({ id, name, lat, lon });
const terms = value => value.normalize('NFKD')
  .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
  .toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const compact = value => terms(value).replace(/ /g, '');
const indexed = [...areas.values()].map(place => ({
  place, keys: [place.name, ...(place.aliases ?? [])].map(compact)
}));

export function getArea(id) {
  const area = areas.get(id);
  return area && publicArea(area);
}

export function areaDirectory() {
  return {
    initial: getArea(directory.default),
    popular: directory.popular.map(getArea).filter(Boolean),
    count: areas.size
  };
}

export function searchAreas(query) {
  const key = compact(query);
  if (!key) return [];
  return indexed.flatMap(({ place, keys }) => {
    const score = Math.max(...keys.map(text => text === key ? 3 : text.startsWith(key) ? 2 : text.includes(key) ? 1 : 0));
    return score ? [{ place, score }] : [];
  }).sort((a, b) => b.score - a.score || a.place.name.localeCompare(b.place.name))
    .slice(0, 12).map(({ place }) => publicArea(place));
}

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j];
    const [bx, by] = ring[i];
    if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
  }
  return inside;
}

export function resolveAreaPoint(lat, lon) {
  const point = coordinates(lat, lon);
  if (!point) return null;
  const xy = [point.lon, point.lat];
  const inside = boundary.polygons.some(([exterior, ...holes]) =>
    inRing(xy, exterior) && holes.every(hole => !inRing(xy, hole)));
  if (!inside && !metroAreas.some(area => distance(point, area) <= 2)) return null;
  let closest;
  let nearest = 2;
  for (const area of areas.values()) {
    const km = distance(point, area);
    if (km < nearest) {
      closest = area;
      nearest = km;
    }
  }
  return { ...point, name: closest ? 'Near ' + closest.name : 'Pinned location' };
}
