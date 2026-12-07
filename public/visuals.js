const TILE = 256;
const coords = (lat, lon, zoom) => {
  const world = TILE * 2 ** zoom;
  const sin = Math.sin(Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 180);
  return { x: (lon + 180) / 360 * world, y: (.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * world };
};
const cap = (value, low, high) => Math.min(high, Math.max(low, value));
const wrap = (value, world) => ((value % world) + world) % world;

export function stationMap(root, onSelection) {
  const tiles = root.querySelector('.map-tiles');
  const overlay = root.querySelector('.map-overlays');
  const markers = root.querySelector('.map-markers');
  const fallback = root.querySelector('.map-fallback');
  const cache = new Map();
  let center = { x: 0, y: 0 };
  let position;
  let points = [];
  let selected;
  let zoom = 10;
  let drag;
  let frame = 0;
  let onPick;
  let shapes = [];

  function choose(point) {
    selected = point;
    render();
    onSelection(point, points.length - 1);
  }

  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(render);
  }

  function render() {
    if (!position) return;
    const width = root.clientWidth;
    const height = root.clientHeight;
    const size = 2 ** zoom;
    const world = TILE * size;
    const left = center.x - width / 2;
    const top = center.y - height / 2;
    const visible = new Set();
    if (drag) return;
    for (let col = Math.floor(left / TILE); col <= Math.floor((left + width) / TILE); col++) {
      for (let row = Math.max(0, Math.floor(top / TILE)); row <= Math.min(size - 1, Math.floor((top + height) / TILE)); row++) {
        const key = zoom + '/' + col + '/' + row;
        visible.add(key);
        let img = cache.get(key);
        if (!img) {
          img = document.createElement('img');
          img.alt = '';
          img.draggable = false;
          img.src = 'https://tile.openstreetmap.org/' + zoom + '/' + wrap(col, size) + '/' + row + '.png';
          img.addEventListener('load', () => { if (img.isConnected) fallback.hidden = true; });
          img.addEventListener('error', () => { img.hidden = true; if (img.isConnected) updateFallback(); });
          cache.set(key, img);
        }
        if (!img.isConnected) tiles.append(img);
        img.style.left = col * TILE - left + 'px';
        img.style.top = row * TILE - top + 'px';
      }
    }
    for (const [key, image] of cache) if (!visible.has(key)) image.remove();
    while (cache.size > 110) cache.delete(cache.keys().next().value);
    updateFallback();
    if (overlay) {
      const ratio = window.devicePixelRatio || 1;
      overlay.width = width * ratio;
      overlay.height = height * ratio;
      const pen = overlay.getContext('2d');
      pen.scale(ratio, ratio);
      const colors = { park: '#3e791c', rail: '#6f49a0', road: '#a77821', industrial: '#9a582a', water: '#2a86aa' };
      for (const shape of shapes) {
        pen.beginPath();
        shape.points.forEach(([lat, lon], n) => {
          const xy = coords(lat, lon, zoom);
          pen[n ? 'lineTo' : 'moveTo'](xy.x - left, xy.y - top);
        });
        if (shape.polygon) {
          pen.closePath();
          pen.fillStyle = (colors[shape.kind] || '#185641') + '45';
          pen.fill();
        }
        pen.strokeStyle = colors[shape.kind] || '#185641';
        pen.lineWidth = 1.8;
        pen.stroke();
      }
    }

    const focus = document.activeElement?.dataset.mapMarker;
    const visibleMarkers = points.flatMap((point, index) => {
      const xy = coords(point.lat, point.lon, zoom);
      const dx = wrap(xy.x - center.x + world / 2, world) - world / 2;
      const x = dx + width / 2;
      const y = xy.y - top;
      if (x < 0 || x > width || y < 0 || y > height) return [];
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'map-marker ' + (point.id === 'user' ? 'user' : point.provider?.includes('CAMS') ? 'model' : point.domain);
      button.style.left = x + 'px';
      button.style.top = y + 'px';
      button.title = point.name;
      button.setAttribute('aria-label', point.name);
      button.setAttribute('aria-pressed', String(point === selected));
      button.dataset.mapMarker = index;
      button.addEventListener('click', () => choose(point));
      return [button];
    });
    markers.replaceChildren(...visibleMarkers);
    if (focus) markers.querySelector('[data-map-marker="' + focus + '"]')?.focus({ preventScroll: true });
  }

  function updateFallback() {
    const images = [...tiles.children];
    fallback.hidden = !images.length || !images.every(image => image.complete && image.naturalWidth === 0);
  }

  function recenter() {
    if (!position) return;
    zoom = 10;
    const farthest = Math.max(0, ...points.filter(point => point.selected).map(point => point.km ?? 0));
    if (farthest > 30) zoom = farthest > 58 ? 8 : 9;
    center = coords(position.lat, position.lon, zoom);
    schedule();
  }

  function changeZoom(direction) {
    const target = cap(zoom + direction, 3, 17);
    if (target === zoom) return;
    const factor = 2 ** (target - zoom);
    center = { x: center.x * factor, y: center.y * factor };
    zoom = target;
    schedule();
  }

  function pickAt(offsetX, offsetY) {
    const world = TILE * 2 ** zoom;
    const x = wrap(center.x + offsetX, world);
    const y = cap(center.y + offsetY, 0, world);
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / world))) * 180 / Math.PI;
    const lon = x / world * 360 - 180;
    onPick?.({ lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) });
  }

  root.querySelector('.map-controls').addEventListener('click', event => {
    const action = event.target.dataset.action;
    if (action === 'reset') recenter();
    if (action === 'in' || action === 'out') changeZoom(action === 'in' ? 1 : -1);
  });
  root.addEventListener('keydown', event => {
    if (event.target !== root) return;
    const offsets = { ArrowUp: [0, -55], ArrowDown: [0, 55], ArrowLeft: [-55, 0], ArrowRight: [55, 0] };
    if (event.key === 'Enter' && onPick) pickAt(0, 0);
    else if (event.key === '+' || event.key === '=') changeZoom(1);
    else if (event.key === '-') changeZoom(-1);
    else if (offsets[event.key]) {
      center.x = wrap(center.x + offsets[event.key][0], TILE * 2 ** zoom);
      center.y = cap(center.y + offsets[event.key][1], 0, TILE * 2 ** zoom);
      schedule();
    } else return;
    event.preventDefault();
  });
  root.addEventListener('pointerdown', event => {
    if (!position || event.target.closest('button, a') || (event.pointerType === 'mouse' && event.button !== 0)) return;
    drag = { x: event.clientX, y: event.clientY, dx: 0, dy: 0 };
    root.setPointerCapture(event.pointerId);
    root.classList.add('dragging');
  });
  root.addEventListener('pointermove', event => {
    if (!drag) return;
    drag.dx = event.clientX - drag.x;
    drag.dy = event.clientY - drag.y;
    const transform = 'translate(' + drag.dx + 'px, ' + drag.dy + 'px)';
    tiles.style.transform = transform;
    markers.style.transform = transform;
    if (overlay) overlay.style.transform = transform;
  });
  function stopDrag(event) {
    if (!drag) return;
    const moved = Math.hypot(drag.dx, drag.dy) >= 5;
    const pick = event.type === 'pointerup' && onPick && !moved;
    const bounds = pick && root.getBoundingClientRect();
    if (moved) {
      center.x = wrap(center.x - drag.dx, TILE * 2 ** zoom);
      center.y = cap(center.y - drag.dy, 0, TILE * 2 ** zoom);
    }
    drag = null;
    root.classList.remove('dragging');
    tiles.style.transform = '';
    markers.style.transform = '';
    if (overlay) overlay.style.transform = '';
    schedule();
    if (pick) pickAt(event.clientX - bounds.left - bounds.width / 2, event.clientY - bounds.top - bounds.height / 2);
  }
  root.addEventListener('pointerup', stopDrag);
  root.addEventListener('lostpointercapture', stopDrag);
  new ResizeObserver(schedule).observe(root);
  return {
    setOverlays(features) {
      shapes = features;
      schedule();
    },
    setPicker(callback) {
      onPick = callback;
      root.classList.toggle('picking', Boolean(callback));
    },
    update(location, stations) {
      position = { ...location, id: 'user' };
      points = [position, ...stations];
      choose(position);
      recenter();
    }
  };
}

