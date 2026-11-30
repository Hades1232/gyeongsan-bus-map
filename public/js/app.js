import {
  ALL_BUS_STOPS,
  ALL_ROUTES,
  BUS_ROUTES,
  MAP_PRESETS,
  SUBWAY_LINES,
  UNIQUE_SUBWAY_STATIONS,
} from './data.js';
import { createMapEngine } from './mapEngine.js';
import { TransitEngine, bearingToKorean, formatEta } from './transitEngine.js';

const STORAGE_KEYS = {
  pinned: 'gs_transit_pinned_routes_v1',
  kakaoKey: 'dg_transit_kakao_js_key',
  dataKey: 'dg_transit_data_go_kr_key',
};

const state = {
  serverConfig: null,
  mapEngine: null,
  mapEngineType: 'leaflet',
  transit: new TransitEngine(),

  pinnedRouteIds: loadPinnedRoutes(),
  focusedRouteId: null,
  selectedStop: null,
  activeStopVehicleIds: new Set(),
  activeStopRouteIds: new Set(),
  selectedVehicleId: null,
  followVehicle: false,

  showBusStops: true,
  showSpeed: true,
  mapStyle: 'roadmap',
  pickerTab: 'bus',
  liveApiActive: false,
  liveApiSource: null,
  lastFallbackReason: null,
};

const dom = {
  mapStage: document.getElementById('map-stage'),
  searchInput: document.getElementById('search-input'),
  searchClearBtn: document.getElementById('search-clear-btn'),
  searchDropdown: document.getElementById('search-dropdown'),
  pinnedStrip: document.getElementById('pinned-strip'),
  presetBar: document.getElementById('preset-bar'),
  emptyHint: document.getElementById('empty-hint'),

  openPickerBtn: document.getElementById('open-picker-btn'),
  pickerModal: document.getElementById('picker-modal'),
  closePickerBtn: document.getElementById('close-picker-btn'),
  pickerList: document.getElementById('picker-list'),
  pickerClearBtn: document.getElementById('picker-clear-btn'),
  pickerDoneBtn: document.getElementById('picker-done-btn'),

  apiStatusBtn: document.getElementById('api-status-btn'),
  apiStatusDot: document.getElementById('api-status-dot'),
  apiStatusText: document.getElementById('api-status-text'),

  styleRoadmapBtn: document.getElementById('style-roadmap-btn'),
  styleSatelliteBtn: document.getElementById('style-satellite-btn'),
  styleDarkBtn: document.getElementById('style-dark-btn'),
  zoomInBtn: document.getElementById('zoom-in-btn'),
  zoomOutBtn: document.getElementById('zoom-out-btn'),
  resetViewBtn: document.getElementById('reset-view-btn'),
  toggleStopsBtn: document.getElementById('toggle-stops-btn'),
  toggleSpeedBtn: document.getElementById('toggle-speed-btn'),

  stopSheet: document.getElementById('stop-sheet'),
  stopKindBadge: document.getElementById('stop-kind-badge'),
  stopTitle: document.getElementById('stop-title'),
  stopSub: document.getElementById('stop-sub'),
  stopArrivalList: document.getElementById('stop-arrival-list'),
  closeStopBtn: document.getElementById('close-stop-btn'),

  vehicleHud: document.getElementById('vehicle-hud'),
  hudBadge: document.getElementById('hud-badge'),
  hudPlate: document.getElementById('hud-plate'),
  hudDir: document.getElementById('hud-dir'),
  hudHeading: document.getElementById('hud-heading'),
  hudSpeed: document.getElementById('hud-speed'),
  hudSpeedBar: document.getElementById('hud-speed-bar'),
  hudNextStop: document.getElementById('hud-next-stop'),
  hudEta: document.getElementById('hud-eta'),
  hudTags: document.getElementById('hud-tags'),
  hudPinBtn: document.getElementById('hud-pin-btn'),
  hudFollowBtn: document.getElementById('hud-follow-btn'),
  closeHudBtn: document.getElementById('close-hud-btn'),

  settingsModal: document.getElementById('settings-modal'),
  settingsDiag: document.getElementById('settings-diag'),
  closeSettingsBtn: document.getElementById('close-settings-btn'),
  settingsForm: document.getElementById('settings-form'),
  inputKakaoKey: document.getElementById('input-kakao-key'),
  inputDataKey: document.getElementById('input-data-key'),
  resetKeysBtn: document.getElementById('reset-keys-btn'),
  toast: document.getElementById('toast'),
};

