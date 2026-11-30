import fs from 'node:fs';
import path from 'node:path';

/**
 * 대구·경산 공공데이터포털 Open API 클라이언트
 * - 국토교통부 TAGO (대구 cityCode=22, 경산 cityCode=37100)
 * - 행정안전부 한국지역정보개발원 전국 통합 초정밀버스 API (대구 2700000000, 경산 4729000000)
 * - 대구광역시 대구버스정보시스템 (DBMS)
 */

export const REGION_CODES = {
  daegu: {
    name: '대구광역시',
    tagoCityCode: '22',
    legalAreaCode: '2700000000',
  },
  gyeongsan: {
    name: '경산시',
    tagoCityCode: '37100',
    legalAreaCode: '4729000000',
  },
};

const TAGO_BASE = 'https://apis.data.go.kr/1613000';
const ULTRA_BUS_BASE = 'https://apis.data.go.kr/B551982/rte';
const DAEGU_BIS_BASE = 'https://apis.data.go.kr/6270000/dbmsapi02';

// 인메모리 캐시 (API 일일 트래픽 절약)
const cache = new Map();
// 이전 차량 위치 기록 (TAGO 위치 API에서 속도/방향각 추정용)
const prevVehiclePositions = new Map();

export function loadEnvFile(rootDir) {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data, ttlMs) {
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

function normalizeServiceKey(rawKey) {
  if (!rawKey) return '';
  const trimmed = rawKey.trim();
  // 공공데이터포털 Encoding 키가 들어온 경우 이중 인코딩 방지
  if (/%[0-9A-Fa-f]{2}/.test(trimmed)) {
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function ensureArray(items) {
  if (!items) return [];
  if (Array.isArray(items)) return items;
  return [items];
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function computeBearing(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function parseOptionalNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * 이전 샘플과 비교해 실시간 속도(km/h)와 방향각(0~360)을 추정
 */
function enrichKinematics(vehicleId, lat, lng, providedSpeed, providedHeading) {
  const now = Date.now();
  const prev = prevVehiclePositions.get(vehicleId);
  const nativeSpeed = parseOptionalNumber(providedSpeed);
  const nativeHeading = parseOptionalNumber(providedHeading);
  let speedKmh = nativeSpeed;
  let heading = nativeHeading;
  let movedAt = prev?.movedAt ?? now;
  let lastLat = prev?.lat ?? lat;
  let lastLng = prev?.lng ?? lng;

  if (prev && now - prev.movedAt >= 1500 && now - prev.movedAt <= 120000) {
    const dist = haversineMeters(prev.lat, prev.lng, lat, lng);
    const dtSec = (now - prev.movedAt) / 1000;
    if (dist >= 6) {
      if (speedKmh === null) {
        speedKmh = Math.min(90, Math.max(5, Math.round((dist / dtSec) * 3.6)));
      }
      if (heading === null) {
        heading = Math.round(computeBearing(prev.lat, prev.lng, lat, lng));
      }
      movedAt = now;
      lastLat = lat;
      lastLng = lng;
    } else {
      // TAGO GPS는 15~30초마다 갱신되므로 미갱신 구간에서 즉시 0km/h(정차)로 떨어뜨리지 않음
      if (speedKmh === null) {
        speedKmh = dtSec >= 45 ? 0 : (prev.speedKmh ?? null);
      }
      if (heading === null) {
        heading = prev.heading ?? null;
      }
    }
  }

  prevVehiclePositions.set(vehicleId, {
    lat: lastLat,
    lng: lastLng,
    speedKmh,
    heading,
    movedAt,
    ts: now,
  });

  return {
    speedKmh,
    hasNativeSpeed: nativeSpeed !== null,
    heading: heading ?? 0,
  };
}

async function fetchJsonWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('JSON 파싱 실패 (인증키 오류 또는 XML 응답)');
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 1. 국토교통부 TAGO 노선 번호 검색 (대구 22 / 경산 37100)
 */
export async function searchTagoRoutes({ serviceKey, query = '', city = 'all' }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key) return { live: false, routes: [], reason: 'NO_API_KEY' };

  const targetCities =
    city === 'daegu'
      ? [REGION_CODES.daegu]
      : city === 'gyeongsan'
        ? [REGION_CODES.gyeongsan]
        : [REGION_CODES.daegu, REGION_CODES.gyeongsan];

  const cacheKey = `tago:routes:${city}:${query}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const results = [];
  for (const region of targetCities) {
    const params = new URLSearchParams({
      serviceKey: key,
      cityCode: region.tagoCityCode,
      numOfRows: '60',
      pageNo: '1',
      _type: 'json',
    });
    if (query) params.set('routeNo', query);

    try {
      const json = await fetchJsonWithTimeout(
        `${TAGO_BASE}/BusRouteInfoInqireService/getRouteNoList?${params.toString()}`
      );
      const items = ensureArray(json?.response?.body?.items?.item);
      for (const item of items) {
        results.push({
          id: item.routeid,
          routeNo: String(item.routeno ?? ''),
          routeType: item.routetp || '시내버스',
          city: region.tagoCityCode === '22' ? 'daegu' : 'gyeongsan',
          cityCode: region.tagoCityCode,
          startNode: item.startnodenm || '',
          endNode: item.endnodenm || '',
          firstTime: item.startvehicletime || '',
          lastTime: item.endvehicletime || '',
          source: 'TAGO',
        });
      }
    } catch (err) {
      // 한 지자체 오류가 전체 조회를 막지 않도록 처리
      console.warn(`[TAGO routes ${region.name}]`, err.message);
    }
  }

  const payload = { live: true, routes: results };
  setCached(cacheKey, payload, 60_000);
  return payload;
}

/**
 * 2. 국토교통부 TAGO 노선 경유 정류소 조회
 */
export async function fetchTagoRouteStops({ serviceKey, cityCode, routeId }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !cityCode || !routeId) return { live: false, stops: [] };

  const cacheKey = `tago:stops:${cityCode}:${routeId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    serviceKey: key,
    cityCode: String(cityCode),
    routeId: String(routeId),
    numOfRows: '250',
    pageNo: '1',
    _type: 'json',
  });

  const json = await fetchJsonWithTimeout(
    `${TAGO_BASE}/BusRouteInfoInqireService/getRouteAcctoThrghSttnList?${params.toString()}`
  );
  const items = ensureArray(json?.response?.body?.items?.item);
  const stops = items
    .map((s) => ({
      id: s.nodeid,
      name: s.nodenm,
      nodeNo: s.nodeno ? String(s.nodeno) : '',
      order: Number(s.nodeord) || 0,
      lat: Number(s.gpslati),
      lng: Number(s.gpslong),
      updown: Number(s.updowncd ?? 0),
    }))
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng))
    .sort((a, b) => a.order - b.order);

  const payload = { live: true, stops };
  setCached(cacheKey, payload, 5 * 60_000);
  return payload;
}

/**
 * 3. 국토교통부 TAGO 노선별 실시간 버스 위치 조회 + 속도/방향각 계산
 */
export async function fetchTagoBusLocations({ serviceKey, cityCode, routeId }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !cityCode || !routeId) return { live: false, buses: [] };

  const cacheKey = `tago:loc:${cityCode}:${routeId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    serviceKey: key,
    cityCode: String(cityCode),
    routeId: String(routeId),
    numOfRows: '100',
    pageNo: '1',
    _type: 'json',
  });

  const json = await fetchJsonWithTimeout(
    `${TAGO_BASE}/BusLcInfoInqireService/getRouteAcctoBusLcList?${params.toString()}`
  );
  const items = ensureArray(json?.response?.body?.items?.item);
  const buses = items
    .map((b, idx) => {
      const lat = Number(b.gpslati);
      const lng = Number(b.gpslong);
      const plate = b.vehicleno || `BUS-${idx + 1}`;
      const { speedKmh, hasNativeSpeed, heading } = enrichKinematics(`tago:${routeId}:${plate}`, lat, lng, null, null);
      return {
        id: `tago-${routeId}-${plate}`,
        routeId,
        routeNo: String(b.routenm ?? ''),
        plateNo: plate,
        lat,
        lng,
        speedKmh,
        hasNativeSpeed,
        heading,
        stopOrder: Number(b.nodeord) || 0,
        currentStopName: b.nodenm || '',
        nodeId: b.nodeid || '',
        lowFloor: String(b.routetp || '').includes('저상'),
        signalType: 'TAGO GPS',
        city: String(cityCode) === '22' ? 'daegu' : 'gyeongsan',
        updatedAt: Date.now(),
      };
    })
    .filter((b) => Number.isFinite(b.lat) && Number.isFinite(b.lng));

  const payload = { live: true, source: 'TAGO', buses };
  setCached(cacheKey, payload, 4000);
  return payload;
}

/**
 * 4. 행정안전부 (전국 통합데이터) 초정밀버스 위치 실시간 정보 API (15157601)
 *    - GNSS/GPS 수신 좌표, 실제 버스속도, 방향각 포함
 */
export async function fetchUltraPrecisionBuses({ serviceKey, city = 'daegu', routeNo = '' }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key) return { live: false, buses: [] };

  const region = city === 'gyeongsan' ? REGION_CODES.gyeongsan : REGION_CODES.daegu;
  const cacheKey = `ultra:loc:${city}:${routeNo}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // 행정안전부 한국지역정보개발원 초정밀버스 실시간 위치 엔드포인트
  const params = new URLSearchParams({
    serviceKey: key,
    type: 'json',
    stdgCd: region.legalAreaCode,
    pageNo: '1',
    numOfRows: '100',
  });
  if (routeNo) params.set('routeNo', routeNo);

  try {
    const json = await fetchJsonWithTimeout(`${ULTRA_BUS_BASE}/getBusRealTimeInfo?${params.toString()}`, 5000);
    const items = ensureArray(json?.body?.items?.item || json?.response?.body?.items?.item);
    const buses = items
      .map((item, idx) => {
        const lat = Number(item.lat ?? item.gpsY ?? item.y);
        const lng = Number(item.lot ?? item.lon ?? item.gpsX ?? item.x);
        const plate = item.vhclNo || item.vehicleno || `GNSS-${idx + 1}`;
        const nativeSpeed = item.busSpd ?? item.spd ?? item.speed;
        const nativeHeading = item.drctnAngl ?? item.heading ?? item.angle;
        const { speedKmh, hasNativeSpeed, heading } = enrichKinematics(
          `ultra:${plate}`,
          lat,
          lng,
          nativeSpeed,
          nativeHeading
        );
        return {
          id: `ultra-${plate}`,
          routeId: String(item.routeId || item.routeNo || ''),
          routeNo: String(item.routeNo || routeNo || ''),
          plateNo: plate,
          lat,
          lng,
          speedKmh,
          hasNativeSpeed,
          heading,
          signalType: item.rcptnType || 'GNSS 초정밀',
          eventInfo: item.busOprtnEvntInfo || '',
          collectedAt: item.clctDt || '',
          city,
          updatedAt: Date.now(),
        };
      })
      .filter((b) => Number.isFinite(b.lat) && Number.isFinite(b.lng));

    const payload = { live: buses.length > 0, source: 'ULTRA_GNSS', buses };
    setCached(cacheKey, payload, 2500);
    return payload;
  } catch (err) {
    return { live: false, source: 'ULTRA_GNSS', buses: [], error: err.message };
  }
}