export function gauge(canvas, value) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const center = { x: 100, y: 101 };
  ctx.lineWidth = 10;
  ctx.lineCap = 'round';
  const stops = [0, 50, 100, 200, 300, 400, 500];
  const colors = ['#329568', '#8db552', '#d5ab3c', '#dc8441', '#ce5950', '#a64a68'];
  for (let i = 0; i < colors.length; i++) {
    ctx.beginPath();
    ctx.strokeStyle = value == null ? '#dbe7de' : colors[i];
    ctx.arc(center.x, center.y, 79, Math.PI * (1 + stops[i] / 500) + .035, Math.PI * (1 + stops[i + 1] / 500) - .035);
    ctx.stroke();
  }
  if (value != null) {
    const angle = Math.PI * (1 + value / 500);
    ctx.beginPath();
    ctx.strokeStyle = '#253e33';
    ctx.moveTo(center.x, center.y);
    ctx.lineTo(center.x + Math.cos(angle) * 63, center.y + Math.sin(angle) * 63);
    ctx.stroke();
  }
}

const formatTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function trendChart(canvas, emit) {
  const context = canvas.getContext('2d');
  let series = [];
  let end = Date.now();
  let hours = 24;
  let hover = null;
  let choices = [];
  let drawn = [];
  const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

  function draw() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    context.scale(ratio, ratio);
    if (width < 100 || !choices.length) return;
    const x0 = 37, x1 = width - 12, y0 = 16, y1 = height - 30;
    const start = end - hours * 3_600_000;
    const values = choices.flatMap(choice => choice.samples.map(sample => sample.value));
    const padding = Math.max(.01, (Math.max(...values) - Math.min(...values)) * .08, Math.max(...values) * .04);
    const low = Math.min(...values) < 0 ? Math.min(...values) - padding : Math.max(0, Math.min(...values) - padding);
    const high = Math.max(...values) + padding;
    const x = time => x0 + (time - start) / (end - start) * (x1 - x0);
    const y = value => y1 - (value - low) / (high - low) * (y1 - y0);
    context.font = '10px system-ui';
    context.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const value = low + (high - low) * i / 4;
      context.strokeStyle = '#dce8dd';
      context.beginPath(); context.moveTo(x0, y(value)); context.lineTo(x1, y(value)); context.stroke();
      context.fillStyle = '#526b5d';
      context.textAlign = 'right';
      context.fillText(format.format(value), x0 - 5, y(value), x0 - 7);
    }
    for (let i = 0; i < 5; i++) {
      const time = start + (end - start) * i / 4;
      context.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center';
      context.fillText(formatTime.format(time), x(time), y1 + 13);
    }
    drawn = choices.flatMap(({ line, samples }) => {
      const color = line.coverage === 'model' ? '#815cb5' : '#23805d';
      context.strokeStyle = color;
      context.fillStyle = color;
      context.lineWidth = 1.8;
      context.setLineDash(line.coverage === 'model' ? [5, 4] : []);
      context.beginPath();
      for (const [index, value] of samples.entries()) {
        const previous = samples[index - 1];
        if (!previous || value.time - previous.time > 4 * 3_600_000) context.moveTo(x(value.time), y(value.value));
        else context.lineTo(x(value.time), y(value.value));
      }
      context.stroke();
      context.setLineDash([]);
      if (samples.length < 13) {
        for (const value of samples) {
          context.beginPath(); context.arc(x(value.time), y(value.value), 2.4, 0, 2 * Math.PI); context.fill();
        }
      }
      return samples.map(value => ({ line, value, x: x(value.time), y: y(value.value), color }));
    }).sort((a, b) => a.value.time - b.value.time);
    if (hover && drawn[hover.index]) {
      const point = drawn[hover.index];
      context.beginPath(); context.strokeStyle = '#99aa9d'; context.moveTo(point.x, y0); context.lineTo(point.x, y1); context.stroke();
      context.beginPath(); context.fillStyle = point.color; context.arc(point.x, point.y, 4, 0, 2 * Math.PI); context.fill();
    }
  }

  function highlight(index) {
    if (!drawn[index] || hover?.index === index) return;
    hover = { index };
    draw();
    emit(drawn[index]);
  }

  canvas.addEventListener('pointermove', event => {
    if (!drawn.length) return;
    const rect = canvas.getBoundingClientRect();
    const dst = point => (point.x - event.clientX + rect.left) ** 2 + ((point.y - event.clientY + rect.top) * .35) ** 2;
    let index = 0;
    for (let i = 1; i < drawn.length; i++) if (dst(drawn[i]) < dst(drawn[index])) index = i;
    highlight(index);
  });
  canvas.addEventListener('keydown', event => {
    if (!drawn.length || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const index = hover?.index ?? drawn.length - 1;
    highlight(cap(index + (event.key === 'ArrowRight' ? 1 : -1), 0, drawn.length - 1));
  });
  new ResizeObserver(draw).observe(canvas);
  return {
    update(lines, time, period) {
      series = lines;
      end = time;
      hours = period;
      hover = null;
      drawn = [];
      choices = series.map(line => ({ line, samples: line.points.filter(p => p.time > end - hours * 3_600_000 && p.time <= end) }))
        .filter(choice => choice.samples.length);
      draw();
      emit(null);
      return choices.length > 0;
    }
  };
}