let toastTimer = null;
let livePollTimer = null;
let lastUiTs = 0;

function loadPinnedRoutes() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.pinned);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr.filter((id) => ALL_ROUTES.some((r) => r.id === id)));
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function savePinnedRoutes() {
  try {
    localStorage.setItem(STORAGE_KEYS.pinned, JSON.stringify(Array.from(state.pinnedRouteIds)));
  } catch {
    // ignore
  }
}

function getEffectiveKakaoKey() {
  return (localStorage.getItem(STORAGE_KEYS.kakaoKey) || '').trim() || (state.serverConfig?.kakaoJsKey || '').trim();
}

function getEffectiveDataKey() {
  return (localStorage.getItem(STORAGE_KEYS.dataKey) || '').trim();
}

function hasAnyDataKey() {
  return Boolean(getEffectiveDataKey() || state.serverConfig?.hasDataKey);
}

function showToast(msg) {
  dom.toast.textContent = msg;
  dom.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.add('hidden'), 2600);
}

function updateStatusPill() {
  const isKakao = state.mapEngineType === 'kakao';
  const liveReady = hasAnyDataKey();
  dom.apiStatusDot.classList.toggle('is-live', isKakao || liveReady);
  if (isKakao && state.liveApiActive) {
    dom.apiStatusText.textContent = `카카오맵 · ${state.liveApiSource || '실시간'}`;
  } else if (isKakao) {
    dom.apiStatusText.textContent = liveReady ? '카카오맵 · API 연결' : '카카오맵 · 시뮬';
  } else {
    dom.apiStatusText.textContent = liveReady ? '데모지도 · API 연결' : 'API 설정';
  }
}

function syncEmptyHint() {
  const hide = Boolean(state.selectedStop || state.selectedVehicleId || state.pinnedRouteIds.size > 0);
  dom.emptyHint.classList.toggle('hidden', hide);
}

/* ==================== Map Engine Sync ==================== */

async function initMap() {
  if (state.mapEngine) {
    state.mapEngine.destroy();
    state.mapEngine = null;
  }

  try {
    const { adapter, engine, fallbackReason } = await createMapEngine({
      container: dom.mapStage,
      kakaoJsKey: getEffectiveKakaoKey(),
      center: { lat: 35.8335, lng: 128.7390 },
      zoom: 14,
      callbacks: {
        onVehicleClick: (vid) => selectVehicle(vid, true),
        onMapClick: () => {
          dom.searchDropdown.classList.add('hidden');
          if (state.selectedVehicleId && !state.followVehicle) closeVehicleHud();
        },
        onUserDrag: () => {
          if (state.followVehicle) {
            state.followVehicle = false;
            renderVehicleHud();
          }
        },
      },
    });

    state.mapEngine = adapter;
    state.mapEngineType = engine;
    state.lastFallbackReason = fallbackReason || null;
    state.mapEngine.setMapType(state.mapStyle);
    updateStatusPill();
    syncStaticMapLayers();

    if (fallbackReason) {
      showToast('카카오맵 로드 실패(키·도메인·활성화 확인). 데모 지도로 표시합니다.');
    }
  } catch (err) {
    state.mapEngine = null;
    state.mapEngineType = 'none';
    state.lastFallbackReason = err?.message || '지도 엔진 로드 실패';
    updateStatusPill();
    showToast('지도 로드에 실패했습니다. 상단 설정에서 상태를 확인해 주세요.');
  }
}

function syncStaticMapLayers() {
  if (!state.mapEngine) return;
  state.mapEngine.renderSubwayAndActiveRoutes({
    subwayLines: SUBWAY_LINES,
    busRoutes: BUS_ROUTES,
    pinnedIds: state.pinnedRouteIds,
    focusedId: state.focusedRouteId,
    activeStopRouteIds: state.activeStopRouteIds,
  });

  state.mapEngine.renderStaticMarkers({
    busStops: ALL_BUS_STOPS,
    subwayStations: UNIQUE_SUBWAY_STATIONS,
    showBusStops: state.showBusStops,
    selectedStop: state.selectedStop,
    onSelectStop: (stop) => selectStopOrStation(stop),
  });
}

