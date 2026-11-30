import {
  ALL_BUS_STOPS,
  ALL_ROUTES,
  BUS_ROUTES,
  MAP_PRESETS,
  SUBWAY_LINES,
  UNIQUE_SUBWAY_STATIONS,
} from './data.js';
import { createBoardController } from './boardUi.js';
import { createMapEngine } from './mapEngine.js';
import { TransitEngine, bearingToKorean, formatEta, haversineMeters } from './transitEngine.js';

const STORAGE_KEYS = {
  pinned: 'gs_transit_pinned_routes_v1',
  dynamicRoutes: 'gs_transit_dynamic_routes_v1',
  kakaoKey: 'dg_transit_kakao_js_key',
  dataKey: 'dg_transit_data_go_kr_key',
  metroGeo: 'gs_metro_geo_cache_v2',
};

// 핵심 버스 구현 구역: 경산 전역 ~ 대구 신매·사월·고산(시지)
const CORE_BUS_BOUNDS = {
  minLat: 35.785,
  maxLat: 35.935,
  minLng: 128.688,
  maxLng: 128.875,
};
const STOP_GRID_STEP = 0.0065; // ~700m 격자 (TAGO 500m 반경과 겹치게)
const METRO_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const dynamicBusRoutes = loadSavedDynamicRoutes();

function getAllBusRoutes() {
  return [...BUS_ROUTES, ...Array.from(dynamicBusRoutes.values())];
}

function getAllRoutes() {
  return [...getAllBusRoutes(), ...SUBWAY_LINES];
}

function findRouteById(routeId) {
  return (
    BUS_ROUTES.find((r) => r.id === routeId) ||
    dynamicBusRoutes.get(routeId) ||
    SUBWAY_LINES.find((r) => r.id === routeId) ||
    null
  );
}

function loadSavedDynamicRoutes() {
  const map = new Map();
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.dynamicRoutes);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const r of arr) {
          if (r && r.id && r.routeNo) {
            map.set(r.id, { ...r, mode: 'bus', stops: r.stops || [] });
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return map;
}

function saveDynamicRoutes() {
  try {
    const toSave = Array.from(dynamicBusRoutes.values())
      .filter((r) => state.pinnedRouteIds.has(r.id))
      .map((r) => ({
        id: r.id,
        tagoRouteId: r.tagoRouteId,
        routeNo: r.routeNo,
        name: r.name,
        summary: r.summary,
        city: r.city,
        cityCode: r.cityCode,
        color: r.color,
        cruiseKmh: r.cruiseKmh || 40,
      }));
    localStorage.setItem(STORAGE_KEYS.dynamicRoutes, JSON.stringify(toSave));
  } catch {
    // ignore
  }
}

function loadPinnedRoutes() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.pinned);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return new Set(arr.filter((id) => ALL_ROUTES.some((r) => r.id === id) || dynamicBusRoutes.has(id)));
      }
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

const state = {
  activeView: 'board', // 'board' | 'map'
  mapInitialized: false,
  serverConfig: null,
  mapEngine: null,
  mapEngineType: 'leaflet',
  lastFallbackReason: null,
  viewport: null,
  transit: new TransitEngine(),

  subwayStations: UNIQUE_SUBWAY_STATIONS.slice(),
  metroGeoLoaded: false,
  metroGeoLoading: false,

  liveBusStops: new Map(), // real TAGO stops keyed by nodeId
  fetchedStopCells: new Set(),
  nearbyStopsAttempted: false,
  nearbyStopsLoading: false,

  tagoRouteLookup: new Map(), // routeId -> { id, cityCode, city }
  routeShapePending: new Set(),

  pinnedRouteIds: loadPinnedRoutes(),
  focusedRouteId: null,
  selectedStop: null,
  liveStopArrivals: null, // { stopId, loading, items, fetchedAt, isLive }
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
  liveDiag: { daegu: null, gyeongsan: null },
  ultraDiag: { daegu: null, gyeongsan: null },
  quotaExceeded: false,
  quotaToastShown: false,
  pollIntervalMs: 15000,
  emptyLiveToastShown: new Set(),
};

// 저장된 동적 노선을 TransitEngine에 사전 등록
for (const r of dynamicBusRoutes.values()) {
  state.transit.registerDynamicRoute(r);
}

const dom = {
  viewBoardBtn: document.getElementById('view-board-btn'),
  viewMapBtn: document.getElementById('view-map-btn'),
  boardView: document.getElementById('board-view'),
  mapView: document.getElementById('map-view'),
  boardRefreshBtn: document.getElementById('board-refresh-btn'),
  addStopToBoardBtn: document.getElementById('add-stop-to-board-btn'),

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
let arrivalRefreshTimer = null;
let viewportDebounceTimer = null;
let searchDebounceTimer = null;
let livePollInFlight = false;
let lastLivePollAt = 0;
let lastUiTs = 0;

function savePinnedRoutes() {
  try {
    localStorage.setItem(STORAGE_KEYS.pinned, JSON.stringify(Array.from(state.pinnedRouteIds)));
  } catch {
    // ignore
  }
  saveDynamicRoutes();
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

function buildApiHeaders() {
  const headers = {};
  const localDataKey = getEffectiveDataKey();
  if (localDataKey) headers['X-Data-Go-Kr-Key'] = localDataKey;
  return headers;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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
  dom.apiStatusDot.classList.toggle('is-live', (isKakao || liveReady) && !state.quotaExceeded);
  if (state.quotaExceeded) {
    dom.apiStatusText.textContent = '한도 초과';
  } else if (state.activeView === 'board') {
    dom.apiStatusText.textContent = liveReady ? 'TAGO 연동' : 'API 설정';
  } else if (isKakao && state.liveApiActive) {
    dom.apiStatusText.textContent = `카카오맵 · ${state.liveApiSource || '실시간'}`;
  } else if (isKakao && state.liveBusStops.size > 0) {
    dom.apiStatusText.textContent = '카카오맵 · TAGO';
  } else if (isKakao) {
    dom.apiStatusText.textContent = liveReady ? '카카오맵 · 연결' : '카카오맵';
  } else {
    dom.apiStatusText.textContent = liveReady ? '지도 · TAGO' : 'API 설정';
  }
}

function syncEmptyHint() {
  const hide = Boolean(state.selectedStop || state.selectedVehicleId || state.pinnedRouteIds.size > 0);
  dom.emptyHint.classList.toggle('hidden', hide);
}

function inferBusColor(routeNo, cityCode, routeType = '') {
  const tp = String(routeType || '');
  if (tp.includes('급행') || tp.includes('좌석')) return '#DC2626';
  if (tp.includes('순환')) return '#D97706';
  if (String(cityCode) === '22') return '#2563EB';
  if (/^(경산|압량|하양|진량|자인|남산|용성|와촌)/.test(String(routeNo))) return '#059669';
  return '#0D9488';
}

function ensureBusRoute({ tagoRouteId = '', routeNo, cityCode = '37100', routeType = '', summary = '' }) {
  const normNo = String(routeNo || '').replace(/\s+/g, '').trim();
  const city = String(cityCode) === '22' ? 'daegu' : 'gyeongsan';
  const allBuses = getAllBusRoutes();

  // 기존 프리셋 또는 동적 노선에서 먼저 매칭 (대구·경산 공동운행 노선 중복 생성 방지)
  const existing =
    (tagoRouteId && allBuses.find((r) => r.tagoRouteId === tagoRouteId)) ||
    allBuses.find(
      (r) => String(r.routeNo).replace(/\s+/g, '').trim() === normNo && r.cityCode === String(cityCode)
    ) ||
    allBuses.find((r) => String(r.routeNo).replace(/\s+/g, '').trim() === normNo);

  if (existing) {
    if (tagoRouteId && !existing.tagoRouteId && existing.cityCode === String(cityCode)) {
      existing.tagoRouteId = tagoRouteId;
      state.tagoRouteLookup.set(existing.id, { id: tagoRouteId, cityCode: String(cityCode), city });
    }
    return existing;
  }

  const id = tagoRouteId ? `tago-${cityCode}-${tagoRouteId}` : `tago-${cityCode}-${normNo}`;
  const created = {
    id,
    tagoRouteId,
    mode: 'bus',
    city,
    cityCode: String(cityCode),
    routeNo: String(routeNo),
    name: `${city === 'daegu' ? '대구' : '경산'} ${routeNo}번`,
    summary: summary || routeType || `${city === 'daegu' ? '대구' : '경산'} 시내버스`,
    color: inferBusColor(routeNo, cityCode, routeType),
    cruiseKmh: 40,
    stops: [],
    roadPaths: [],
    isDynamicTago: true,
  };
  dynamicBusRoutes.set(id, created);
  if (tagoRouteId) {
    state.tagoRouteLookup.set(id, { id: tagoRouteId, cityCode: String(cityCode), city });
  }
  state.transit.registerDynamicRoute(created);
  return created;
}

/* ==================== 1. Real OSM Metro Geometry (Subway 1·2·3 + Daegyeong) ==================== */

function rebuildUniqueSubwayStations() {
  const byName = new Map();
  const list = [];
  for (const line of SUBWAY_LINES) {
    for (const s of line.stops) {
      if (!byName.has(s.name)) {
        const entry = {
          kind: 'subway',
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng,
          color: line.color,
          lines: [line.routeNo],
        };
        byName.set(s.name, entry);
        list.push(entry);
      } else {
        const e = byName.get(s.name);
        if (!e.lines.includes(line.routeNo)) e.lines.push(line.routeNo);
      }
    }
  }
  state.subwayStations = list;
}

function applyMetroGeometryPayload(data) {
  if (!data?.lines) return false;
  let updatedCount = 0;

  for (const line of SUBWAY_LINES) {
    const geo = data.lines[line.id];
    if (!geo || !Array.isArray(geo.trackPaths) || geo.trackPaths.length === 0) continue;

    line.hasRealGeometry = true;
    line.trackPaths = geo.trackPaths;

    if (Array.isArray(geo.stops) && geo.stops.length >= 4) {
      line.stops = geo.stops;
    }

    // 메인 연속 선로(masterTrack)를 TransitEngine에 주입해 전 구간 역이 누락 없이 양방향 운행되게 함
    const primaryTrack =
      Array.isArray(geo.masterTrack) && geo.masterTrack.length >= 2
        ? geo.masterTrack
        : geo.trackPaths[0];
    line.masterTrack = primaryTrack;
    state.transit.updateRouteGeometry(line.id, {
      stops: line.stops,
      trackPoints: primaryTrack,
    });
    updatedCount++;
  }

  if (updatedCount > 0) {
    state.metroGeoLoaded = true;
    rebuildUniqueSubwayStations();
    syncStaticMapLayers();
    return true;
  }
  return false;
}

async function loadRealMetroGeometry() {
  if (state.metroGeoLoading) return;
  state.metroGeoLoading = true;

  // 1) localStorage 캐시 우선 적용 (재방문 시 0ms 즉시 표시)
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.metroGeo);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.ts && Date.now() - parsed.ts < METRO_CACHE_TTL_MS && parsed.data?.lines) {
        if (applyMetroGeometryPayload(parsed.data)) {
          state.metroGeoLoading = false;
          return;
        }
      }
    }
  } catch {
    // ignore cache error
  }

  // 2) 서버 /api/metro/geometry 조회 (OSM 실제 곡선 선로 + 전체 역사 좌표)
  try {
    const res = await fetch('/api/metro/geometry');
    if (res.ok) {
      const data = await res.json();
      if (data.live && applyMetroGeometryPayload(data)) {
        try {
          localStorage.setItem(STORAGE_KEYS.metroGeo, JSON.stringify({ ts: Date.now(), data }));
        } catch {
          // ignore quota error
        }
      }
    }
  } catch {
    // keep clean fallback
  } finally {
    state.metroGeoLoading = false;
  }
}