/**
 * 5. 국토교통부 TAGO 정류소 도착예정정보 조회
 */
export async function fetchTagoStopArrivals({ serviceKey, cityCode, nodeId }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !cityCode || !nodeId) return { live: false, arrivals: [] };

  const cacheKey = `tago:arr:${cityCode}:${nodeId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    serviceKey: key,
    cityCode: String(cityCode),
    nodeId: String(nodeId),
    numOfRows: '40',
    pageNo: '1',
    _type: 'json',
  });

  const json = await fetchJsonWithTimeout(
    `${TAGO_BASE}/ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList?${params.toString()}`
  );
  const items = ensureArray(json?.response?.body?.items?.item);
  const arrivals = items
    .map((a) => ({
      routeId: a.routeid,
      routeNo: String(a.routeno ?? ''),
      routeType: a.routetp || '시내',
      arrTimeSec: Number(a.arrtime) || 0,
      arrPrevStops: Number(a.arrprevstationcnt) || 0,
      vehicleType: a.vehicletp || '일반',
      lowFloor: String(a.vehicletp || '').includes('저상'),
      nodeName: a.nodenm || '',
    }))
    .sort((a, b) => a.arrTimeSec - b.arrTimeSec);

  const payload = { live: true, source: 'TAGO', arrivals };
  setCached(cacheKey, payload, 8000);
  return payload;
}

/**
 * 6. 국토교통부 TAGO 좌표 기반 근접 정류소 목록 조회 (경산~신매 실정류소 nodeId 자동 매칭)
 */
export async function fetchTagoNearbyStops({ serviceKey, lat, lng }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
    return { live: false, stops: [] };
  }

  const rLat = Number(lat).toFixed(3);
  const rLng = Number(lng).toFixed(3);
  const cacheKey = `tago:nearby:${rLat}:${rLng}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    serviceKey: key,
    gpsLati: String(lat),
    gpsLong: String(lng),
    numOfRows: '60',
    pageNo: '1',
    _type: 'json',
  });

  const json = await fetchJsonWithTimeout(
    `${TAGO_BASE}/BusSttnInfoInqireService/getCrdntPrxmtSttnList?${params.toString()}`
  );
  const items = ensureArray(json?.response?.body?.items?.item);
  const stops = items
    .map((s) => ({
      id: s.nodeid,
      name: s.nodenm,
      nodeNo: s.nodeno ? String(s.nodeno) : '',
      cityCode: String(s.citycode || ''),
      lat: Number(s.gpslati),
      lng: Number(s.gpslong),
    }))
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng) && (s.cityCode === '22' || s.cityCode === '37100'));

  const payload = { live: true, source: 'TAGO', stops };
  setCached(cacheKey, payload, 5 * 60_000);
  return payload;
}