function getVisibleVehicles() {
  return state.transit.getActiveVehicles().filter(
    (v) =>
      state.pinnedRouteIds.has(v.routeId) ||
      state.focusedRouteId === v.routeId ||
      state.activeStopVehicleIds.has(v.id) ||
      state.selectedVehicleId === v.id
  );
}

/* ==================== Live Public API Polling for Pinned / Active Routes ==================== */

async function pollLiveBusesForRoutes() {
  if (!hasAnyDataKey()) return;
  const targetRouteIds = new Set([...state.pinnedRouteIds, ...state.activeStopRouteIds]);
  if (state.focusedRouteId) targetRouteIds.add(state.focusedRouteId);
  if (targetRouteIds.size === 0) return;

  const headers = {};
  const localDataKey = getEffectiveDataKey();
  if (localDataKey) headers['X-Data-Go-Kr-Key'] = localDataKey;

  for (const rid of targetRouteIds) {
    const route = BUS_ROUTES.find((r) => r.id === rid);
    if (!route) continue;
    try {
      const city = route.city === 'daegu' ? 'daegu' : 'gyeongsan';
      const rRes = await fetch(
        `/api/buses/routes?city=${encodeURIComponent(city)}&query=${encodeURIComponent(route.routeNo)}`,
        { headers }
      );
      const rJson = await rRes.json();
      const matched = (rJson.routes || []).find(
        (x) => String(x.routeNo).replace(/\s/g, '') === String(route.routeNo).replace(/\s/g, '')
      );

      const qs = new URLSearchParams({
        city,
        cityCode: route.cityCode || '37100',
        routeNo: route.routeNo,
        routeId: matched?.id || '',
      });
      const liveRes = await fetch(`/api/buses/live?${qs.toString()}`, { headers });
      const liveJson = await liveRes.json();
      if (liveJson.live && Array.isArray(liveJson.buses) && liveJson.buses.length > 0) {
        state.transit.injectLiveApiBuses(route.id, liveJson.buses, liveJson.source);
        state.liveApiActive = true;
        state.liveApiSource = liveJson.source === 'ULTRA_GNSS' ? '초정밀 GNSS' : 'TAGO GPS';
        updateStatusPill();
      }
    } catch {
      // keep smooth simulation fallback on individual failure
    }
  }
}

function scheduleLivePolling() {
  clearInterval(livePollTimer);
  if (!hasAnyDataKey()) return;
  pollLiveBusesForRoutes();
  livePollTimer = setInterval(pollLiveBusesForRoutes, 5500);
}

/* ==================== UI Rendering ==================== */

function renderPinnedStrip() {
  if (state.pinnedRouteIds.size === 0) {
    dom.pinnedStrip.innerHTML = `<span class="pinned-empty">고정된 버스 없음 · 정류장(B)을 누르거나 <strong>+ 버스 고정</strong>으로 상시 표시</span>`;
    syncEmptyHint();
    return;
  }

  let html = `<span class="pinned-empty" style="font-weight:700">📌 상시 표시:</span>`;
  for (const rid of state.pinnedRouteIds) {
    const r = ALL_ROUTES.find((x) => x.id === rid);
    if (!r) continue;
    const cnt = state.transit.getVehiclesByRoute(rid).length;
    const focused = state.focusedRouteId === rid;
    html += `
      <span class="pinned-chip ${focused ? 'is-focused' : ''}" style="background:${r.color}">
        <button class="pinned-chip-main" type="button" data-focus-pinned="${r.id}">
          <span>${r.routeNo}</span>
          <span style="font-family:var(--font-mono);opacity:0.88">(${cnt})</span>
        </button>
        <button class="pinned-chip-x" type="button" data-unpin="${r.id}" aria-label="${r.routeNo} 해제">✕</button>
      </span>
    `;
  }
  dom.pinnedStrip.innerHTML = html;
  syncEmptyHint();
}

function togglePinRoute(routeId) {
  const route = ALL_ROUTES.find((r) => r.id === routeId);
  if (!route) return;
  if (state.pinnedRouteIds.has(routeId)) {
    state.pinnedRouteIds.delete(routeId);
    if (state.focusedRouteId === routeId) state.focusedRouteId = null;
    showToast(`${route.routeNo} 상시 표시를 해제했습니다.`);
  } else {
    state.pinnedRouteIds.add(routeId);
    showToast(`${route.routeNo} 운행 차량 전체를 지도에 고정했습니다.`);
  }
  savePinnedRoutes();
  renderPinnedStrip();
  syncStaticMapLayers();
  if (state.selectedStop) renderStopSheet();
  if (state.selectedVehicleId) renderVehicleHud();
  if (!dom.pickerModal.classList.contains('hidden')) renderPickerList();
  pollLiveBusesForRoutes();
}