/* ==================== 2. Real TAGO Bus Stops in Gyeongsan ~ Sinmae ==================== */

function isInsideCoreBusZone(lat, lng) {
  return (
    lat >= CORE_BUS_BOUNDS.minLat &&
    lat <= CORE_BUS_BOUNDS.maxLat &&
    lng >= CORE_BUS_BOUNDS.minLng &&
    lng <= CORE_BUS_BOUNDS.maxLng
  );
}

function boundsIntersectCore(b) {
  if (!b) return false;
  return (
    b.neLat >= CORE_BUS_BOUNDS.minLat &&
    b.swLat <= CORE_BUS_BOUNDS.maxLat &&
    b.neLng >= CORE_BUS_BOUNDS.minLng &&
    b.swLng <= CORE_BUS_BOUNDS.maxLng
  );
}

function getVisibleBusStops() {
  const vp = state.viewport;
  const zoom = vp?.zoom ?? 14;

  // 너무 멀리 축소했을 때는 깔끔하게 숨김 (단, 선택된 정류장은 유지)
  if (zoom <= 12) {
    return state.selectedStop?.kind === 'bus' ? [state.selectedStop] : [];
  }

  // 실제 TAGO 정류소가 로드되었으면 100% 정확한 TAGO 실정류소만 표시 (데모 추정 좌표 제거!)
  if (state.liveBusStops.size > 0) {
    const b = vp?.bounds;
    const padLat = 0.002;
    const padLng = 0.0025;
    const inView = [];

    for (const s of state.liveBusStops.values()) {
      if (
        !b ||
        (s.lat >= b.swLat - padLat &&
          s.lat <= b.neLat + padLat &&
          s.lng >= b.swLng - padLng &&
          s.lng <= b.neLng + padLng)
      ) {
        inView.push(s);
      }
    }

    // 줌 13~14에서 화면이 과밀해지지 않도록 중심 가까운 순으로 적정 개수 유지
    const cap = zoom >= 16 ? 120 : zoom === 15 ? 85 : zoom === 14 ? 55 : 30;
    let out = inView;
    if (inView.length > cap && vp?.center) {
      out = inView
        .slice()
        .sort(
          (a, b2) =>
            haversineMeters(vp.center.lat, vp.center.lng, a.lat, a.lng) -
            haversineMeters(vp.center.lat, vp.center.lng, b2.lat, b2.lng)
        )
        .slice(0, cap);
    }

    if (state.selectedStop?.kind === 'bus' && !out.some((s) => s.id === state.selectedStop.id)) {
      out.push(state.selectedStop);
    }
    return out;
  }

  // 공공데이터 키가 있는데 첫 TAGO 정류소 로딩 중이면 부정확한 데모 핀을 깜빡이지 않음
  if (hasAnyDataKey() && !state.nearbyStopsAttempted) {
    return [];
  }

  // API 키 미설정 시 데모 정류장 폴백
  return ALL_BUS_STOPS;
}

async function loadNearbyTagoStopsForViewport(vp) {
  if (!hasAnyDataKey() || !vp || vp.zoom < 13 || !boundsIntersectCore(vp.bounds)) {
    return;
  }

  const cLat = Math.max(CORE_BUS_BOUNDS.minLat, Math.min(CORE_BUS_BOUNDS.maxLat, vp.center.lat));
  const cLng = Math.max(CORE_BUS_BOUNDS.minLng, Math.min(CORE_BUS_BOUNDS.maxLng, vp.center.lng));
  const baseRow = Math.round(cLat / STOP_GRID_STEP);
  const baseCol = Math.round(cLng / STOP_GRID_STEP);

  // 현재 중심 셀 + 화면에 보이는 인접 격자 셀(최대 4개) 조회
  const candidates = [];
  const radius = vp.zoom >= 15 ? 1 : 1;
  for (let dr = -radius; dr <= radius; dr++) {
    for (let dc = -radius; dc <= radius; dc++) {
      const row = baseRow + dr;
      const col = baseCol + dc;
      const lat = row * STOP_GRID_STEP;
      const lng = col * STOP_GRID_STEP;
      if (!isInsideCoreBusZone(lat, lng)) continue;
      const key = `${row}_${col}`;
      if (state.fetchedStopCells.has(key)) continue;
      // 뷰포트 안에 있거나 중심 셀인 경우만 포함
      const inView =
        (dr === 0 && dc === 0) ||
        (lat >= vp.bounds.swLat - 0.004 &&
          lat <= vp.bounds.neLat + 0.004 &&
          lng >= vp.bounds.swLng - 0.005 &&
          lng <= vp.bounds.neLng + 0.005);
      if (!inView) continue;
      const dist = haversineMeters(cLat, cLng, lat, lng);
      candidates.push({ key, lat, lng, dist });
    }
  }

  if (candidates.length === 0) {
    state.nearbyStopsAttempted = true;
    return;
  }

  candidates.sort((a, b) => a.dist - b.dist);
  const batch = candidates.slice(0, 4);
  batch.forEach((c) => state.fetchedStopCells.add(c.key));

  state.nearbyStopsLoading = true;
  const headers = buildApiHeaders();

  try {
    const results = await Promise.all(
      batch.map(async (cell) => {
        try {
          const res = await fetch(
            `/api/buses/nearby-stops?lat=${cell.lat.toFixed(5)}&lng=${cell.lng.toFixed(5)}`,
            { headers }
          );
          if (!res.ok) return [];
          const json = await res.json();
          return Array.isArray(json.stops) ? json.stops : [];
        } catch {
          return [];
        }
      })
    );

    let added = 0;
    for (const stops of results) {
      for (const s of stops) {
        if (!s.id || !Number.isFinite(s.lat) || !Number.isFinite(s.lng)) continue;
        if (!isInsideCoreBusZone(s.lat, s.lng)) continue;
        if (!state.liveBusStops.has(s.id)) {
          state.liveBusStops.set(s.id, {
            id: s.id,
            name: s.name || '정류소',
            nodeNo: s.nodeNo || '',
            cityCode: String(s.cityCode || '37100'),
            lat: s.lat,
            lng: s.lng,
            kind: 'bus',
            isRealTago: true,
          });
          added++;
        }
      }
    }

    state.nearbyStopsAttempted = true;
    if (added > 0) {
      updateStatusPill();
    }
    syncStaticMapLayers();
  } finally {
    state.nearbyStopsLoading = false;
  }
}

