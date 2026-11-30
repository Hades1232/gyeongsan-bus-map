/**
 * 듀얼 지도 엔진 (Kakao Maps JS SDK 우선 / 키 미설정 시 Leaflet 데모 지도 자동 전환)
 * - 경산~신매 버스 정류장 마커(B) + 대구 전역 지하철역 마커 상시 표시
 * - 차량은 '고정(핀)된 노선' 또는 '선택한 정류장 도착 차량'만 깔끔하게 표시
 */

function loadScript(src, id, { forceReload = false, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const existing = id ? document.getElementById(id) : null;
    if (existing) {
      if (!forceReload && existing.src === src) {
        resolve();
        return;
      }
      existing.remove();
    }
    const script = document.createElement('script');
    if (id) script.id = id;
    script.src = src;
    script.async = true;

    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      script.remove();
      reject(new Error(`스크립트 로드 시간 초과: ${src}`));
    }, timeoutMs);

    script.onload = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    script.onerror = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      script.remove();
      reject(new Error(`스크립트 로드 실패 (키·도메인·카카오맵 활성화 확인): ${src}`));
    };
    document.head.appendChild(script);
  });
}

function loadStylesheet(href, id) {
  if (id && document.getElementById(id)) return;
  const link = document.createElement('link');
  if (id) link.id = id;
  link.rel = 'stylesheet';
  link.href = href;
  document.head.appendChild(link);
}

function createVehicleElement(vehicle, showSpeed, onClick) {
  const isSubway = vehicle.mode === 'subway';
  const root = document.createElement('button');
  root.type = 'button';
  root.className = `veh-marker ${isSubway ? 'veh-subway' : 'veh-bus'}`;
  root.dataset.id = vehicle.id;
  root.style.setProperty('--veh-color', vehicle.color);
  root.setAttribute('aria-label', `${vehicle.routeNo} ${vehicle.plateNo}`);

  if (isSubway) {
    root.innerHTML = `
      <span class="veh-pulse"></span>
      <span class="veh-pin-dot"></span>
      <span class="veh-pill">
        <span class="veh-dir-dot" style="transform: rotate(${Math.round(vehicle.heading)}deg)">
          <svg viewBox="0 0 12 12" width="10" height="10" fill="currentColor"><path d="M6 1l4 9-4-2.2L2 10z"/></svg>
        </span>
        <span class="veh-label">${vehicle.routeNo}</span>
        <span class="veh-speed ${showSpeed ? '' : 'hidden'}">${Math.round(vehicle.speedKmh)}</span>
      </span>
    `;
  } else {
    root.innerHTML = `
      <span class="veh-pulse"></span>
      <span class="veh-pin-dot"></span>
      <span class="veh-heading-ring" style="transform: rotate(${Math.round(vehicle.heading)}deg)">
        <span class="veh-cone"></span>
      </span>
      <span class="veh-body">
        <span class="veh-badge">${vehicle.routeNo}</span>
        <span class="veh-speed-chip ${showSpeed ? '' : 'hidden'}">${Math.round(vehicle.speedKmh)}<small>km/h</small></span>
      </span>
    `;
  }

  root.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(vehicle.id);
  });

  return {
    root,
    rotEl: root.querySelector(isSubway ? '.veh-dir-dot' : '.veh-heading-ring'),
    speedEl: root.querySelector(isSubway ? '.veh-speed' : '.veh-speed-chip'),
    isSubway,
  };
}

function updateVehicleDom(entry, vehicle, selectedId, showSpeed, isPinned) {
  const isSelected = vehicle.id === selectedId;
  entry.root.classList.toggle('is-selected', isSelected);
  entry.root.classList.toggle('is-pinned', isPinned);
  entry.root.classList.toggle('is-stopped', vehicle.speedKmh < 3);

  if (entry.rotEl) {
    entry.rotEl.style.transform = `rotate(${Math.round(vehicle.heading)}deg)`;
  }

  if (entry.speedEl) {
    entry.speedEl.classList.toggle('hidden', !showSpeed);
    const spd = Math.round(vehicle.speedKmh);
    const nextText = entry.isSubway ? `${spd}` : spd < 2 ? '정차' : `${spd}`;
    if (entry.lastSpeedText !== nextText) {
      entry.lastSpeedText = nextText;
      if (entry.isSubway) {
        entry.speedEl.textContent = nextText;
      } else {
        entry.speedEl.innerHTML = spd < 2 ? '정차' : `${spd}<small>km/h</small>`;
      }
    }
  }
}

