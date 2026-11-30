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
 * 한국 WGS84 좌표 검증 및 X/Y(위·경도) 뒤바뀜 자동 보정
 * - 일부 지자체 BIS/TAGO 응답에서 gpslati/gpslong이 0, 빈 문자열, 또는 경·위도 반전으로 오는 문제 방지
 */
export function normalizeKoreaCoord(rawLat, rawLng) {
  const lat = parseOptionalNumber(rawLat);
  const lng = parseOptionalNumber(rawLng);
  if (lat === null || lng === null) return null;
  if (lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132) {
    return { lat, lng, swapped: false };
  }
  if (lat >= 124 && lat <= 132 && lng >= 33 && lng <= 39) {
    return { lat: lng, lng: lat, swapped: true };
  }
  return null;
}

export function normalizeRouteNo(val) {
  return String(val ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();
}

export function baseRouteNo(val) {
  return normalizeRouteNo(val).replace(/\([^)]*\)$/g, '');
}

function extractXmlErrorMessage(text) {
  if (!text || typeof text !== 'string') return '';
  const authMatch = text.match(/<returnAuthMsg>([^<]+)<\/returnAuthMsg>/i);
  const errMatch = text.match(/<errMsg>([^<]+)<\/errMsg>/i);
  const msgMatch = text.match(/<resultMsg>([^<]+)<\/resultMsg>/i);
  const parts = [authMatch?.[1], errMatch?.[1], msgMatch?.[1]].filter(Boolean);
  return parts.join(' / ').trim();
}

function extractTagoHeaderError(json) {
  const header = json?.response?.header || json?.header;
  if (!header) return null;
  const code = String(header.resultCode ?? header.resultCd ?? '').trim();
  if (!code || code === '00' || code === '0' || code === 'K0' || code === 'OK') return null;
  const msg = String(header.resultMsg ?? header.resultMessage ?? '').trim();
  return msg ? `${code}: ${msg}` : code;
}