/* ==================== 3. Real Road-Snapped Bus Route Geometry ==================== */

function normalizeRouteNoClient(val) {
  return String(val || '').replace(/\s+/g, '').trim();
}

function baseRouteNoClient(val) {
  return normalizeRouteNoClient(val).replace(/\(.*?\)/g, '').trim();
}

async function resolveTagoRouteMeta(route) {
  if (route.tagoRouteId) {
    return {
      id: route.tagoRouteId,
      cityCode: route.cityCode || (route.city === 'daegu' ? '22' : '37100'),
      city: route.city === 'daegu' ? 'daegu' : 'gyeongsan',
    };
  }
  const cached = state.tagoRouteLookup.get(route.id);
  if (cached) return cached;
  if (!hasAnyDataKey()) return null;

  const headers = buildApiHeaders();
  const primaryCity = route.city === 'daegu' ? 'daegu' : 'gyeongsan';
  const normTarget = normalizeRouteNoClient(route.routeNo);
  const baseTarget = baseRouteNoClient(route.routeNo);
  const pickMatch = (routesList) => {
    const list = Array.isArray(routesList) ? routesList : [];
    return (
      list.find((x) => normalizeRouteNoClient(x.routeNo) === normTarget) ||
      list.find((x) => baseRouteNoClient(x.routeNo) === baseTarget) ||
      null
    );
  };

  try {
    const res = await fetch(
      `/api/buses/routes?city=${encodeURIComponent(primaryCity)}&query=${encodeURIComponent(route.routeNo)}`,
      { headers }
    );
    const json = res.ok ? await res.json() : { routes: [] };
    let matched = pickMatch(json.routes);

    // 1차 지자체에서 못 찾으면 대구+경산 통합 재조회 (경산↔대구 공동운행 노선 대응)
    if (!matched) {
      const res2 = await fetch(
        `/api/buses/routes?city=all&query=${encodeURIComponent(route.routeNo)}`,
        { headers }
      );
      const json2 = res2.ok ? await res2.json() : { routes: [] };
      matched = pickMatch(json2.routes);
    }

    if (matched?.id) {
      const meta = {
        id: matched.id,
        cityCode: String(matched.cityCode || route.cityCode || (primaryCity === 'daegu' ? '22' : '37100')),
        city: matched.city || primaryCity,
      };
      route.tagoRouteId = meta.id;
      route.cityCode = meta.cityCode;
      state.tagoRouteLookup.set(route.id, meta);
      return meta;
    }
  } catch {
    // ignore
  }
  return null;
}