function selectStopOrStation(stop) {
  state.selectedStop = stop;
  state.selectedVehicleId = null;
  state.followVehicle = false;
  dom.vehicleHud.classList.add('hidden');
  state.mapEngine?.panTo(stop.lat, stop.lng, stop.kind === 'bus' ? 15 : 14);
  renderStopSheet();
  syncStaticMapLayers();
  syncEmptyHint();
  pollLiveBusesForRoutes();
}

function closeStopSheet() {
  state.selectedStop = null;
  state.activeStopVehicleIds.clear();
  state.activeStopRouteIds.clear();
  dom.stopSheet.classList.add('hidden');
  syncStaticMapLayers();
  syncEmptyHint();
}

function renderStopSheet() {
  if (!state.selectedStop) {
    dom.stopSheet.classList.add('hidden');
    return;
  }
  dom.stopSheet.classList.remove('hidden');
  const s = state.selectedStop;
  dom.stopKindBadge.textContent = s.kind === 'subway' ? s.lines?.join('·') || '지하철' : '버스정류장';
  dom.stopKindBadge.style.background = s.kind === 'subway' ? s.color || '#00AA80' : '#0d9488';
  dom.stopTitle.textContent = s.kind === 'subway' ? `${s.name}역` : s.name;

  const arrivals = state.transit.getArrivalsForTarget(s);
  state.activeStopVehicleIds = new Set(arrivals.map((a) => a.vehicleId));
  state.activeStopRouteIds = new Set(arrivals.map((a) => a.routeId));

  dom.stopSub.textContent =
    s.kind === 'bus'
      ? `${s.nodeNo ? `정류소 ${s.nodeNo} · ` : ''}도착 예정 ${arrivals.length}대 위치가 지도에 표시 중`
      : `접근 중인 열차·연계버스 ${arrivals.length}대 위치가 지도에 표시 중`;

  if (arrivals.length === 0) {
    dom.stopArrivalList.innerHTML = `<div style="padding:22px;text-align:center;color:#64748b;font-size:12.5px">현재 접근 중인 차량이 없습니다.</div>`;
    return;
  }

  dom.stopArrivalList.innerHTML = arrivals
    .slice(0, 10)
    .map((a) => {
      const pinned = state.pinnedRouteIds.has(a.routeId);
      return `
        <div class="arr-row">
          <button class="arr-main" type="button" data-locate-veh="${a.vehicleId}">
            <span class="route-badge" style="background:${a.color}">${a.routeNo}</span>
            <div class="arr-info">
              <div class="arr-line1">
                <span class="arr-dir">${a.directionLabel}</span>
                <span class="arr-eta ${a.etaSec <= 120 ? 'is-soon' : ''}">${formatEta(a.etaSec)}</span>
              </div>
              <div class="arr-line2">
                <span>${a.speedKmh}km/h${a.lowFloor ? ' · 저상' : ''}</span>
                <span>${a.stopsAway <= 1 ? '전 정류장 출발' : `${a.stopsAway}정거장 전`}</span>
              </div>
            </div>
          </button>
          <button class="pin-row-btn ${pinned ? 'is-pinned' : ''}" type="button" data-pin-route="${a.routeId}">
            ${pinned ? '고정됨' : '📌 고정'}
          </button>
        </div>
      `;
    })
    .join('');
}

function selectVehicle(vid, pan = false) {
  const v = state.transit.getVehicleById(vid);
  if (!v) return;
  state.selectedVehicleId = vid;
  state.focusedRouteId = v.routeId;
  if (window.innerWidth < 680 && state.selectedStop) {
    dom.stopSheet.classList.add('hidden');
  }
  renderVehicleHud();
  renderPinnedStrip();
  syncStaticMapLayers();
  if (pan) state.mapEngine?.panTo(v.lat, v.lng, 15);
}

function closeVehicleHud() {
  state.selectedVehicleId = null;
  state.followVehicle = false;
  state.focusedRouteId = null;
  dom.vehicleHud.classList.add('hidden');
  if (state.selectedStop) dom.stopSheet.classList.remove('hidden');
  renderPinnedStrip();
  syncStaticMapLayers();
  syncEmptyHint();
}