function isAuthOrMissingServiceError(message) {
  const m = String(message || '').toUpperCase();
  return (
    m.includes('HTTP 401') ||
    m.includes('HTTP 403') ||
    m.includes('HTTP 404') ||
    m.includes('SERVICE_ACCESS_DENIED') ||
    m.includes('PERMISSION_DENIED') ||
    m.includes('SERVICE_KEY_IS_NOT_REGISTERED') ||
    m.includes('NO_OPENAPI_SERVICE') ||
    m.includes('UNREGISTERED')
  );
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
    const text = await res.text();
    if (!res.ok) {
      const xmlMsg = extractXmlErrorMessage(text);
      throw new Error(xmlMsg ? `HTTP ${res.status} (${xmlMsg})` : `HTTP ${res.status}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      const xmlMsg = extractXmlErrorMessage(text);
      throw new Error(xmlMsg ? `API XML 오류: ${xmlMsg}` : 'JSON 파싱 실패 (인증키 오류 또는 XML 응답)');
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 1. 국토교통부 TAGO 노선 번호 검색 (대구 22 / 경산 37100 병렬 조회)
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

  const errors = {};
  const settled = await Promise.all(
    targetCities.map(async (region) => {
      const params = new URLSearchParams({
        serviceKey: key,
        cityCode: region.tagoCityCode,
        numOfRows: '100',
        pageNo: '1',
        _type: 'json',
      });
      if (query) params.set('routeNo', query);

      try {
        const json = await fetchJsonWithTimeout(
          `${TAGO_BASE}/BusRouteInfoInqireService/getRouteNoList?${params.toString()}`
        );
        const hdrErr = extractTagoHeaderError(json);
        if (hdrErr) {
          errors[region.tagoCityCode] = hdrErr;
          return [];
        }
        const items = ensureArray(json?.response?.body?.items?.item);
        return items.map((item) => ({
          id: String(item.routeid || ''),
          routeNo: String(item.routeno ?? ''),
          routeType: item.routetp || '시내버스',
          city: region.tagoCityCode === '22' ? 'daegu' : 'gyeongsan',
          cityCode: region.tagoCityCode,
          startNode: item.startnodenm || '',
          endNode: item.endnodenm || '',
          firstTime: item.startvehicletime || '',
          lastTime: item.endvehicletime || '',
          source: 'TAGO',
        })).filter((r) => r.id);
      } catch (err) {
        errors[region.tagoCityCode] = err.message;
        console.warn(`[TAGO routes ${region.name}]`, err.message);
        return [];
      }
    })
  );

  const results = settled.flat();
  const payload = {
    live: results.length > 0 || Object.keys(errors).length < targetCities.length,
    routes: results,
    ...(Object.keys(errors).length ? { errors } : {}),
  };
  setCached(cacheKey, payload, results.length > 0 ? 180_000 : 30_000);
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
  const hdrErr = extractTagoHeaderError(json);
  if (hdrErr) {
    return { live: false, stops: [], error: hdrErr };
  }
  const items = ensureArray(json?.response?.body?.items?.item);
  const stops = items
    .map((s) => {
      const coord = normalizeKoreaCoord(s.gpslati, s.gpslong);
      if (!coord) return null;
      return {
        id: String(s.nodeid || ''),
        name: s.nodenm || '',
        nodeNo: s.nodeno ? String(s.nodeno) : '',
        order: Number(s.nodeord) || 0,
        lat: coord.lat,
        lng: coord.lng,
        updown: Number(s.updowncd ?? 0),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);

  const payload = { live: stops.length > 0, stops };
  setCached(cacheKey, payload, stops.length > 0 ? 5 * 60_000 : 30_000);
  return payload;
}

/**
 * 3. 국토교통부 TAGO 노선별 실시간 버스 위치 조회 + 속도/방향각 계산
 *    - gpslati/gpslong 누락·0·뒤바뀜 시 노선 경유 정류소 좌표(nodeid/nodeord)로 자동 복구
 */
export async function fetchTagoBusLocations({ serviceKey, cityCode, routeId }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !cityCode || !routeId) return { live: false, source: 'TAGO', buses: [] };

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
  const hdrErr = extractTagoHeaderError(json);
  if (hdrErr) {
    return { live: false, source: 'TAGO', buses: [], error: hdrErr };
  }

  const items = ensureArray(json?.response?.body?.items?.item);
  if (items.length === 0) {
    const emptyPayload = { live: true, source: 'TAGO', buses: [] };
    setCached(cacheKey, emptyPayload, 4000);
    return emptyPayload;
  }

  // 일부 지자체/차량에서 gpslati/gpslong이 누락되거나 0인 경우 정류소 좌표로 자동 보완
  const needsStopCoords = items.some((b) => !normalizeKoreaCoord(b.gpslati, b.gpslong));
  let stopById = null;
  let stopByOrd = null;
  if (needsStopCoords) {
    try {
      const stopRes = await fetchTagoRouteStops({ serviceKey: key, cityCode, routeId });
      stopById = new Map();
      stopByOrd = new Map();
      for (const s of stopRes.stops || []) {
        if (s.id) stopById.set(s.id, s);
        if (s.order) stopByOrd.set(s.order, s);
      }
    } catch {
      // ignore stop fallback error
    }
  }

  const stopOccupancy = new Map();
  const buses = [];

  for (let idx = 0; idx < items.length; idx++) {
    const b = items[idx];
    let coord = normalizeKoreaCoord(b.gpslati, b.gpslong);
    let usedStopFallback = false;

    if (!coord && (stopById || stopByOrd)) {
      const matchedStop =
        (b.nodeid && stopById?.get(String(b.nodeid))) ||
        (Number(b.nodeord) && stopByOrd?.get(Number(b.nodeord))) ||
        null;
      if (matchedStop) {
        const occKey = matchedStop.id || String(matchedStop.order);
        const slot = stopOccupancy.get(occKey) || 0;
        stopOccupancy.set(occKey, slot + 1);
        const jitterLat = slot === 0 ? 0 : ((slot % 2 === 0 ? 1 : -1) * Math.ceil(slot / 2) * 0.00005);
        const jitterLng = slot === 0 ? 0 : ((slot % 3 - 1) * 0.00005);
        coord = { lat: matchedStop.lat + jitterLat, lng: matchedStop.lng + jitterLng };
        usedStopFallback = true;
      }
    }

    if (!coord) continue;

    const plate = String(b.vehicleno || `BUS-${idx + 1}`).trim();
    const { speedKmh, hasNativeSpeed, heading } = enrichKinematics(
      `tago:${cityCode}:${routeId}:${plate}`,
      coord.lat,
      coord.lng,
      null,
      null
    );

    buses.push({
      id: `tago-${cityCode}-${routeId}-${plate}`,
      routeId: String(routeId),
      routeNo: String(b.routenm ?? ''),
      plateNo: plate,
      lat: coord.lat,
      lng: coord.lng,
      speedKmh,
      hasNativeSpeed,
      heading,
      stopOrder: Number(b.nodeord) || 0,
      currentStopName: b.nodenm || '',
      nodeId: String(b.nodeid || ''),
      lowFloor: String(b.routetp || '').includes('저상'),
      hasGps: !usedStopFallback,
      signalType: usedStopFallback ? 'TAGO 정류소위치' : 'TAGO GPS',
      city: String(cityCode) === '22' ? 'daegu' : 'gyeongsan',
      cityCode: String(cityCode),
      updatedAt: Date.now(),
    });
  }

  const payload = { live: true, source: 'TAGO', buses };
  setCached(cacheKey, payload, 4000);
  return payload;
}

/**
 * 4. 행정안전부 (전국 통합데이터) 초정밀버스 위치 실시간 정보 API (15157601)
 *    - 실제 Swagger 엔드포인트: GET /B551982/rte/rtm_loc_info
 *    - 미승인/404/미지원 지자체는 네거티브 캐싱하여 TAGO 폴링 지연을 0ms로 유지
 */
export async function fetchUltraPrecisionBuses({ serviceKey, city = 'daegu', routeNo = '' }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key) return { live: false, source: 'ULTRA_GNSS', buses: [] };

  const region = city === 'gyeongsan' ? REGION_CODES.gyeongsan : REGION_CODES.daegu;
  const negKey = `ultra:neg:${region.legalAreaCode}`;
  const negReason = getCached(negKey);
  if (negReason) {
    return { live: false, source: 'ULTRA_GNSS', buses: [], skipped: true, error: negReason };
  }

  const cacheKey = `ultra:loc:${city}:${routeNo}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    serviceKey: key,
    type: 'json',
    stdgCd: region.legalAreaCode,
    pageNo: '1',
    numOfRows: '100',
  });
  if (routeNo) params.set('routeNo', routeNo);

  try {
    const json = await fetchJsonWithTimeout(`${ULTRA_BUS_BASE}/rtm_loc_info?${params.toString()}`, 3200);
    const hdrErr = extractTagoHeaderError(json);
    if (hdrErr) {
      if (isAuthOrMissingServiceError(hdrErr)) {
        setCached(negKey, hdrErr, 10 * 60_000);
      }
      return { live: false, source: 'ULTRA_GNSS', buses: [], error: hdrErr };
    }

    const items = ensureArray(
      json?.body?.items?.item || json?.body?.items || json?.response?.body?.items?.item
    );
    const normTarget = normalizeRouteNo(routeNo);
    const baseTarget = baseRouteNo(routeNo);

    const buses = [];
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item || typeof item !== 'object') continue;
      const itemRouteNo = String(item.routeNo || item.rteNo || item.routenm || routeNo || '');
      if (normTarget && itemRouteNo) {
        const normItem = normalizeRouteNo(itemRouteNo);
        const baseItem = baseRouteNo(itemRouteNo);
        if (normItem !== normTarget && baseItem !== baseTarget) continue;
      }

      const coord = normalizeKoreaCoord(
        item.lat ?? item.gpsY ?? item.gpslati ?? item.y,
        item.lot ?? item.lon ?? item.gpsX ?? item.gpslong ?? item.x
      );
      if (!coord) continue;

      const plate = String(item.vhclNo || item.vehicleno || item.carNo || `GNSS-${idx + 1}`).trim();
      const nativeSpeed = item.busSpd ?? item.spd ?? item.speed;
      const nativeHeading = item.drctnAngl ?? item.heading ?? item.angle;
      const { speedKmh, hasNativeSpeed, heading } = enrichKinematics(
        `ultra:${city}:${plate}`,
        coord.lat,
        coord.lng,
        nativeSpeed,
        nativeHeading
      );
      buses.push({
        id: `ultra-${plate}`,
        routeId: String(item.routeId || item.rteId || itemRouteNo || ''),
        routeNo: itemRouteNo,
        plateNo: plate,
        lat: coord.lat,
        lng: coord.lng,
        speedKmh,
        hasNativeSpeed,
        heading,
        hasGps: true,
        signalType: item.rcptnType || 'GNSS 초정밀',
        eventInfo: item.busOprtnEvntInfo || '',
        collectedAt: item.clctDt || '',
        city,
        cityCode: region.tagoCityCode,
        updatedAt: Date.now(),
      });
    }

    if (buses.length === 0 && items.length === 0) {
      // 해당 지자체가 아직 초정밀 API 데이터를 미송출 중인 경우 2분간 재호출 생략
      setCached(negKey, 'EMPTY_ULTRA_FEED', 2 * 60_000);
    }

    const payload = { live: buses.length > 0, source: 'ULTRA_GNSS', buses };
    setCached(cacheKey, payload, 2500);
    return payload;
  } catch (err) {
    const ttl = isAuthOrMissingServiceError(err.message) ? 10 * 60_000 : 90_000;
    setCached(negKey, err.message, ttl);
    return { live: false, source: 'ULTRA_GNSS', buses: [], error: err.message };
  }
}