/**
 * 7. 국토교통부 TAGO 정류소명/번호 검색 (경산 37100 + 대구 신매·사월 동부 구역)
 */
export async function searchTagoStopsByName({ serviceKey, query = '', city = 'all' }) {
  const key = normalizeServiceKey(serviceKey);
  const q = String(query || '').trim();
  if (!key || !q) return { live: false, stops: [] };

  const cacheKey = `tago:stop-search:${city}:${q}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const targetCities =
    city === 'daegu'
      ? [REGION_CODES.daegu]
      : city === 'gyeongsan'
        ? [REGION_CODES.gyeongsan]
        : [REGION_CODES.gyeongsan, REGION_CODES.daegu];

  const isDigits = /^\d+$/.test(q);
  const stops = [];
  const seen = new Set();

  for (const region of targetCities) {
    const params = new URLSearchParams({
      serviceKey: key,
      cityCode: region.tagoCityCode,
      numOfRows: '30',
      pageNo: '1',
      _type: 'json',
    });
    if (isDigits) params.set('nodeNo', q);
    else params.set('nodeNm', q);

    try {
      const json = await fetchJsonWithTimeout(
        `${TAGO_BASE}/BusSttnInfoInqireService/getSttnNoList?${params.toString()}`
      );
      const items = ensureArray(json?.response?.body?.items?.item);
      for (const s of items) {
        const lat = Number(s.gpslati);
        const lng = Number(s.gpslong);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        // 대구 시내 정류소는 핵심 버스 구역(신매·사월 동쪽)만 유지
        if (region.tagoCityCode === '22' && lng < 128.694) continue;
        if (!s.nodeid || seen.has(s.nodeid)) continue;
        seen.add(s.nodeid);
        stops.push({
          id: s.nodeid,
          name: s.nodenm || '',
          nodeNo: s.nodeno ? String(s.nodeno) : '',
          cityCode: region.tagoCityCode,
          lat,
          lng,
          isRealTago: true,
        });
      }
    } catch (err) {
      console.warn(`[TAGO stop-search ${region.name}]`, err.message);
    }
  }

  const payload = { live: true, source: 'TAGO', stops };
  setCached(cacheKey, payload, 2 * 60_000);
  return payload;
}

export function getApiCatalog() {
  return {
    kakaoMap: {
      name: '카카오맵 JavaScript SDK',
      url: 'https://developers.kakao.com',
      purpose: '실시간 지도 타일, 노선 경로(Polyline), 차량 커스텀 오버레이 표시',
    },
    ultraBus: {
      name: '행안부 (전국 통합) 초정밀버스 위치 실시간 정보',
      id: '15157601',
      baseUrl: ULTRA_BUS_BASE,
      url: 'https://www.data.go.kr/data/15157601/openapi.do',
      purpose: 'GNSS/GPS 기반 초단위 위·경도, 실제 주행속도(km/h), 방향각',
    },
    tagoBus: {
      name: '국토교통부 TAGO 버스위치/도착/노선/정류소',
      ids: ['15098533', '15098530', '15098529', '15098534'],
      baseUrl: TAGO_BASE,
      url: 'https://www.data.go.kr/data/15098533/openapi.do',
      purpose: '대구(cityCode=22)·경산(cityCode=37100) 통합 버스 위치 및 정류소 도착예정정보',
    },
    daeguBis: {
      name: '대구광역시 대구버스정보시스템 (DBMS)',
      id: '15139134',
      baseUrl: DAEGU_BIS_BASE,
      url: 'https://www.data.go.kr/data/15139134/openapi.do',
      purpose: '대구 시내버스 노선·정류장 상세 및 GPS 보조 조회',
    },
    daeguMetro: {
      name: '대구교통공사 열차시각표 (1·2·3호선)',
      id: '15133855',
      url: 'https://www.data.go.kr/data/15133855/openapi.do',
      purpose: '역별 시각표 기반 실시간 열차 위치 보간 및 도착 카운트다운',
    },
  };
}