function renderVehicleHud() {
  const v = state.selectedVehicleId ? state.transit.getVehicleById(state.selectedVehicleId) : null;
  if (!v) {
    dom.vehicleHud.classList.add('hidden');
    return;
  }
  dom.vehicleHud.classList.remove('hidden');
  dom.hudBadge.textContent = v.routeNo;
  dom.hudBadge.style.background = v.color;
  dom.hudPlate.textContent = v.plateNo;
  dom.hudDir.textContent = `${v.directionLabel} · ${v.status}`;

  const spd = Math.round(v.speedKmh);
  dom.hudSpeed.textContent = String(spd);
  dom.hudHeading.textContent = `${bearingToKorean(v.heading)} ${Math.round(v.heading)}°`;
  const pct = Math.min(100, Math.round((spd / (v.mode === 'subway' ? 100 : 75)) * 100));
  dom.hudSpeedBar.style.width = `${pct}%`;
  dom.hudSpeedBar.style.background = spd < 4 ? '#f59e0b' : '#38bdf8';
  dom.hudNextStop.textContent = v.nextStopName || '-';
  dom.hudEta.textContent = formatEta(v.etaSec);

  const tags = [v.signalType, v.mode === 'bus' ? (v.lowFloor ? '저상버스' : '일반버스') : '도시철도'];
  dom.hudTags.innerHTML = tags
    .map((t, i) => `<span class="hud-tag ${i === 0 ? 'is-gnss' : ''}">${t}</span>`)
    .join('');

  const pinned = state.pinnedRouteIds.has(v.routeId);
  const cnt = state.transit.getVehiclesByRoute(v.routeId).length;
  dom.hudPinBtn.textContent = pinned ? `📌 고정 해제 (${cnt}대)` : `📌 ${v.routeNo} 고정 (${cnt}대)`;
  dom.hudFollowBtn.textContent = state.followVehicle ? '추적 중 (해제)' : '카메라 따라가기';
  dom.hudFollowBtn.classList.toggle('is-following', state.followVehicle);
  dom.hudFollowBtn.classList.toggle('is-primary', !state.followVehicle);
}

function renderPickerList() {
  document.querySelectorAll('.ptab-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.ptab === state.pickerTab);
  });
  const list = state.pickerTab === 'bus' ? BUS_ROUTES : SUBWAY_LINES;
  dom.pickerList.innerHTML = list
    .map((r) => {
      const pinned = state.pinnedRouteIds.has(r.id);
      const cnt = state.transit.getVehiclesByRoute(r.id).length;
      return `
        <button class="picker-row ${pinned ? 'is-pinned' : ''}" type="button" data-pick-route="${r.id}">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            <span class="route-badge" style="background:${r.color}">${r.routeNo}</span>
            <div style="min-width:0">
              <div style="font-size:13px;font-weight:750">${r.name} <span style="font-family:var(--font-mono);font-size:11.5px;color:#64748b">· ${cnt}대</span></div>
              <div style="font-size:11.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${r.summary}</div>
            </div>
          </div>
          <span style="font-size:12px;font-weight:750;flex-shrink:0;color:${pinned ? '#059669' : '#0f62fe'}">${pinned ? '✓ 고정됨' : '+ 추가'}</span>
        </button>
      `;
    })
    .join('');
}