/**
 * 5. 대구광역시 대구버스정보시스템 (DBMS, 15139134) 노선별 실시간 버스 위치 보조 조회
 *    - Base URL: https://apis.data.go.kr/6270000/dbmsapi02/getPos02
 *    - TAGO 대구(cityCode=22) 위치 응답이 비어 있을 때 자동 폴백 (미승인 시 10분 네거티브 캐시)
 */
export async function fetchDaeguBisBusLocations({ serviceKey, routeId, routeNo = '' }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !routeId) return { live: false, source: 'DAEGU_BIS', buses: [] };

  const negKey = 'daegubis:neg';
  const negReason = getCached(negKey);
  if (negReason) {
    return { live: false, source: 'DAEGU_BIS', buses: [], skipped: true, error: negReason };
  }

  // TAGO 대구 routeId (예: DGB3000509000)에서 접두사 DGB 제거해 대구 BIS 숫자 ID 추출
  const numericRouteId = String(routeId).replace(/^DGB/i, '').trim();
  if (!numericRouteId) return { live: false, source: 'DAEGU_BIS', buses: [] };

  const cacheKey = `daegubis:pos:${numericRouteId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const params = new URLSearchParams({
    serviceKey: key,
    routeId: numericRouteId,
  });

  try {
    const json = await fetchJsonWithTimeout(`${DAEGU_BIS_BASE}/getPos02?${params.toString()}`, 3500);
    const hdrErr = extractTagoHeaderError(json);
    if (hdrErr) {
      if (isAuthOrMissingServiceError(hdrErr)) {
        setCached(negKey, hdrErr, 10 * 60_000);
      }
      return { live: false, source: 'DAEGU_BIS', buses: [], error: hdrErr };
    }

    const rawItems = ensureArray(
      json?.body?.items?.item || json?.body?.items || json?.response?.body?.items?.item
    );

    if (rawItems.length === 0) {
      const emptyPayload = { live: true, source: 'DAEGU_BIS', buses: [] };
      setCached(cacheKey, emptyPayload, 4000);
      return emptyPayload;
    }

    // 대구 BIS 응답에 좌표가 없는 경우 TAGO 대구 정류소 좌표로 매핑
    const tagoRouteId = String(routeId).startsWith('DGB') ? String(routeId) : `DGB${numericRouteId}`;
    const needsStopCoords = rawItems.some(
      (b) => !normalizeKoreaCoord(b.yPos ?? b.gpsY ?? b.lat, b.xPos ?? b.gpsX ?? b.lng)
    );
    let stopById = null;
    if (needsStopCoords) {
      try {
        const stopRes = await fetchTagoRouteStops({ serviceKey: key, cityCode: '22', routeId: tagoRouteId });
        stopById = new Map();
        for (const s of stopRes.stops || []) {
          if (s.id) {
            stopById.set(s.id, s);
            stopById.set(s.id.replace(/^DGB/i, ''), s);
          }
        }
      } catch {
        // ignore
      }
    }

    const buses = [];
    for (let idx = 0; idx < rawItems.length; idx++) {
      const b = rawItems[idx];
      if (!b || typeof b !== 'object') continue;
      let coord = normalizeKoreaCoord(b.yPos ?? b.gpsY ?? b.lat, b.xPos ?? b.gpsX ?? b.lng);
      let usedStopFallback = false;
      if (!coord && stopById && b.bsId) {
        const st = stopById.get(String(b.bsId)) || stopById.get(`DGB${b.bsId}`);
        if (st) {
          coord = { lat: st.lat, lng: st.lng };
          usedStopFallback = true;
        }
      }
      if (!coord) continue;

      const plate = String(b.vhcNo2 || b.vhcNo || b.busNo || `DGBUS-${idx + 1}`).trim();
      const { speedKmh, hasNativeSpeed, heading } = enrichKinematics(
        `dgbis:${numericRouteId}:${plate}`,
        coord.lat,
        coord.lng,
        null,
        null
      );
      buses.push({
        id: `dgbis-${numericRouteId}-${plate}`,
        routeId: tagoRouteId,
        routeNo: String(b.routeNo || routeNo || ''),
        plateNo: plate,
        lat: coord.lat,
        lng: coord.lng,
        speedKmh,
        hasNativeSpeed,
        heading,
        stopOrder: Number(b.seq ?? b.bsSeq ?? 0) || 0,
        currentStopName: b.bsNm || '',
        nodeId: b.bsId ? `DGB${String(b.bsId).replace(/^DGB/i, '')}` : '',
        lowFloor: String(b.busTCd2 || b.busType || '').includes('1') || String(b.busType || '').includes('저상'),
        hasGps: !usedStopFallback,
        signalType: usedStopFallback ? '대구 BIS 정류소' : '대구 BIS GPS',
        city: 'daegu',
        cityCode: '22',
        updatedAt: Date.now(),
      });
    }

    const payload = { live: buses.length > 0, source: 'DAEGU_BIS', buses };
    setCached(cacheKey, payload, 4000);
    return payload;
  } catch (err) {
    const ttl = isAuthOrMissingServiceError(err.message) ? 10 * 60_000 : 90_000;
    setCached(negKey, err.message, ttl);
    return { live: false, source: 'DAEGU_BIS', buses: [], error: err.message };
  }
}

/**
 * 6. 스마트 실시간 버스 위치 통합 조회 (대구 22 + 경산 37100 + 복수 routeId 분기 + 초정밀/대구BIS 폴백)
 *    - 대구 노선이 복수의 routeId(지선/분기/평일·주말)로 나뉘어 있거나,
 *      대구·경산 공동배차(509, 814, 894 등)가 타 지자체 코드로 운행 중인 경우까지 한 번에 병합
 */
export async function fetchLiveBusesSmart({
  serviceKey,
  city = 'gyeongsan',
  cityCode = '',
  routeId = '',
  routeNo = '',
  preferUltra = true,
}) {
  const key = normalizeServiceKey(serviceKey);
  if (!key) {
    return { live: false, source: 'SIMULATION', buses: [], diag: { reason: 'NO_API_KEY' } };
  }

  const reqCityCode =
    String(cityCode || '') ||
    (city === 'daegu' ? REGION_CODES.daegu.tagoCityCode : REGION_CODES.gyeongsan.tagoCityCode);
  const diag = {
    requested: { city, cityCode: reqCityCode, routeId, routeNo },
    tried: [],
    errors: [],
  };

  // 1) 행안부 초정밀버스(15157601) 우선 시도 (미승인 시 네거티브 캐시로 0ms 스킵)
  if (preferUltra && routeNo) {
    const ultra = await fetchUltraPrecisionBuses({ serviceKey: key, city, routeNo });
    if (ultra.live && ultra.buses.length > 0) {
      return {
        ...ultra,
        activeRouteId: routeId,
        activeCityCode: reqCityCode,
        diag,
      };
    }
    if (ultra.error && !ultra.skipped) {
      diag.errors.push(`ULTRA:${ultra.error}`);
    }
  }

  // 2) TAGO 조회 후보 (명시된 routeId + 동일 노선번호의 대구 22 / 경산 37100 복수 routeId 자동 탐색)
  const candidates = [];
  const seenKeys = new Set();
  const pushCandidate = (cc, rid, priority = 10) => {
    const cStr = String(cc || '').trim();
    const rStr = String(rid || '').trim();
    if (!cStr || !rStr) return;
    const k = `${cStr}:${rStr}`;
    if (seenKeys.has(k)) return;
    seenKeys.add(k);
    candidates.push({ cityCode: cStr, routeId: rStr, priority });
  };

  if (routeId) {
    pushCandidate(reqCityCode, routeId, 0);
  }

  if (routeNo) {
    try {
      const searchRes = await searchTagoRoutes({ serviceKey: key, query: routeNo, city: 'all' });
      const normTarget = normalizeRouteNo(routeNo);
      const baseTarget = baseRouteNo(routeNo);
      const matched = [];
      for (const item of searchRes.routes || []) {
        const normItem = normalizeRouteNo(item.routeNo);
        const baseItem = baseRouteNo(item.routeNo);
        const isExact = normItem === normTarget;
        const isBase = !isExact && baseItem === baseTarget;
        if (!isExact && !isBase) continue;
        const sameCityBonus = item.cityCode === reqCityCode ? 0 : 2;
        const exactBonus = isExact ? 0 : 1;
        matched.push({
          cityCode: item.cityCode,
          routeId: item.id,
          priority: 1 + sameCityBonus + exactBonus,
        });
      }
      matched.sort((a, b) => a.priority - b.priority);
      for (const m of matched.slice(0, 5)) {
        pushCandidate(m.cityCode, m.routeId, m.priority);
      }
      if (searchRes.errors) {
        for (const [cc, msg] of Object.entries(searchRes.errors)) {
          diag.errors.push(`ROUTES(${cc}):${msg}`);
        }
      }
    } catch (err) {
      diag.errors.push(`ROUTES:${err.message}`);
    }
  }

  const finalCandidates = candidates.slice(0, 5);
  const byPlate = new Map();
  let activeRouteId = routeId;
  let activeCityCode = reqCityCode;
  let anyTagoOk = false;

  if (finalCandidates.length > 0) {
    const settled = await Promise.all(
      finalCandidates.map(async (cand) => {
        try {
          const res = await fetchTagoBusLocations({
            serviceKey: key,
            cityCode: cand.cityCode,
            routeId: cand.routeId,
          });
          return { cand, res };
        } catch (err) {
          return { cand, res: { live: false, buses: [], error: err.message } };
        }
      })
    );

    for (const { cand, res } of settled) {
      diag.tried.push({
        cityCode: cand.cityCode,
        routeId: cand.routeId,
        count: res.buses?.length || 0,
        ...(res.error ? { error: res.error } : {}),
      });
      if (res.error) diag.errors.push(`TAGO(${cand.cityCode}:${cand.routeId}):${res.error}`);
      if (res.live) anyTagoOk = true;
      if (Array.isArray(res.buses) && res.buses.length > 0) {
        if (!activeRouteId || byPlate.size === 0) {
          activeRouteId = cand.routeId;
          activeCityCode = cand.cityCode;
        }
        for (const bus of res.buses) {
          const plateKey = normalizeRouteNo(bus.plateNo) || bus.id;
          const prev = byPlate.get(plateKey);
          // GPS 좌표가 있는 데이터를 정류소 폴백보다 우선 유지
          if (!prev || (!prev.hasGps && bus.hasGps)) {
            byPlate.set(plateKey, bus);
          }
        }
      }
    }
  }

  const mergedBuses = Array.from(byPlate.values());
  if (mergedBuses.length > 0) {
    return {
      live: true,
      source: 'TAGO',
      buses: mergedBuses,
      activeRouteId,
      activeCityCode,
      diag,
    };
  }

  // 3) 대구 노선(cityCode=22)에서 TAGO 결과가 0건인 경우 대구 BIS (15139134 dbmsapi02/getPos02) 보조 시도
  const daeguCandidates = finalCandidates.filter((c) => c.cityCode === '22');
  for (const dc of daeguCandidates.slice(0, 2)) {
    const bis = await fetchDaeguBisBusLocations({
      serviceKey: key,
      routeId: dc.routeId,
      routeNo,
    });
    if (bis.buses?.length > 0) {
      return {
        live: true,
        source: 'DAEGU_BIS',
        buses: bis.buses,
        activeRouteId: dc.routeId,
        activeCityCode: '22',
        diag,
      };
    }
    if (bis.error && !bis.skipped) {
      diag.errors.push(`DAEGU_BIS:${bis.error}`);
    }
    if (bis.skipped) break;
  }

  return {
    live: anyTagoOk,
    source: anyTagoOk ? 'TAGO' : 'NONE',
    buses: [],
    activeRouteId,
    activeCityCode,
    diag,
  };
}

/**
 * 7. 국토교통부 TAGO 정류소 도착예정정보 조회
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
  const hdrErr = extractTagoHeaderError(json);
  if (hdrErr) {
    return { live: false, source: 'TAGO', arrivals: [], error: hdrErr };
  }
  const items = ensureArray(json?.response?.body?.items?.item);
  const arrivals = items
    .map((a) => ({
      routeId: String(a.routeid || ''),
      routeNo: String(a.routeno ?? ''),
      routeType: a.routetp || '시내',
      cityCode: String(cityCode),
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
 * 8. 국토교통부 TAGO 좌표 기반 근접 정류소 목록 조회 (경산~신매 실정류소 nodeId 자동 매칭)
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
  const hdrErr = extractTagoHeaderError(json);
  if (hdrErr) {
    return { live: false, source: 'TAGO', stops: [], error: hdrErr };
  }
  const items = ensureArray(json?.response?.body?.items?.item);
  const stops = items
    .map((s) => {
      const coord = normalizeKoreaCoord(s.gpslati, s.gpslong);
      if (!coord) return null;
      return {
        id: String(s.nodeid || ''),
        name: s.nodenm || '',
        nodeNo: s.nodeno ? String(s.nodeno) : '',
        cityCode: String(s.citycode || ''),
        lat: coord.lat,
        lng: coord.lng,
      };
    })
    .filter((s) => s && s.id && (s.cityCode === '22' || s.cityCode === '37100'));

  const payload = { live: true, source: 'TAGO', stops };
  setCached(cacheKey, payload, 5 * 60_000);
  return payload;
}

/**
 * 9. 국토교통부 TAGO 정류소명/번호 검색 (경산 37100 + 대구 신매·사월·고산 동부 구역, 병렬 조회)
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
  const settled = await Promise.all(
    targetCities.map(async (region) => {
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
        const out = [];
        for (const s of items) {
          const coord = normalizeKoreaCoord(s.gpslati, s.gpslong);
          if (!coord || !s.nodeid) continue;
          // 대구 시내 정류소는 핵심 버스 구역(신매·사월·고산 동쪽)만 유지
          if (region.tagoCityCode === '22' && coord.lng < 128.685) continue;
          out.push({
            id: String(s.nodeid),
            name: s.nodenm || '',
            nodeNo: s.nodeno ? String(s.nodeno) : '',
            cityCode: region.tagoCityCode,
            lat: coord.lat,
            lng: coord.lng,
            isRealTago: true,
          });
        }
        return out;
      } catch (err) {
        console.warn(`[TAGO stop-search ${region.name}]`, err.message);
        return [];
      }
    })
  );

  const stops = [];
  const seen = new Set();
  for (const s of settled.flat()) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    stops.push(s);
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