function createBusStopElement(stop, isSelected, onClick) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `bus-stop-pin ${isSelected ? 'is-selected' : ''}`;
  el.innerHTML = `
    <span class="bus-stop-icon">B</span>
    <span class="bus-stop-label">${stop.name}</span>
  `;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(stop);
  });
  return el;
}

function createSubwayStationElement(station, isSelected, onClick) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `subway-pin ${isSelected ? 'is-selected' : ''}`;
  el.style.setProperty('--line-color', station.color);
  el.innerHTML = `
    <span class="subway-dot"></span>
    <span class="subway-label">${station.name}</span>
  `;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(station);
  });
  return el;
}

class KakaoMapAdapter {
  constructor(container, callbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.engineName = 'kakao';
    this.map = null;
    this.polylines = [];
    this.subwayOverlays = new Map();
    this.busStopOverlays = new Map();
    this.vehicleEntries = new Map();
  }

  async init(kakaoJsKey, center, zoom) {
    const sdkUrl = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(kakaoJsKey)}&autoload=false`;
    const prevScript = document.getElementById('kakao-maps-sdk');
    const needReload = !prevScript || prevScript.src !== sdkUrl || !window.kakao?.maps;
    if (needReload) {
      try {
        delete window.kakao;
      } catch {
        window.kakao = undefined;
      }
      await loadScript(sdkUrl, 'kakao-maps-sdk', { forceReload: true, timeoutMs: 8000 });
    }

    await new Promise((resolve, reject) => {
      if (!window.kakao?.maps?.load) {
        reject(new Error('카카오맵 SDK 로드 실패 (JavaScript 키·Web 도메인·카카오맵 활성화 설정을 확인하세요)'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('카카오맵 SDK 초기화 시간 초과 (Web 도메인 등록 및 카카오맵 활성화 설정 확인 필요)'));
      }, 8000);
      try {
        window.kakao.maps.load(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });

    this.container.innerHTML = '';
    const kakaoLevel = Math.max(1, Math.min(12, 18 - zoom));
    this.map = new window.kakao.maps.Map(this.container, {
      center: new window.kakao.maps.LatLng(center.lat, center.lng),
      level: kakaoLevel,
    });

    window.kakao.maps.event.addListener(this.map, 'click', () => this.callbacks.onMapClick?.());
    window.kakao.maps.event.addListener(this.map, 'dragstart', () => this.callbacks.onUserDrag?.());
  }

  setMapType(type) {
    if (!this.map || !window.kakao?.maps) return;
    if (type === 'satellite') {
      this.map.setMapTypeId(window.kakao.maps.MapTypeId.HYBRID);
      this.container.classList.remove('map-dark-filter');
    } else if (type === 'dark') {
      this.map.setMapTypeId(window.kakao.maps.MapTypeId.ROADMAP);
      this.container.classList.add('map-dark-filter');
    } else {
      this.map.setMapTypeId(window.kakao.maps.MapTypeId.ROADMAP);
      this.container.classList.remove('map-dark-filter');
    }
  }

  panTo(lat, lng, zoom = null) {
    if (!this.map) return;
    if (zoom !== null) {
      this.map.setLevel(Math.max(1, Math.min(12, 18 - zoom)), { animate: true });
    }
    this.map.panTo(new window.kakao.maps.LatLng(lat, lng));
  }

  fitPoints(points) {
    if (!this.map || !points.length) return;
    const bounds = new window.kakao.maps.LatLngBounds();
    points.forEach((p) => bounds.extend(new window.kakao.maps.LatLng(p.lat, p.lng)));
    this.map.setBounds(bounds, 90, 60, 120, 60);
  }

  zoomIn() {
    if (this.map) this.map.setLevel(Math.max(1, this.map.getLevel() - 1), { animate: true });
  }

  zoomOut() {
    if (this.map) this.map.setLevel(Math.min(12, this.map.getLevel() + 1), { animate: true });
  }

  renderSubwayAndActiveRoutes({ subwayLines, busRoutes, pinnedIds, focusedId, activeStopRouteIds }) {
    this.polylines.forEach((p) => p.setMap(null));
    this.polylines = [];

    for (const line of subwayLines) {
      const hi = pinnedIds.has(line.id) || focusedId === line.id;
      const poly = new window.kakao.maps.Polyline({
        path: line.stops.map((s) => new window.kakao.maps.LatLng(s.lat, s.lng)),
        strokeWeight: hi ? 5 : 3,
        strokeColor: line.color,
        strokeOpacity: hi ? 0.92 : 0.42,
      });
      poly.setMap(this.map);
      this.polylines.push(poly);
    }

    for (const route of busRoutes) {
      const isPinned = pinnedIds.has(route.id);
      const isFocused = focusedId === route.id;
      const isStopRoute = activeStopRouteIds.has(route.id);
      if (!isPinned && !isFocused && !isStopRoute) continue;

      const poly = new window.kakao.maps.Polyline({
        path: route.stops.map((s) => new window.kakao.maps.LatLng(s.lat, s.lng)),
        strokeWeight: isFocused ? 5.5 : isPinned ? 4 : 2.8,
        strokeColor: route.color,
        strokeOpacity: isFocused ? 0.95 : isPinned ? 0.72 : 0.45,
        strokeStyle: isFocused || isPinned ? 'solid' : 'shortdash',
      });
      poly.setMap(this.map);
      this.polylines.push(poly);
    }
  }

  renderStaticMarkers({ busStops, subwayStations, showBusStops, selectedStop, onSelectStop }) {
    // Subway stations (always visible across Daegu & Gyeongsan)
    for (const st of subwayStations) {
      const isSel = selectedStop?.kind === 'subway' && selectedStop.name === st.name;
      const existing = this.subwayOverlays.get(st.name);
      if (existing) {
        existing.el.classList.toggle('is-selected', isSel);
      } else {
        const el = createSubwayStationElement(st, isSel, onSelectStop);
        const overlay = new window.kakao.maps.CustomOverlay({
          position: new window.kakao.maps.LatLng(st.lat, st.lng),
          content: el,
          xAnchor: 0.5,
          yAnchor: 0.5,
          zIndex: 4,
        });
        overlay.setMap(this.map);
        this.subwayOverlays.set(st.name, { overlay, el });
      }
    }

    // Gyeongsan~Sinmae bus stops
    for (const bs of busStops) {
      const isSel = selectedStop?.kind === 'bus' && selectedStop.id === bs.id;
      const existing = this.busStopOverlays.get(bs.id);
      if (!showBusStops) {
        if (existing) existing.overlay.setMap(null);
        continue;
      }
      if (existing) {
        existing.overlay.setMap(this.map);
        existing.el.classList.toggle('is-selected', isSel);
      } else {
        const el = createBusStopElement(bs, isSel, onSelectStop);
        const overlay = new window.kakao.maps.CustomOverlay({
          position: new window.kakao.maps.LatLng(bs.lat, bs.lng),
          content: el,
          xAnchor: 0.5,
          yAnchor: 0.5,
          zIndex: 5,
        });
        overlay.setMap(this.map);
        this.busStopOverlays.set(bs.id, { overlay, el });
      }
    }
  }

  syncVehicles(vehicles, { selectedVehicleId, pinnedIds, showSpeed }) {
    const activeIds = new Set();
    for (const v of vehicles) {
      activeIds.add(v.id);
      let entry = this.vehicleEntries.get(v.id);
      const pos = new window.kakao.maps.LatLng(v.lat, v.lng);

      if (!entry) {
        const dom = createVehicleElement(v, showSpeed, (id) => this.callbacks.onVehicleClick?.(id));
        const overlay = new window.kakao.maps.CustomOverlay({
          position: pos,
          content: dom.root,
          xAnchor: 0.5,
          yAnchor: 0.5,
          zIndex: 15,
        });
        overlay.setMap(this.map);
        entry = { ...dom, overlay };
        this.vehicleEntries.set(v.id, entry);
      } else {
        entry.overlay.setPosition(pos);
      }
      entry.overlay.setZIndex(v.id === selectedVehicleId ? 40 : 18);
      updateVehicleDom(entry, v, selectedVehicleId, showSpeed, pinnedIds.has(v.routeId));
    }

    for (const [id, entry] of this.vehicleEntries.entries()) {
      if (!activeIds.has(id)) {
        entry.overlay.setMap(null);
        this.vehicleEntries.delete(id);
      }
    }
  }

  destroy() {
    this.polylines.forEach((p) => p.setMap(null));
    this.subwayOverlays.forEach((o) => o.overlay.setMap(null));
    this.busStopOverlays.forEach((o) => o.overlay.setMap(null));
    this.vehicleEntries.forEach((e) => e.overlay.setMap(null));
    this.container.innerHTML = '';
    this.container.classList.remove('map-dark-filter');
  }
}

class LeafletMapAdapter {
  constructor(container, callbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.engineName = 'leaflet';
    this.map = null;
    this.tileLayer = null;
    this.routeLayerGroup = null;
    this.subwayMarkers = new Map();
    this.busStopMarkers = new Map();
    this.vehicleEntries = new Map();
  }

  async init(center, zoom) {
    loadStylesheet('https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'leaflet-css');
    await loadScript('https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', 'leaflet-js');

    this.map = window.L.map(this.container, {
      center: [center.lat, center.lng],
      zoom,
      zoomControl: false,
      attributionControl: true,
    });
    this.setMapType('roadmap');
    this.routeLayerGroup = window.L.layerGroup().addTo(this.map);

    this.map.on('click', () => this.callbacks.onMapClick?.());
    this.map.on('dragstart', () => this.callbacks.onUserDrag?.());
  }

  setMapType(type) {
    if (!this.map || !window.L) return;
    if (this.tileLayer) this.map.removeLayer(this.tileLayer);
    if (type === 'satellite') {
      this.tileLayer = window.L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 19, attribution: 'Tiles &copy; Esri' }
      ).addTo(this.map);
    } else if (type === 'dark') {
      this.tileLayer = window.L.tileLayer(
        'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
        { maxZoom: 19, subdomains: 'abcd', attribution: '&copy; OpenStreetMap &copy; CARTO' }
      ).addTo(this.map);
    } else {
      this.tileLayer = window.L.tileLayer(
        'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
        { maxZoom: 19, subdomains: 'abcd', attribution: '&copy; OpenStreetMap &copy; CARTO' }
      ).addTo(this.map);
    }
  }

  panTo(lat, lng, zoom = null) {
    if (!this.map) return;
    if (zoom !== null) this.map.flyTo([lat, lng], zoom, { duration: 0.65 });
    else this.map.panTo([lat, lng], { animate: true, duration: 0.35 });
  }

  fitPoints(points) {
    if (!this.map || !points.length) return;
    const bounds = window.L.latLngBounds(points.map((p) => [p.lat, p.lng]));
    this.map.fitBounds(bounds, { padding: [70, 90], maxZoom: 15 });
  }

  zoomIn() {
    this.map?.zoomIn();
  }

  zoomOut() {
    this.map?.zoomOut();
  }

  renderSubwayAndActiveRoutes({ subwayLines, busRoutes, pinnedIds, focusedId, activeStopRouteIds }) {
    if (!this.routeLayerGroup) return;
    this.routeLayerGroup.clearLayers();

    for (const line of subwayLines) {
      const hi = pinnedIds.has(line.id) || focusedId === line.id;
      window.L.polyline(
        line.stops.map((s) => [s.lat, s.lng]),
        { color: line.color, weight: hi ? 4.8 : 2.8, opacity: hi ? 0.92 : 0.45 }
      ).addTo(this.routeLayerGroup);
    }

    for (const route of busRoutes) {
      const isPinned = pinnedIds.has(route.id);
      const isFocused = focusedId === route.id;
      const isStopRoute = activeStopRouteIds.has(route.id);
      if (!isPinned && !isFocused && !isStopRoute) continue;

      const coords = route.stops.map((s) => [s.lat, s.lng]);
      if (isFocused) {
        window.L.polyline(coords, { color: '#FFFFFF', weight: 9, opacity: 0.85 }).addTo(this.routeLayerGroup);
      }
      window.L.polyline(coords, {
        color: route.color,
        weight: isFocused ? 5 : isPinned ? 3.8 : 2.6,
        opacity: isFocused ? 0.95 : isPinned ? 0.75 : 0.48,
        dashArray: isFocused || isPinned ? null : '5 6',
      }).addTo(this.routeLayerGroup);
    }
  }

  renderStaticMarkers({ busStops, subwayStations, showBusStops, selectedStop, onSelectStop }) {
    for (const st of subwayStations) {
      const isSel = selectedStop?.kind === 'subway' && selectedStop.name === st.name;
      const existing = this.subwayMarkers.get(st.name);
      if (existing) {
        existing.el.classList.toggle('is-selected', isSel);
      } else {
        const el = createSubwayStationElement(st, isSel, onSelectStop);
        const marker = window.L.marker([st.lat, st.lng], {
          icon: window.L.divIcon({ html: '', className: 'leaflet-stop-host', iconSize: [0, 0] }),
          zIndexOffset: 220,
        }).addTo(this.map);
        marker.getElement()?.appendChild(el);
        this.subwayMarkers.set(st.name, { marker, el });
      }
    }

    for (const bs of busStops) {
      const isSel = selectedStop?.kind === 'bus' && selectedStop.id === bs.id;
      const existing = this.busStopMarkers.get(bs.id);
      if (!showBusStops) {
        if (existing && this.map.hasLayer(existing.marker)) this.map.removeLayer(existing.marker);
        continue;
      }
      if (existing) {
        if (!this.map.hasLayer(existing.marker)) existing.marker.addTo(this.map);
        existing.el.classList.toggle('is-selected', isSel);
      } else {
        const el = createBusStopElement(bs, isSel, onSelectStop);
        const marker = window.L.marker([bs.lat, bs.lng], {
          icon: window.L.divIcon({ html: '', className: 'leaflet-stop-host', iconSize: [0, 0] }),
          zIndexOffset: 260,
        }).addTo(this.map);
        marker.getElement()?.appendChild(el);
        this.busStopMarkers.set(bs.id, { marker, el });
      }
    }
  }

  syncVehicles(vehicles, { selectedVehicleId, pinnedIds, showSpeed }) {
    const activeIds = new Set();
    for (const v of vehicles) {
      activeIds.add(v.id);
      let entry = this.vehicleEntries.get(v.id);
      if (!entry) {
        const dom = createVehicleElement(v, showSpeed, (id) => this.callbacks.onVehicleClick?.(id));
        const marker = window.L.marker([v.lat, v.lng], {
          icon: window.L.divIcon({ html: '', className: 'leaflet-veh-host', iconSize: [0, 0] }),
          zIndexOffset: 600,
        }).addTo(this.map);
        marker.getElement()?.appendChild(dom.root);
        entry = { ...dom, marker };
        this.vehicleEntries.set(v.id, entry);
      } else {
        entry.marker.setLatLng([v.lat, v.lng]);
      }
      entry.marker.setZIndexOffset(v.id === selectedVehicleId ? 2000 : 700);
      updateVehicleDom(entry, v, selectedVehicleId, showSpeed, pinnedIds.has(v.routeId));
    }

    for (const [id, entry] of this.vehicleEntries.entries()) {
      if (!activeIds.has(id)) {
        this.map.removeLayer(entry.marker);
        this.vehicleEntries.delete(id);
      }
    }
  }

  destroy() {
    this.map?.remove();
    this.map = null;
    this.subwayMarkers.clear();
    this.busStopMarkers.clear();
    this.vehicleEntries.clear();
    this.container.innerHTML = '';
    this.container.classList.remove('map-dark-filter');
  }
}

export async function createMapEngine({ container, kakaoJsKey, center, zoom, callbacks }) {
  if (kakaoJsKey) {
    try {
      const kakaoAdapter = new KakaoMapAdapter(container, callbacks);
      await kakaoAdapter.init(kakaoJsKey, center, zoom);
      return { adapter: kakaoAdapter, engine: 'kakao', fallbackReason: null };
    } catch (err) {
      console.warn('[KakaoMap fallback -> Leaflet]', err.message);
      const leafletAdapter = new LeafletMapAdapter(container, callbacks);
      await leafletAdapter.init(center, zoom);
      return { adapter: leafletAdapter, engine: 'leaflet', fallbackReason: err.message };
    }
  }

  const leafletAdapter = new LeafletMapAdapter(container, callbacks);
  await leafletAdapter.init(center, zoom);
  return { adapter: leafletAdapter, engine: 'leaflet', fallbackReason: null };
}