function renderSearchDropdown(query) {
  const q = query.trim().toLowerCase();
  if (!q) {
    dom.searchDropdown.classList.add('hidden');
    return;
  }

  const routes = ALL_ROUTES.filter(
    (r) => r.routeNo.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || r.summary.toLowerCase().includes(q)
  ).slice(0, 5);
  const stops = ALL_BUS_STOPS.filter(
    (s) => s.name.toLowerCase().includes(q) || (s.nodeNo || '').includes(q)
  ).slice(0, 5);
  const subways = UNIQUE_SUBWAY_STATIONS.filter((s) => s.name.toLowerCase().includes(q)).slice(0, 5);

  if (!routes.length && !stops.length && !subways.length) {
    dom.searchDropdown.innerHTML = `<div style="padding:16px;text-align:center;color:#64748b;font-size:12.5px">검색 결과가 없습니다.</div>`;
    dom.searchDropdown.classList.remove('hidden');
    return;
  }

  let html = '';
  if (routes.length) {
    html += `<div class="sd-label">노선 (누르면 지도에 상시 고정)</div>`;
    html += routes
      .map((r) => {
        const pinned = state.pinnedRouteIds.has(r.id);
        return `
          <button class="sd-item" type="button" data-search-pin="${r.id}">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <span class="route-badge" style="background:${r.color};min-width:46px;height:24px">${r.routeNo}</span>
              <span style="font-size:12.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${r.summary}</span>
            </div>
            <span style="font-size:12px;font-weight:750;color:${pinned ? '#059669' : '#0f62fe'};flex-shrink:0">${pinned ? '고정됨' : '+ 고정'}</span>
          </button>
        `;
      })
      .join('');
  }

  if (stops.length) {
    html += `<div class="sd-label">경산·신매 버스정류장</div>`;
    html += stops
      .map(
        (s) => `
          <button class="sd-item" type="button" data-search-stop="${s.id}">
            <span style="font-size:13px;font-weight:700">B · ${s.name}</span>
            <span style="font-family:var(--font-mono);font-size:11.5px;color:#64748b">${s.nodeNo}</span>
          </button>
        `
      )
      .join('');
  }

  if (subways.length) {
    html += `<div class="sd-label">대구 지하철 · 대경선</div>`;
    html += subways
      .map(
        (s) => `
          <button class="sd-item" type="button" data-search-subway="${s.name}">
            <span style="font-size:13px;font-weight:700">${s.name}역</span>
            <span style="font-size:12px;font-weight:700;color:${s.color}">${s.lines.join('·')}</span>
          </button>
        `
      )
      .join('');
  }

  dom.searchDropdown.innerHTML = html;
  dom.searchDropdown.classList.remove('hidden');
}

/* ==================== Event Wiring ==================== */