async function ensureBusRouteGeometry(route) {
  if (!route || route.mode !== 'bus') return;
  if (Array.isArray(route.roadPaths) && route.roadPaths.length > 0) return;
  if (state.routeShapePending.has(route.id)) return;
  state.routeShapePending.add(route.id);

  try {
    const headers = buildApiHeaders();
    // 1) 공공 API 키가 있으면 TAGO 전체 경유 정류소 + OSRM 실제 도로 스냅 경로 조회
    if (hasAnyDataKey()) {
      const meta = await resolveTagoRouteMeta(route);
      const cityCode = meta?.cityCode || route.cityCode || (route.city === 'daegu' ? '22' : '37100');
      const qs = new URLSearchParams({
        cityCode,
        routeId: meta?.id || route.tagoRouteId || '',
        routeNo: route.routeNo || '',
      });
      const res = await fetch(`/api/buses/route-shape?${qs.toString()}`, { headers });
      if (res.ok) {
        const shape = await res.json();
        if (shape.live && Array.isArray(shape.roadPaths) && shape.roadPaths.length > 0) {
          route.roadPaths = shape.roadPaths;
          if (shape.routeId) route.tagoRouteId = shape.routeId;
          if (shape.cityCode) route.cityCode = String(shape.cityCode);
          if (Array.isArray(shape.stops) && shape.stops.length >= 2) {
            route.stops = shape.stops;
            route.isRealTagoStops = true;
          }
          state.transit.updateRouteGeometry(route.id, {
            stops: route.stops,
            trackPoints: shape.roadPaths[0],
            roadPaths: shape.roadPaths,
          });
          syncStaticMapLayers();
          return;
        }
      }
    }

    // 2) API 키가 없거나 TAGO 조회 불가 시, 기존 경유지라도 OSRM 도로 중심선에 스냅
    if (Array.isArray(route.stops) && route.stops.length >= 2) {
      const res = await fetch('/api/route-geometry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: route.stops.map((s) => ({ lat: s.lat, lng: s.lng })) }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json.roadSnapped && Array.isArray(json.path) && json.path.length >= 2) {
          route.roadPaths = [json.path];
          state.transit.updateRouteGeometry(route.id, {
            trackPoints: json.path,
            roadPaths: [json.path],
          });
          syncStaticMapLayers();
        }
      }
    }
  } catch {
    // graceful fallback
  } finally {
    state.routeShapePending.delete(route.id);
  }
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
        onViewportChange: (vp) => {
          state.viewport = vp;
          if (state.activeView !== 'map') return;
          syncStaticMapLayers();
          clearTimeout(viewportDebounceTimer);
          viewportDebounceTimer = setTimeout(() => {
            if (state.activeView === 'map') loadNearbyTagoStopsForViewport(vp);
          }, 240);
        },
      },
    });

    state.mapEngine = adapter;
    state.mapEngineType = engine;
    state.lastFallbackReason = fallbackReason || null;
    state.viewport = adapter.getViewport?.() || null;
    state.mapEngine.setMapType(state.mapStyle);
    updateStatusPill();
    syncStaticMapLayers();

    if (state.viewport) {
      loadNearbyTagoStopsForViewport(state.viewport);
    }

    if (fallbackReason) {
      showToast('카카오맵 로드 실패(키·JavaScript SDK 도메인·활성화 확인). 데모 지도로 표시합니다.');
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
  const allBusRoutes = getAllBusRoutes();

  state.mapEngine.renderSubwayAndActiveRoutes({
    subwayLines: SUBWAY_LINES,
    busRoutes: allBusRoutes,
    pinnedIds: state.pinnedRouteIds,
    focusedId: state.focusedRouteId,
    activeStopRouteIds: state.activeStopRouteIds,
  });

  const zoom = state.viewport?.zoom ?? 14;
  const busStops = getVisibleBusStops();
  const compactStops = state.liveBusStops.size > 0 && zoom <= 14;

  state.mapEngine.renderStaticMarkers({
    busStops,
    subwayStations: state.subwayStations,
    showBusStops: state.showBusStops,
    compactStops,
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

const POLL_MS_ULTRA = 5000;
const POLL_MS_TAGO = 15000;
const ARRIVAL_REFRESH_MS = 20000;

function formatLiveSourceLabel(src) {
  if (src === 'ULTRA_GNSS') return '초정밀 GNSS';
  if (src === 'DAEGU_BIS') return '대구 BIS';
  if (src === 'QUOTA_EXCEEDED') return '한도 초과';
  return 'TAGO GPS';
}

async function pollLiveBusesForRoutes() {
  if (!hasAnyDataKey() || document.hidden || livePollInFlight || state.activeView !== 'map') return;
  const targetRouteIds = new Set([...state.pinnedRouteIds, ...state.activeStopRouteIds]);
  if (state.focusedRouteId) targetRouteIds.add(state.focusedRouteId);
  if (targetRouteIds.size === 0) return;

  livePollInFlight = true;
  lastLivePollAt = Date.now();
  const headers = buildApiHeaders();
  let anyUpdated = false;
  let sawUltraLive = false;
  let sawQuotaError = false;

  try {
    await Promise.allSettled(
      Array.from(targetRouteIds).map(async (rid) => {
        const route = findRouteById(rid);
        if (!route || route.mode !== 'bus') return;

        // 활성화된 버스 노선의 도로 스냅 경로를 백그라운드 확보
        ensureBusRouteGeometry(route);

        try {
          const meta = await resolveTagoRouteMeta(route);
          const city = meta?.city || (route.city === 'daegu' ? 'daegu' : 'gyeongsan');
          const cityCode = meta?.cityCode || route.cityCode || (city === 'daegu' ? '22' : '37100');
          const qs = new URLSearchParams({
            city,
            cityCode,
            routeNo: route.routeNo,
            routeId: meta?.id || route.tagoRouteId || '',
          });
          if (Array.isArray(route.activeCandidates) && route.activeCandidates.length > 0) {
            qs.set('locked', '1');
            qs.set(
              'active',
              route.activeCandidates.map((c) => `${c.cityCode}:${c.routeId}`).join(',')
            );
          }

          const liveRes = await fetch(`/api/buses/live?${qs.toString()}`, { headers });
          if (!liveRes.ok) return;
          const liveJson = await liveRes.json();

          const buses = Array.isArray(liveJson.buses) ? liveJson.buses : [];
          const srcLabel = formatLiveSourceLabel(liveJson.source);
          const diagKey = route.city === 'daegu' || cityCode === '22' ? 'daegu' : 'gyeongsan';

          if (liveJson.diag?.ultra) {
            state.ultraDiag[diagKey] = liveJson.diag.ultra;
          }
          if (liveJson.diag?.quotaExceeded || liveJson.source === 'QUOTA_EXCEEDED') {
            sawQuotaError = true;
          }

          if (Array.isArray(liveJson.activeRouteIds) && liveJson.activeRouteIds.length > 0 && buses.length > 0) {
            route.activeCandidates = liveJson.activeRouteIds.slice(0, 2);
          }

          if (liveJson.activeRouteId) {
            const resolvedCode = String(liveJson.activeCityCode || cityCode);
            route.tagoRouteId = liveJson.activeRouteId;
            route.cityCode = resolvedCode;
            state.tagoRouteLookup.set(route.id, {
              id: liveJson.activeRouteId,
              cityCode: resolvedCode,
              city: resolvedCode === '22' ? 'daegu' : 'gyeongsan',
            });
          }

          const prevDiag = state.liveDiag[diagKey];
          if (
            buses.length > 0 ||
            liveJson.diag?.quotaExceeded ||
            !prevDiag ||
            prevDiag.count === 0 ||
            Date.now() - prevDiag.updatedAt > 25000
          ) {
            state.liveDiag[diagKey] = {
              routeNo: route.routeNo,
              count: buses.length,
              source: srcLabel,
              mode: liveJson.diag?.mode || '',
              quotaExceeded: Boolean(liveJson.diag?.quotaExceeded),
              errors: Array.isArray(liveJson.diag?.errors) ? liveJson.diag.errors : [],
              updatedAt: Date.now(),
            };
          }

          if (liveJson.live && buses.length > 0) {
            state.transit.injectLiveApiBuses(route.id, buses, srcLabel);
            state.liveApiActive = true;
            state.liveApiSource = srcLabel;
            state.quotaExceeded = false;
            state.emptyLiveToastShown.delete(route.id);
            if (liveJson.source === 'ULTRA_GNSS') sawUltraLive = true;
            anyUpdated = true;

            // 현재 열려 있는 실정류장에 도착하는 노선의 실시간 차량들을 지도 표시 집합에 포함
            if (state.activeStopRouteIds.has(route.id)) {
              for (const v of state.transit.getVehiclesByRoute(route.id)) {
                state.activeStopVehicleIds.add(v.id);
              }
            }
          } else if (
            route.isDynamicTago &&
            state.pinnedRouteIds.has(route.id) &&
            state.transit.getVehiclesByRoute(route.id).length === 0 &&
            !state.emptyLiveToastShown.has(route.id) &&
            !liveJson.diag?.quotaExceeded
          ) {
            state.emptyLiveToastShown.add(route.id);
            showToast(`${route.routeNo}번 실시간 차량이 조회되지 않았습니다. (운행시간 외 또는 상단 설정 확인)`);
          }
        } catch {
          // keep smooth fallback on individual failure
        }
      })
    );
  } finally {
    livePollInFlight = false;
  }

  if (sawQuotaError) {
    state.quotaExceeded = true;
    updateStatusPill();
    if (!state.quotaToastShown) {
      state.quotaToastShown = true;
      showToast('공공데이터포털 일일 호출 한도를 초과했습니다. 상단 설정에서 상세 상태를 확인하세요.');
    }
  }

  // 초정밀 GNSS가 활성화된 경우 5초, TAGO/대구 BIS는 15초로 폴링 주기 자동 조절
  const desiredPollMs = sawUltraLive ? POLL_MS_ULTRA : POLL_MS_TAGO;
  if (desiredPollMs !== state.pollIntervalMs) {
    state.pollIntervalMs = desiredPollMs;
    if (!document.hidden && livePollTimer) {
      clearInterval(livePollTimer);
      livePollTimer = setInterval(pollLiveBusesForRoutes, state.pollIntervalMs);
    }
  }

  if (anyUpdated) {
    updateStatusPill();
    renderPinnedStrip();
    if (state.selectedStop) renderStopSheet();
    if (!dom.pickerModal.classList.contains('hidden')) renderPickerList();
  }
  if (!dom.settingsModal.classList.contains('hidden')) {
    renderSettingsDiag();
  }
}

function scheduleLivePolling({ immediate = true } = {}) {
  clearInterval(livePollTimer);
  livePollTimer = null;
  if (!hasAnyDataKey() || document.hidden || state.activeView !== 'map') return;
  if (immediate) pollLiveBusesForRoutes();
  livePollTimer = setInterval(pollLiveBusesForRoutes, state.pollIntervalMs || POLL_MS_TAGO);
}

/* ==================== Real TAGO Stop Arrivals ==================== */

function findCoLocatedOppositeCityStop(stop) {
  if (!stop || !stop.cityCode) return null;
  const isOppositeSide = String(stop.name || '').includes('건너');
  let best = null;
  let bestDist = Infinity;

  for (const other of state.liveBusStops.values()) {
    if (!other || other.id === stop.id || other.cityCode === stop.cityCode) continue;
    const d = haversineMeters(stop.lat, stop.lng, other.lat, other.lng);
    if (d > 55) continue;
    if (d > 22 && String(other.name || '').includes('건너') !== isOppositeSide) continue;
    if (d < bestDist) {
      bestDist = d;
      best = other;
    }
  }
  return best;
}

async function fetchLiveArrivalsForStop(stop) {
  if (!stop || stop.kind !== 'bus' || !stop.isRealTago || !hasAnyDataKey() || document.hidden) return;

  const isFirst = !state.liveStopArrivals || state.liveStopArrivals.stopId !== stop.id;
  if (isFirst) {
    state.liveStopArrivals = {
      stopId: stop.id,
      loading: true,
      items: [],
      isLive: true,
      fetchedAt: Date.now(),
    };
    renderStopSheet();
  }

  try {
    const headers = buildApiHeaders();
    const twinStop = findCoLocatedOppositeCityStop(stop);
    const targetStops = twinStop ? [stop, twinStop] : [stop];

    const responses = await Promise.all(
      targetStops.map(async (st) => {
        try {
          const qs = new URLSearchParams({
            cityCode: st.cityCode || '37100',
            nodeId: st.id,
          });
          const res = await fetch(`/api/buses/arrivals?${qs.toString()}`, { headers });
          if (!res.ok) return { st, live: false, arrivals: [], error: '' };
          const json = await res.json();
          return {
            st,
            live: Boolean(json.live),
            arrivals: Array.isArray(json.arrivals) ? json.arrivals : [],
            error: String(json.error || ''),
          };
        } catch {
          return { st, live: false, arrivals: [], error: '' };
        }
      })
    );

    if (!state.selectedStop || state.selectedStop.id !== stop.id) return;

    const mapped = [];
    let anyLive = false;
    for (const r of responses) {
      if (r.live) anyLive = true;
      if (r.error && /LIMITED_NUMBER|QUOTA|429/i.test(r.error)) {
        state.quotaExceeded = true;
        updateStatusPill();
      }
      for (const a of r.arrivals) {
        const effCityCode = String(a.cityCode || r.st.cityCode || '37100');
        const route = ensureBusRoute({
          tagoRouteId: a.routeId,
          routeNo: a.routeNo,
          cityCode: effCityCode,
          routeType: a.routeType,
        });
        mapped.push({
          routeId: route.id,
          routeNo: route.routeNo,
          color: route.color,
          directionLabel: a.routeType || route.summary,
          baseEtaSec: a.arrTimeSec,
          etaSec: a.arrTimeSec,
          stopsAway: a.arrPrevStops,
          lowFloor: a.lowFloor,
          isLiveApi: true,
        });
      }
    }

    // 대구·경산 경계 공동정류장 중복 도착 항목 병합 (동일 노선 + 유사 도착시간)
    mapped.sort((a, b) => a.etaSec - b.etaSec);
    const items = [];
    for (const item of mapped) {
      const normNo = normalizeRouteNoClient(item.routeNo);
      const dup = items.find(
        (x) => normalizeRouteNoClient(x.routeNo) === normNo && Math.abs(x.etaSec - item.etaSec) <= 45
      );
      if (!dup) items.push(item);
    }

    state.liveStopArrivals = {
      stopId: stop.id,
      loading: false,
      items,
      isLive: anyLive,
      fetchedAt: Date.now(),
    };

    // 상위 4개 도착 노선의 실시간 버스 위치를 지도에 표시 (API 트래픽 절감)
    const topRouteIds = [...new Set(items.map((x) => x.routeId))].slice(0, 4);
    state.activeStopRouteIds = new Set(topRouteIds);
    state.activeStopVehicleIds = new Set();
    for (const rid of topRouteIds) {
      for (const v of state.transit.getVehiclesByRoute(rid)) {
        state.activeStopVehicleIds.add(v.id);
      }
    }

    renderStopSheet();
    syncStaticMapLayers();
    pollLiveBusesForRoutes();
  } catch {
    if (!state.selectedStop || state.selectedStop.id !== stop.id) return;
    state.liveStopArrivals = {
      stopId: stop.id,
      loading: false,
      items: [],
      isLive: false,
      fetchedAt: Date.now(),
    };
    renderStopSheet();
  }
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
    const r = findRouteById(rid);
    if (!r) continue;
    const cnt = state.transit.getVehiclesByRoute(rid).length;
    const focused = state.focusedRouteId === rid;
    html += `
      <span class="pinned-chip ${focused ? 'is-focused' : ''}" style="background:${r.color}">
        <button class="pinned-chip-main" type="button" data-focus-pinned="${r.id}">
          <span>${escapeHtml(r.routeNo)}</span>
          <span style="font-family:var(--font-mono);opacity:0.88">(${cnt})</span>
        </button>
        <button class="pinned-chip-x" type="button" data-unpin="${r.id}" aria-label="${escapeHtml(r.routeNo)} 해제">✕</button>
      </span>
    `;
  }
  dom.pinnedStrip.innerHTML = html;
  syncEmptyHint();
}

function togglePinRoute(routeId) {
  const route = findRouteById(routeId);
  if (!route) return;
  if (state.pinnedRouteIds.has(routeId)) {
    state.pinnedRouteIds.delete(routeId);
    if (state.focusedRouteId === routeId) state.focusedRouteId = null;
    showToast(`${route.routeNo} 상시 표시를 해제했습니다.`);
  } else {
    state.pinnedRouteIds.add(routeId);
    showToast(`${route.routeNo} 운행 차량 전체를 지도에 고정했습니다.`);
    if (route.mode === 'bus') ensureBusRouteGeometry(route);
  }
  savePinnedRoutes();
  renderPinnedStrip();
  syncStaticMapLayers();
  if (state.selectedStop) renderStopSheet();
  if (state.selectedVehicleId) renderVehicleHud();
  if (!dom.pickerModal.classList.contains('hidden')) renderPickerList();
  pollLiveBusesForRoutes();
}

function scheduleArrivalRefresh(stop, { immediate = false } = {}) {
  clearInterval(arrivalRefreshTimer);
  arrivalRefreshTimer = null;
  if (!stop || stop.kind !== 'bus' || !stop.isRealTago || !hasAnyDataKey()) return;
  if (immediate && !document.hidden) {
    fetchLiveArrivalsForStop(stop);
  }
  arrivalRefreshTimer = setInterval(() => {
    if (!document.hidden && state.selectedStop?.id === stop.id) {
      fetchLiveArrivalsForStop(stop);
    }
  }, ARRIVAL_REFRESH_MS);
}

function selectStopOrStation(stop) {
  state.selectedStop = stop;
  state.selectedVehicleId = null;
  state.followVehicle = false;
  state.liveStopArrivals = null;
  state.activeStopVehicleIds.clear();
  state.activeStopRouteIds.clear();
  clearInterval(arrivalRefreshTimer);
  arrivalRefreshTimer = null;
  dom.vehicleHud.classList.add('hidden');
  state.mapEngine?.panTo(stop.lat, stop.lng, stop.kind === 'bus' ? 16 : 14);
  renderStopSheet();
  syncStaticMapLayers();
  syncEmptyHint();

  if (stop.kind === 'bus' && stop.isRealTago && hasAnyDataKey()) {
    scheduleArrivalRefresh(stop, { immediate: true });
  } else if (stop.kind === 'bus') {
    pollLiveBusesForRoutes();
  }
}

function closeStopSheet() {
  state.selectedStop = null;
  state.liveStopArrivals = null;
  clearInterval(arrivalRefreshTimer);
  arrivalRefreshTimer = null;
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
  dom.stopKindBadge.textContent =
    s.kind === 'subway' ? s.lines?.join('·') || '지하철' : s.isRealTago ? 'TAGO 정류장' : '버스정류장';
  dom.stopKindBadge.style.background = s.kind === 'subway' ? s.color || '#00AA80' : '#0d9488';
  dom.stopTitle.textContent = s.kind === 'subway' ? `${s.name}역` : s.name;

  // 1) 실제 TAGO 정류장 실시간 도착정보 우선 렌더링 (매초 실시간 카운트다운)
  if (s.kind === 'bus' && s.isRealTago && state.liveStopArrivals?.stopId === s.id) {
    const live = state.liveStopArrivals;
    if (live.loading) {
      dom.stopSub.textContent = `${s.nodeNo ? `정류소 ${s.nodeNo} · ` : ''}TAGO 실시간 도착정보 불러오는 중...`;
      dom.stopArrivalList.innerHTML = `<div style="padding:22px;text-align:center;color:#64748b;font-size:12.5px">실시간 도착 버스를 조회하고 있습니다...</div>`;
      return;
    }

    const items = live.items || [];
    const elapsedSec = Math.max(0, Math.floor((Date.now() - (live.fetchedAt || Date.now())) / 1000));
    const freshness = state.quotaExceeded
      ? '공공 API 한도 초과'
      : elapsedSec >= 45
        ? `${elapsedSec}초 전 갱신(지연)`
        : `${elapsedSec}초 전 갱신`;
    dom.stopSub.textContent = `${s.nodeNo ? `정류소 ${s.nodeNo} · ` : ''}도착 예정 ${items.length}건 · ${freshness}`;

    if (items.length === 0) {
      dom.stopArrivalList.innerHTML = `<div style="padding:22px;text-align:center;color:#64748b;font-size:12.5px">${
        state.quotaExceeded
          ? '공공데이터포털 일일 호출 한도를 초과해 도착 정보를 불러올 수 없습니다.'
          : '현재 도착 예정인 버스가 없습니다. (운행 종료 또는 대기 중)'
      }</div>`;
      return;
    }

    dom.stopArrivalList.innerHTML = items
      .slice(0, 12)
      .map((a) => {
        const pinned = state.pinnedRouteIds.has(a.routeId);
        const liveVeh = state.transit.getVehiclesByRoute(a.routeId)[0];
        const remSec = Math.max(0, (a.baseEtaSec ?? a.etaSec ?? 0) - elapsedSec);
        return `
          <div class="arr-row">
            <button class="arr-main" type="button" ${
              liveVeh ? `data-locate-veh="${liveVeh.id}"` : `data-focus-route="${a.routeId}"`
            }>
              <span class="route-badge" style="background:${a.color}">${escapeHtml(a.routeNo)}</span>
              <div class="arr-info">
                <div class="arr-line1">
                  <span class="arr-dir">${escapeHtml(a.directionLabel)}</span>
                  <span class="arr-eta ${remSec <= 120 ? 'is-soon' : ''}">${formatEta(remSec)}</span>
                </div>
                <div class="arr-line2">
                  <span>TAGO 실시간${a.lowFloor ? ' · 저상' : ''}${
                    liveVeh && liveVeh.speedKmh !== null && Number.isFinite(liveVeh.speedKmh)
                      ? ` · ${Math.round(liveVeh.speedKmh)}km/h`
                      : ''
                  }</span>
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
    return;
  }

  // 2) 비실시간(프리셋) 버스 정류장이 선택된 경우 가짜 도착정보 대신 안내 표시
  if (s.kind === 'bus') {
    state.activeStopVehicleIds.clear();
    state.activeStopRouteIds.clear();
    dom.stopSub.textContent = hasAnyDataKey()
      ? '지도를 확대해 실제 TAGO 정류장(B)을 선택해 주세요'
      : '상단 설정에서 공공 API 키를 연결하면 실시간 도착정보가 표시됩니다';
    dom.stopArrivalList.innerHTML = `<div style="padding:22px;text-align:center;color:#64748b;font-size:12.5px">${
      state.quotaExceeded
        ? '공공 API 일일 호출 한도를 초과해 도착 정보를 불러올 수 없습니다.'
        : '가짜 시뮬레이션 버스는 표시하지 않습니다. 지도를 확대해 실제 TAGO 정류장 핀을 눌러 주세요.'
    }</div>`;
    return;
  }

  // 3) 지하철역 양방향 시각표 도착 목록
  const arrivals = state.transit.getArrivalsForTarget(s);
  state.activeStopVehicleIds = new Set(arrivals.map((a) => a.vehicleId));
  state.activeStopRouteIds = new Set(arrivals.map((a) => a.routeId));

  dom.stopSub.textContent = `양방향 접근 열차 ${arrivals.length}대 · 시각표 기반`;

  if (arrivals.length === 0) {
    dom.stopArrivalList.innerHTML = `<div style="padding:22px;text-align:center;color:#64748b;font-size:12.5px">현재 접근 중인 열차가 없습니다.</div>`;
    return;
  }

  dom.stopArrivalList.innerHTML = arrivals
    .slice(0, 10)
    .map((a) => {
      const pinned = state.pinnedRouteIds.has(a.routeId);
      const speedLabel =
        a.speedKmh !== null && Number.isFinite(a.speedKmh) ? `${a.speedKmh}km/h` : '실시간 운행';
      const stopPosLabel = a.isTerminusDeparture
        ? '당역 출발 대기'
        : a.stopsAway === 0
          ? '당역 진입·정차'
          : a.stopsAway <= 1
            ? '전 정류장 출발'
            : `${a.stopsAway}정거장 전`;
      return `
        <div class="arr-row">
          <button class="arr-main" type="button" data-locate-veh="${a.vehicleId}">
            <span class="route-badge" style="background:${a.color}">${escapeHtml(a.routeNo)}</span>
            <div class="arr-info">
              <div class="arr-line1">
                <span class="arr-dir">${escapeHtml(a.directionLabel)}</span>
                <span class="arr-eta ${a.etaSec <= 120 ? 'is-soon' : ''}">${formatEta(a.etaSec)}</span>
              </div>
              <div class="arr-line2">
                <span>${speedLabel}${a.lowFloor ? ' · 저상' : ''}</span>
                <span>${stopPosLabel}</span>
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
  const route = findRouteById(v.routeId);
  if (route?.mode === 'bus') ensureBusRouteGeometry(route);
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

  const hasSpeed = v.speedKmh !== null && Number.isFinite(v.speedKmh);
  const spd = hasSpeed ? Math.round(v.speedKmh) : null;
  dom.hudSpeed.textContent = spd === null ? '--' : String(spd);
  dom.hudHeading.textContent = `${bearingToKorean(v.heading)} ${Math.round(v.heading)}°`;
  const pct = spd === null ? 35 : Math.min(100, Math.round((spd / (v.mode === 'subway' ? 100 : 75)) * 100));
  dom.hudSpeedBar.style.width = `${pct}%`;
  dom.hudSpeedBar.style.background = spd !== null && spd < 4 ? '#f59e0b' : '#38bdf8';
  dom.hudNextStop.textContent = v.nextStopName || '-';
  dom.hudEta.textContent = formatEta(v.etaSec);

  const tags = [
    v.signalType,
    ...(v.mode === 'bus' && v.speedEstimated ? ['추정 속도'] : []),
    v.mode === 'bus' ? (v.lowFloor ? '저상버스' : '일반버스') : '도시철도',
  ];
  dom.hudTags.innerHTML = tags
    .map((t, i) => `<span class="hud-tag ${i === 0 ? 'is-gnss' : ''}">${escapeHtml(t)}</span>`)
    .join('');

  const pinned = state.pinnedRouteIds.has(v.routeId);
  const cnt = state.transit.getVehiclesByRoute(v.routeId).length;
  dom.hudPinBtn.textContent = pinned ? `📌 고정 해제 (${cnt}대)` : `📌 ${v.routeNo} 고정 (${cnt}대)`;
  dom.hudFollowBtn.textContent = state.followVehicle ? '추적 중 (해제)' : '카메라 따라가기';
  dom.hudFollowBtn.classList.toggle('is-following', state.followVehicle);
  dom.hudFollowBtn.classList.toggle('is-primary', !state.followVehicle);
}

function renderPickerList() {
  const allBuses = getAllBusRoutes();
  document.querySelectorAll('.ptab-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.ptab === state.pickerTab);
    if (b.dataset.ptab === 'bus') {
      b.textContent = `경산·대구 버스 (${allBuses.length})`;
    }
  });
  const list = state.pickerTab === 'bus' ? allBuses : SUBWAY_LINES;
  dom.pickerList.innerHTML = list
    .map((r) => {
      const pinned = state.pinnedRouteIds.has(r.id);
      const cnt = state.transit.getVehiclesByRoute(r.id).length;
      return `
        <button class="picker-row ${pinned ? 'is-pinned' : ''}" type="button" data-pick-route="${r.id}">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            <span class="route-badge" style="background:${r.color}">${escapeHtml(r.routeNo)}</span>
            <div style="min-width:0">
              <div style="font-size:13px;font-weight:750">${escapeHtml(r.name)} <span style="font-family:var(--font-mono);font-size:11.5px;color:#64748b">· ${cnt}대</span></div>
              <div style="font-size:11.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(r.summary)}</div>
            </div>
          </div>
          <span style="font-size:12px;font-weight:750;flex-shrink:0;color:${pinned ? '#059669' : '#0f62fe'}">${pinned ? '✓ 고정됨' : '+ 추가'}</span>
        </button>
      `;
    })
    .join('');
}

let lastSearchQuery = '';
let remoteSearchCache = { query: '', routes: [], stops: [] };

function renderSearchDropdown(query) {
  const q = query.trim().toLowerCase();
  if (!q) {
    dom.searchDropdown.classList.add('hidden');
    return;
  }

  const localRoutes = getAllRoutes()
    .filter(
      (r) =>
        r.routeNo.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        (r.summary || '').toLowerCase().includes(q)
    )
    .slice(0, 5);

  const remoteRoutes =
    remoteSearchCache.query === q
      ? remoteSearchCache.routes.filter(
          (rr) => !localRoutes.some((lr) => lr.routeNo === rr.routeNo && lr.cityCode === rr.cityCode)
        )
      : [];

  const stopPool = state.liveBusStops.size > 0 ? Array.from(state.liveBusStops.values()) : ALL_BUS_STOPS;
  const localStops = stopPool
    .filter((s) => s.name.toLowerCase().includes(q) || (s.nodeNo || '').includes(q))
    .slice(0, 5);
  const remoteStops =
    remoteSearchCache.query === q
      ? remoteSearchCache.stops.filter((rs) => !localStops.some((ls) => ls.id === rs.id))
      : [];

  const stops = [...localStops, ...remoteStops].slice(0, 6);
  const subways = state.subwayStations.filter((s) => s.name.toLowerCase().includes(q)).slice(0, 5);

  if (!localRoutes.length && !remoteRoutes.length && !stops.length && !subways.length) {
    dom.searchDropdown.innerHTML = `<div style="padding:16px;text-align:center;color:#64748b;font-size:12.5px">검색 결과가 없습니다.</div>`;
    dom.searchDropdown.classList.remove('hidden');
    return;
  }

  let html = '';
  const mergedRoutes = [...localRoutes, ...remoteRoutes].slice(0, 6);
  if (mergedRoutes.length) {
    html += `<div class="sd-label">노선 (누르면 지도에 상시 고정)</div>`;
    html += mergedRoutes
      .map((r) => {
        const pinned = state.pinnedRouteIds.has(r.id);
        return `
          <button class="sd-item" type="button" data-search-pin="${r.id}">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <span class="route-badge" style="background:${r.color};min-width:46px;height:24px">${escapeHtml(r.routeNo)}</span>
              <span style="font-size:12.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.summary || r.name)}</span>
            </div>
            <span style="font-size:12px;font-weight:750;color:${pinned ? '#059669' : '#0f62fe'};flex-shrink:0">${pinned ? '고정됨' : '+ 고정'}</span>
          </button>
        `;
      })
      .join('');
  }

  if (stops.length) {
    html += `<div class="sd-label">경산·신매 버스정류장${state.liveBusStops.size > 0 || remoteStops.length ? ' (TAGO 실제 위치)' : ''}</div>`;
    html += stops
      .map(
        (s) => `
          <button class="sd-item" type="button" data-search-stop="${s.id}">
            <span style="font-size:13px;font-weight:700">B · ${escapeHtml(s.name)}</span>
            <span style="font-family:var(--font-mono);font-size:11.5px;color:#64748b">${escapeHtml(s.nodeNo || '')}</span>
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
          <button class="sd-item" type="button" data-search-subway="${escapeHtml(s.name)}">
            <span style="font-size:13px;font-weight:700">${escapeHtml(s.name)}역</span>
            <span style="font-size:12px;font-weight:700;color:${s.color}">${escapeHtml(s.lines.join('·'))}</span>
          </button>
        `
      )
      .join('');
  }

  dom.searchDropdown.innerHTML = html;
  dom.searchDropdown.classList.remove('hidden');
}

async function fetchRemoteTagoSearch(rawQuery) {
  const q = rawQuery.trim().toLowerCase();
  if (!q || !hasAnyDataKey()) return;
  lastSearchQuery = q;
  const headers = buildApiHeaders();

  try {
    const [routeRes, stopRes] = await Promise.all([
      fetch(`/api/buses/routes?city=all&query=${encodeURIComponent(rawQuery.trim())}`, { headers }).catch(() => null),
      q.length >= 2
        ? fetch(`/api/buses/stop-search?query=${encodeURIComponent(rawQuery.trim())}`, { headers }).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (lastSearchQuery !== q) return;

    const rJson = routeRes && routeRes.ok ? await routeRes.json() : { routes: [] };
    const sJson = stopRes && stopRes.ok ? await stopRes.json() : { stops: [] };

    const registeredRoutes = (rJson.routes || []).slice(0, 6).map((item) =>
      ensureBusRoute({
        tagoRouteId: item.id,
        routeNo: item.routeNo,
        cityCode: item.cityCode,
        routeType: item.routeType,
        summary: item.startNode && item.endNode ? `${item.startNode} ↔ ${item.endNode}` : item.routeType,
      })
    );

    const foundStops = [];
    for (const s of (sJson.stops || []).slice(0, 6)) {
      const stopObj = {
        id: s.id,
        name: s.name,
        nodeNo: s.nodeNo || '',
        cityCode: String(s.cityCode || '37100'),
        lat: s.lat,
        lng: s.lng,
        kind: 'bus',
        isRealTago: true,
      };
      state.liveBusStops.set(stopObj.id, stopObj);
      foundStops.push(stopObj);
    }

    remoteSearchCache = { query: q, routes: registeredRoutes, stops: foundStops };
    renderSearchDropdown(dom.searchInput.value);
  } catch {
    // ignore remote search failure
  }
}

/* ==================== Event Wiring ==================== */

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

  const stopStatus =
    state.liveBusStops.size > 0
      ? `<span class="diag-badge is-ok">● TAGO 실정류소 ${state.liveBusStops.size}개 동기화</span>`
      : hasAnyDataKey()
        ? '<span class="diag-badge is-warn">● 경산~신매 영역 확대 시 TAGO 정류소 로드</span>'
        : '<span class="diag-badge is-warn">● 데모 정류소 모드</span>';

  const metroStatus = state.metroGeoLoaded
    ? '<span class="diag-badge is-ok">● OSM 실제 선로·역사 정렬 완료</span>'
    : '<span class="diag-badge is-warn">● 실제 선로 로딩 중</span>';

  const formatUltraDiag = (label, u) => {
    if (!u) return '';
    if (u.status === 'OK') {
      return `<div class="diag-row"><span>${label} 초정밀(15157601)</span><span class="diag-badge is-ok">● 수신 정상 (관내 ${u.cityTotalCount}대)</span></div>`;
    }
    if (u.status === 'NO_DATA_FOR_REGION') {
      return `<div class="diag-row"><span>${label} 초정밀(15157601)</span><span class="diag-badge is-warn">● 미송출 지자체 (TAGO 자동 전환)</span></div>`;
    }
    if (u.status === 'QUOTA_EXCEEDED') {
      return `<div class="diag-row"><span>${label} 초정밀(15157601)</span><span class="diag-badge is-warn">● 일일 호출 한도 초과</span></div>`;
    }
    if (u.status === 'AUTH_ERROR') {
      return `<div class="diag-row"><span>${label} 초정밀(15157601)</span><span class="diag-badge is-warn">● 미승인 또는 인증키 오류</span></div>`;
    }
    const errTxt = u.error ? ` · ${escapeHtml(String(u.error).slice(0, 50))}` : '';
    return `<div class="diag-row"><span>${label} 초정밀(15157601)</span><span class="diag-badge is-warn">● 오류${errTxt}</span></div>`;
  };

  const formatCityDiag = (label, d) => {
    if (!d) return '';
    if (d.quotaExceeded) {
      return `<div class="diag-row"><span>${label} 실시간 버스</span><span class="diag-badge is-warn">● 일일 API 한도 초과 (자정 초기화)</span></div>`;
    }
    if (d.count > 0) {
      const modeTag = d.mode === 'locked' ? ' · 절약고정' : d.mode === 'ultra' ? ' · 초정밀' : '';
      return `<div class="diag-row"><span>${label} 실시간 버스</span><span class="diag-badge is-ok">● ${escapeHtml(d.routeNo)}번 ${d.count}대 (${escapeHtml(d.source)}${modeTag})</span></div>`;
    }
    const errTxt = d.errors?.length ? ` · ${escapeHtml(d.errors[0].slice(0, 55))}` : ' (운행 0대 또는 미승인)';
    return `<div class="diag-row"><span>${label} 실시간 버스</span><span class="diag-badge is-warn">● ${escapeHtml(d.routeNo)}번 미수신${errTxt}</span></div>`;
  };

  const pollStatus = hasAnyDataKey()
    ? `<span class="diag-badge is-ok">● ${Math.round(state.pollIntervalMs / 1000)}초 주기 (백그라운드 자동 중지)</span>`
    : '<span class="diag-badge is-warn">● 시뮬레이션 모드</span>';

  const errBlock = state.lastFallbackReason
    ? `<div class="diag-err"><strong>원인:</strong> ${escapeHtml(state.lastFallbackReason)}</div>`
    : state.quotaExceeded
      ? `<div class="diag-err"><strong>트래픽 경고:</strong> 공공데이터포털 일일 호출 한도를 초과했습니다. 내일 초기화되거나 공공데이터포털에서 운영계정 트래픽 증설을 신청해 주세요.</div>`
      : '';

  dom.settingsDiag.innerHTML = `
    <div class="diag-row"><span>지도 엔진</span>${kakaoStatus}</div>
    <div class="diag-row"><span>지하철 선로</span>${metroStatus}</div>
    <div class="diag-row"><span>버스 정류장</span>${stopStatus}</div>
    <div class="diag-row"><span>공공데이터 API</span>${dataStatus}</div>
    <div class="diag-row"><span>실시간 폴링</span>${pollStatus}</div>
    ${formatUltraDiag('경산', state.ultraDiag.gyeongsan)}
    ${formatUltraDiag('대구', state.ultraDiag.daegu)}
    ${formatCityDiag('경산', state.liveDiag.gyeongsan)}
    ${formatCityDiag('대구', state.liveDiag.daegu)}
    <div class="diag-row" style="margin-top:4px"><span>JavaScript SDK 도메인</span><code>${escapeHtml(origin)}</code></div>
    ${errBlock}
  `;
}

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
    clearTimeout(searchDebounceTimer);
    if (v.trim() && hasAnyDataKey()) {
      searchDebounceTimer = setTimeout(() => fetchRemoteTagoSearch(v), 300);
    }
  });

  dom.searchClearBtn.addEventListener('click', () => {
    dom.searchInput.value = '';
    dom.searchClearBtn.classList.add('hidden');
    dom.searchDropdown.classList.add('hidden');
  });

  dom.searchDropdown.addEventListener('click', async (e) => {
    const pinBtn = e.target.closest('[data-search-pin]');
    if (pinBtn) {
      const rid = pinBtn.dataset.searchPin;
      if (!state.pinnedRouteIds.has(rid)) state.pinnedRouteIds.add(rid);
      state.focusedRouteId = rid;
      savePinnedRoutes();
      dom.searchDropdown.classList.add('hidden');
      dom.searchInput.value = '';
      dom.searchClearBtn.classList.add('hidden');
      renderPinnedStrip();
      syncStaticMapLayers();

      const r = findRouteById(rid);
      await Promise.allSettled([
        pollLiveBusesForRoutes(),
        r?.mode === 'bus' ? ensureBusRouteGeometry(r) : Promise.resolve(),
      ]);

      const vehs = state.transit.getVehiclesByRoute(rid);
      if (r?.roadPaths?.[0]?.length) state.mapEngine?.fitPoints(r.roadPaths[0]);
      else if (r?.masterTrack?.length) state.mapEngine?.fitPoints(r.masterTrack);
      else if (r?.trackPaths?.[0]?.length) state.mapEngine?.fitPoints(r.trackPaths[0]);
      else if (r?.stops?.length) state.mapEngine?.fitPoints(r.stops);
      else if (vehs.length) state.mapEngine?.fitPoints(vehs);

      renderPinnedStrip();
      syncStaticMapLayers();
      return;
    }

    const stBtn = e.target.closest('[data-search-stop]');
    if (stBtn) {
      const sid = stBtn.dataset.searchStop;
      const s = state.liveBusStops.get(sid) || ALL_BUS_STOPS.find((x) => x.id === sid);
      if (s) selectStopOrStation(s);
      dom.searchDropdown.classList.add('hidden');
      dom.searchInput.value = '';
      dom.searchClearBtn.classList.add('hidden');
      return;
    }

    const subBtn = e.target.closest('[data-search-subway]');
    if (subBtn) {
      const s = state.subwayStations.find((x) => x.name === subBtn.dataset.searchSubway);
      if (s) selectStopOrStation(s);
      dom.searchDropdown.classList.add('hidden');
      dom.searchInput.value = '';
      dom.searchClearBtn.classList.add('hidden');
    }
  });

  dom.pinnedStrip.addEventListener('click', async (e) => {
    const unpin = e.target.closest('[data-unpin]');
    if (unpin) {
      togglePinRoute(unpin.dataset.unpin);
      return;
    }
    const foc = e.target.closest('[data-focus-pinned]');
    if (foc) {
      const rid = foc.dataset.focusPinned;
      state.focusedRouteId = state.focusedRouteId === rid ? null : rid;
      const r = findRouteById(rid);
      if (r && state.focusedRouteId) {
        if (r.mode === 'bus') {
          await Promise.allSettled([ensureBusRouteGeometry(r), pollLiveBusesForRoutes()]);
        }
        const vehs = state.transit.getVehiclesByRoute(rid);
        if (r.roadPaths?.[0]?.length) state.mapEngine?.fitPoints(r.roadPaths[0]);
        else if (r.masterTrack?.length) state.mapEngine?.fitPoints(r.masterTrack);
        else if (r.trackPaths?.[0]?.length) state.mapEngine?.fitPoints(r.trackPaths[0]);
        else if (r.stops?.length) state.mapEngine?.fitPoints(r.stops);
        else if (vehs.length) state.mapEngine?.fitPoints(vehs);
      }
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
  dom.stopArrivalList.addEventListener('click', async (e) => {
    const pin = e.target.closest('[data-pin-route]');
    if (pin) {
      togglePinRoute(pin.dataset.pinRoute);
      return;
    }
    const loc = e.target.closest('[data-locate-veh]');
    if (loc) {
      selectVehicle(loc.dataset.locateVeh, true);
      return;
    }
    const focRoute = e.target.closest('[data-focus-route]');
    if (focRoute) {
      const rid = focRoute.dataset.focusRoute;
      state.focusedRouteId = rid;
      const r = findRouteById(rid);
      if (r) {
        await ensureBusRouteGeometry(r);
        await pollLiveBusesForRoutes();
        const veh = state.transit.getVehiclesByRoute(rid)[0];
        if (veh) selectVehicle(veh.id, true);
        else if (r.roadPaths?.[0]?.length) state.mapEngine?.fitPoints(r.roadPaths[0]);
      }
      syncStaticMapLayers();
    }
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

  // View Switcher (출발 보드 <-> 지도)
  dom.viewBoardBtn?.addEventListener('click', () => switchView('board'));
  dom.viewMapBtn?.addEventListener('click', () => switchView('map'));
  dom.addStopToBoardBtn?.addEventListener('click', () => {
    if (state.selectedStop && boardCtrl) {
      boardCtrl.addStopFromMap(state.selectedStop);
    }
  });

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
    state.liveApiSource = null;
    state.liveDiag = { daegu: null, gyeongsan: null };
    state.ultraDiag = { daegu: null, gyeongsan: null };
    state.quotaExceeded = false;
    state.quotaToastShown = false;
    state.emptyLiveToastShown.clear();
    state.liveBusStops.clear();
    state.fetchedStopCells.clear();
    state.nearbyStopsAttempted = false;
    updateStatusPill();
    boardCtrl?.onApiConfigChanged();
    if (state.mapInitialized) {
      await initMap();
      if (state.activeView === 'map') scheduleLivePolling();
    }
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
    state.liveApiSource = null;
    state.liveDiag = { daegu: null, gyeongsan: null };
    state.ultraDiag = { daegu: null, gyeongsan: null };
    state.quotaExceeded = false;
    state.quotaToastShown = false;
    state.emptyLiveToastShown.clear();
    state.liveBusStops.clear();
    state.fetchedStopCells.clear();
    state.nearbyStopsAttempted = false;
    updateStatusPill();
    boardCtrl?.onApiConfigChanged();
    if (state.mapInitialized) {
      await initMap();
    }
    showToast('입력한 API 키를 초기화했습니다.');
  });
}

/* ==================== View Switching (Commute Board <-> Map) ==================== */

let boardCtrl = null;

async function switchView(nextView) {
  const target = nextView === 'map' ? 'map' : 'board';
  const changed = state.activeView !== target;
  state.activeView = target;

  const isBoard = target === 'board';
  dom.boardView?.classList.toggle('hidden', !isBoard);
  dom.mapView?.classList.toggle('hidden', isBoard);
  dom.boardRefreshBtn?.classList.toggle('hidden', !isBoard);
  dom.viewBoardBtn?.classList.toggle('is-active', isBoard);
  dom.viewMapBtn?.classList.toggle('is-active', !isBoard);
  dom.viewBoardBtn?.setAttribute('aria-selected', String(isBoard));
  dom.viewMapBtn?.setAttribute('aria-selected', String(!isBoard));

  if (isBoard) {
    clearInterval(livePollTimer);
    livePollTimer = null;
    clearInterval(arrivalRefreshTimer);
    arrivalRefreshTimer = null;
    boardCtrl?.start();
  } else {
    boardCtrl?.pause();
    if (!state.mapInitialized) {
      state.mapInitialized = true;
      await initMap();
      for (const rid of state.pinnedRouteIds) {
        const r = findRouteById(rid);
        if (r?.mode === 'bus') ensureBusRouteGeometry(r);
      }
    } else if (changed) {
      requestAnimationFrame(() => {
        state.mapEngine?.relayout?.();
        syncStaticMapLayers();
      });
    }
    if (hasAnyDataKey()) {
      scheduleLivePolling({ immediate: state.pinnedRouteIds.size > 0 || state.activeStopRouteIds.size > 0 });
    }
  }
  updateStatusPill();
}

async function jumpToMapFromBoard(target) {
  if (!target) return;
  await switchView('map');

  if (target.kind === 'subway') {
    const clean = String(target.stationName || target.name || '').replace(/역$/, '').trim();
    const st = state.subwayStations.find((x) => x.name === clean);
    if (st) {
      selectStopOrStation(st);
      if (target.vehicleId && state.transit.getVehicleById(target.vehicleId)) {
        state.activeStopVehicleIds.add(target.vehicleId);
      }
      return;
    }
  }

  if (target.kind === 'bus' && target.nodeId) {
    const stopObj = state.liveBusStops.get(target.nodeId) || {
      id: target.nodeId,
      name: target.name || '버스 정류장',
      nodeNo: target.nodeNo || '',
      cityCode: String(target.cityCode || '37100'),
      lat: target.lat,
      lng: target.lng,
      kind: 'bus',
      isRealTago: true,
    };
    state.liveBusStops.set(stopObj.id, stopObj);
    syncStaticMapLayers();
    selectStopOrStation(stopObj);
    return;
  }

  if (Number.isFinite(target.lat) && Number.isFinite(target.lng)) {
    state.mapEngine?.panTo(target.lat, target.lng, 15);
  }
}

function handleVisibilityChange() {
  boardCtrl?.onVisibilityChange(document.hidden);
  if (document.hidden) {
    clearInterval(livePollTimer);
    livePollTimer = null;
    clearInterval(arrivalRefreshTimer);
    arrivalRefreshTimer = null;
    return;
  }
  // 탭이 다시 활성화되면 지도 모드일 때만 지도 폴링 재개
  if (state.activeView === 'map' && hasAnyDataKey()) {
    const stalePoll = Date.now() - lastLivePollAt > 5000;
    scheduleLivePolling({ immediate: stalePoll });
    if (state.selectedStop?.kind === 'bus' && state.selectedStop.isRealTago) {
      scheduleArrivalRefresh(state.selectedStop, { immediate: true });
    }
  }
}

/* ==================== 60fps Loop ==================== */

function loop(now) {
  state.transit.tick(now);

  if (state.activeView === 'map' && state.mapEngine) {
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

  if (now - lastUiTs >= 950) {
    lastUiTs = now;
    if (state.activeView === 'board') {
      boardCtrl?.onTick();
    } else {
      if (state.selectedStop) {
        const isLoadingLive =
          state.selectedStop.isRealTago &&
          state.liveStopArrivals?.stopId === state.selectedStop.id &&
          state.liveStopArrivals.loading;
        if (!isLoadingLive) {
          renderStopSheet();
        }
      }
      if (state.selectedVehicleId) renderVehicleHud();
    }
  }

  requestAnimationFrame(loop);
}

async function boot() {
  wireEvents();
  document.addEventListener('visibilitychange', handleVisibilityChange);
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

  boardCtrl = createBoardController({
    getTransitEngine: () => state.transit,
    getSubwayStations: () => state.subwayStations,
    hasAnyDataKey,
    buildApiHeaders,
    showToast,
    onJumpToMap: (target) => jumpToMapFromBoard(target),
    onOpenSettings: () => dom.apiStatusBtn.click(),
    onQuotaDetected: () => {
      state.quotaExceeded = true;
      updateStatusPill();
    },
    onLiveSuccess: () => {
      state.liveApiActive = true;
      state.liveApiSource = 'TAGO 실시간';
      state.quotaExceeded = false;
      updateStatusPill();
    },
  });
  boardCtrl.init();
  updateStatusPill();

  // 기본 화면은 출발 보드 (지도는 탭 전환 시 지연 초기화해 API 트래픽·초기 로딩 최적화)
  boardCtrl.start();
  loadRealMetroGeometry();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  requestAnimationFrame(loop);
}

boot();