function wireEvents() {
  dom.presetBar.innerHTML = MAP_PRESETS.map(
    (p) => `<button class="preset-chip" type="button" data-preset="${p.id}">${p.label}</button>`
  ).join('');

  dom.presetBar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]');
    if (!b) return;
    const p = MAP_PRESETS.find((x) => x.id === b.dataset.preset);
    if (p) {
      state.followVehicle = false;
      state.mapEngine?.panTo(p.lat, p.lng, p.zoom);
    }
  });

  dom.searchInput.addEventListener('input', (e) => {
    const v = e.target.value;
    dom.searchClearBtn.classList.toggle('hidden', !v);
    renderSearchDropdown(v);
  });

  dom.searchClearBtn.addEventListener('click', () => {
    dom.searchInput.value = '';
    dom.searchClearBtn.classList.add('hidden');
    dom.searchDropdown.classList.add('hidden');
  });

  dom.searchDropdown.addEventListener('click', (e) => {
    const pinBtn = e.target.closest('[data-search-pin]');
    if (pinBtn) {
      const rid = pinBtn.dataset.searchPin;
      if (!state.pinnedRouteIds.has(rid)) state.pinnedRouteIds.add(rid);
      state.focusedRouteId = rid;
      savePinnedRoutes();
      const r = ALL_ROUTES.find((x) => x.id === rid);
      if (r) state.mapEngine?.fitPoints(r.stops);
      renderPinnedStrip();
      syncStaticMapLayers();
      pollLiveBusesForRoutes();
      dom.searchDropdown.classList.add('hidden');
      dom.searchInput.value = '';
      dom.searchClearBtn.classList.add('hidden');
      return;
    }

    const stBtn = e.target.closest('[data-search-stop]');
    if (stBtn) {
      const s = ALL_BUS_STOPS.find((x) => x.id === stBtn.dataset.searchStop);
      if (s) selectStopOrStation(s);
      dom.searchDropdown.classList.add('hidden');
      dom.searchInput.value = '';
      dom.searchClearBtn.classList.add('hidden');
      return;
    }

    const subBtn = e.target.closest('[data-search-subway]');
    if (subBtn) {
      const s = UNIQUE_SUBWAY_STATIONS.find((x) => x.name === subBtn.dataset.searchSubway);
      if (s) selectStopOrStation(s);
      dom.searchDropdown.classList.add('hidden');
      dom.searchInput.value = '';
      dom.searchClearBtn.classList.add('hidden');
    }
  });

  dom.pinnedStrip.addEventListener('click', (e) => {
    const unpin = e.target.closest('[data-unpin]');
    if (unpin) {
      togglePinRoute(unpin.dataset.unpin);
      return;
    }
    const foc = e.target.closest('[data-focus-pinned]');
    if (foc) {
      const rid = foc.dataset.focusPinned;
      state.focusedRouteId = state.focusedRouteId === rid ? null : rid;
      const r = ALL_ROUTES.find((x) => x.id === rid);
      if (r && state.focusedRouteId) state.mapEngine?.fitPoints(r.stops);
      renderPinnedStrip();
      syncStaticMapLayers();
    }
  });

  dom.openPickerBtn.addEventListener('click', () => {
    dom.pickerModal.classList.remove('hidden');
    renderPickerList();
  });
  dom.closePickerBtn.addEventListener('click', () => dom.pickerModal.classList.add('hidden'));
  dom.pickerDoneBtn.addEventListener('click', () => dom.pickerModal.classList.add('hidden'));
  dom.pickerModal.addEventListener('click', (e) => {
    if (e.target === dom.pickerModal) dom.pickerModal.classList.add('hidden');
  });
  document.querySelectorAll('.ptab-btn').forEach((b) =>
    b.addEventListener('click', () => {
      state.pickerTab = b.dataset.ptab;
      renderPickerList();
    })
  );
  dom.pickerList.addEventListener('click', (e) => {
    const row = e.target.closest('[data-pick-route]');
    if (row) togglePinRoute(row.dataset.pickRoute);
  });
  dom.pickerClearBtn.addEventListener('click', () => {
    state.pinnedRouteIds.clear();
    state.focusedRouteId = null;
    savePinnedRoutes();
    renderPinnedStrip();
    renderPickerList();
    syncStaticMapLayers();
  });

  dom.closeStopBtn.addEventListener('click', closeStopSheet);
  dom.stopArrivalList.addEventListener('click', (e) => {
    const pin = e.target.closest('[data-pin-route]');
    if (pin) {
      togglePinRoute(pin.dataset.pinRoute);
      return;
    }
    const loc = e.target.closest('[data-locate-veh]');
    if (loc) selectVehicle(loc.dataset.locateVeh, true);
  });

  dom.closeHudBtn.addEventListener('click', closeVehicleHud);
  dom.hudPinBtn.addEventListener('click', () => {
    const v = state.selectedVehicleId ? state.transit.getVehicleById(state.selectedVehicleId) : null;
    if (v) togglePinRoute(v.routeId);
  });
  dom.hudFollowBtn.addEventListener('click', () => {
    state.followVehicle = !state.followVehicle;
    renderVehicleHud();
  });

  const setStyle = (style) => {
    state.mapStyle = style;
    state.mapEngine?.setMapType(style);
    dom.styleRoadmapBtn.classList.toggle('is-active', style === 'roadmap');
    dom.styleSatelliteBtn.classList.toggle('is-active', style === 'satellite');
    dom.styleDarkBtn.classList.toggle('is-active', style === 'dark');
  };
  dom.styleRoadmapBtn.addEventListener('click', () => setStyle('roadmap'));
  dom.styleSatelliteBtn.addEventListener('click', () => setStyle('satellite'));
  dom.styleDarkBtn.addEventListener('click', () => setStyle('dark'));

  dom.zoomInBtn.addEventListener('click', () => state.mapEngine?.zoomIn());
  dom.zoomOutBtn.addEventListener('click', () => state.mapEngine?.zoomOut());
  dom.resetViewBtn.addEventListener('click', () => {
    state.followVehicle = false;
    state.mapEngine?.panTo(35.8335, 128.7390, 14);
  });
  dom.toggleStopsBtn.addEventListener('click', () => {
    state.showBusStops = !state.showBusStops;
    dom.toggleStopsBtn.classList.toggle('is-active', state.showBusStops);
    syncStaticMapLayers();
  });
  dom.toggleSpeedBtn.addEventListener('click', () => {
    state.showSpeed = !state.showSpeed;
    dom.toggleSpeedBtn.classList.toggle('is-active', state.showSpeed);
  });

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderSettingsDiag() {
    if (!dom.settingsDiag) return;
    const isKakao = state.mapEngineType === 'kakao';
    const envKakao = Boolean(state.serverConfig?.hasKakaoKey);
    const localKakao = Boolean((localStorage.getItem(STORAGE_KEYS.kakaoKey) || '').trim());
    const envData = Boolean(state.serverConfig?.hasDataKey);
    const localData = Boolean((localStorage.getItem(STORAGE_KEYS.dataKey) || '').trim());
    const origin = window.location.origin;

    const kakaoStatus = isKakao
      ? '<span class="diag-badge is-ok">● 카카오맵 정상 연결</span>'
      : envKakao || localKakao
        ? '<span class="diag-badge is-warn">● 카카오맵 로드 실패 (데모 지도 폴백)</span>'
        : '<span class="diag-badge is-warn">● 카카오맵 키 미설정 (데모 지도)</span>';

    const dataStatus =
      envData || localData
        ? `<span class="diag-badge is-ok">● 키 감지됨 (${localData ? '브라우저 저장' : '서버 환경변수'})</span>`
        : '<span class="diag-badge is-warn">● 공공 API 키 미설정 (시뮬레이션)</span>';

    const errBlock = state.lastFallbackReason
      ? `<div class="diag-err"><strong>원인:</strong> ${escapeHtml(state.lastFallbackReason)}</div>`
      : '';

    dom.settingsDiag.innerHTML = `
      <div class="diag-row"><span>지도 엔진</span>${kakaoStatus}</div>
      <div class="diag-row"><span>공공데이터 API</span>${dataStatus}</div>
      <div class="diag-row" style="margin-top:4px"><span>등록할 Web 도메인</span><code>${escapeHtml(origin)}</code></div>
      ${errBlock}
    `;
  }

  // Settings Modal
  dom.apiStatusBtn.addEventListener('click', () => {
    dom.inputKakaoKey.value = localStorage.getItem(STORAGE_KEYS.kakaoKey) || '';
    dom.inputDataKey.value = localStorage.getItem(STORAGE_KEYS.dataKey) || '';
    renderSettingsDiag();
    dom.settingsModal.classList.remove('hidden');
  });
  dom.closeSettingsBtn.addEventListener('click', () => dom.settingsModal.classList.add('hidden'));
  dom.settingsModal.addEventListener('click', (e) => {
    if (e.target === dom.settingsModal) dom.settingsModal.classList.add('hidden');
  });
  dom.settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const k = dom.inputKakaoKey.value.trim();
    const d = dom.inputDataKey.value.trim();
    if (k) localStorage.setItem(STORAGE_KEYS.kakaoKey, k);
    else localStorage.removeItem(STORAGE_KEYS.kakaoKey);
    if (d) localStorage.setItem(STORAGE_KEYS.dataKey, d);
    else localStorage.removeItem(STORAGE_KEYS.dataKey);
    dom.settingsModal.classList.add('hidden');
    state.transit.clearLiveApiOverrides();
    state.liveApiActive = false;
    await initMap();
    scheduleLivePolling();
    if (!state.lastFallbackReason) {
      showToast('설정이 적용되었습니다.');
    }
  });
  dom.resetKeysBtn.addEventListener('click', async () => {
    localStorage.removeItem(STORAGE_KEYS.kakaoKey);
    localStorage.removeItem(STORAGE_KEYS.dataKey);
    dom.settingsModal.classList.add('hidden');
    state.transit.clearLiveApiOverrides();
    state.liveApiActive = false;
    await initMap();
    showToast('데모 모드로 복귀했습니다.');
  });
}

/* ==================== 60fps Loop ==================== */

function loop(now) {
  state.transit.tick(now);

  if (state.mapEngine) {
    state.mapEngine.syncVehicles(getVisibleVehicles(), {
      selectedVehicleId: state.selectedVehicleId,
      pinnedIds: state.pinnedRouteIds,
      showSpeed: state.showSpeed,
    });

    if (state.followVehicle && state.selectedVehicleId && now - lastUiTs > 450) {
      const tr = state.transit.getVehicleById(state.selectedVehicleId);
      if (tr) state.mapEngine.panTo(tr.lat, tr.lng);
    }
  }

  if (now - lastUiTs > 850) {
    lastUiTs = now;
    if (state.selectedStop) renderStopSheet();
    if (state.selectedVehicleId) renderVehicleHud();
  }

  requestAnimationFrame(loop);
}

async function boot() {
  wireEvents();
  renderPinnedStrip();

  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      state.serverConfig = await res.json();
    } else {
      state.serverConfig = { hasKakaoKey: false, hasDataKey: false };
    }
  } catch {
    state.serverConfig = { hasKakaoKey: false, hasDataKey: false };
  }

  await initMap();
  scheduleLivePolling();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  requestAnimationFrame(loop);
}

boot();
