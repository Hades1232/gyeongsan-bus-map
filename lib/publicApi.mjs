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
  if (header.success === false) {
    return String(header.resultMsg ?? header.resultMessage ?? header.message ?? 'API_FAILURE').trim();
  }
  const code = String(header.resultCode ?? header.resultCd ?? '').trim();
  if (!code || code === '00' || code === '0' || code === 'K0' || code === 'OK') return null;
  const msg = String(header.resultMsg ?? header.resultMessage ?? '').trim();
  return msg ? `${code}: ${msg}` : code;
}

export function isQuotaExceededError(message) {
  const m = String(message || '').toUpperCase();
  return (
    m.includes('LIMITED_NUMBER_OF_SERVICE_REQUESTS') ||
    m.includes('LIMITED_NUMBER') ||
    m.includes('HTTP 429') ||
    /\b22\s*:/.test(m) ||
    m.includes('QUOTA')
  );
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
  setCached(cacheKey, payload, results.length > 0 ? 10 * 60_000 : 30_000);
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
  setCached(cacheKey, payload, stops.length > 0 ? 30 * 60_000 : 30_000);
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
    setCached(cacheKey, emptyPayload, 10_000);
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
  setCached(cacheKey, payload, 10_000);
  return payload;
}

/**
 * 4. 행정안전부 (전국 통합데이터) 초정밀버스 위치 실시간 정보 API (15157601)
 *    - 공식 Swagger 엔드포인트: GET /B551982/rte/rtm_loc_info
 *    - 공식 요청 파라미터 5종만 전송: serviceKey, type=JSON, stdgCd, pageNo, numOfRows
 *      (명세에 없는 routeNo 전송 제거 → 지자체 단위 1회 조회 후 6초간 전체 노선이 공유 필터링)
 */
async function fetchUltraRegionFeed({ serviceKey, region }) {
  const stdgCd = region.legalAreaCode;
  const negKey = `ultra:neg:${stdgCd}`;
  const neg = getCached(negKey);
  if (neg) {
    return {
      ok: false,
      items: [],
      totalCount: 0,
      skipped: true,
      status: neg.status,
      error: neg.error,
    };
  }

  const feedKey = `ultra:feed:${stdgCd}`;
  const cachedFeed = getCached(feedKey);
  if (cachedFeed) return cachedFeed;

  const requestPage = async (pageNo, numOfRows) => {
    const params = new URLSearchParams({
      serviceKey,
      type: 'JSON',
      stdgCd,
      pageNo: String(pageNo),
      numOfRows: String(numOfRows),
    });
    return fetchJsonWithTimeout(`${ULTRA_BUS_BASE}/rtm_loc_info?${params.toString()}`, 3500);
  };

  const extractBody = (json) => {
    const body = json?.response?.body || json?.body || json || {};
    const rawItems =
      body?.items?.item ??
      body?.items ??
      json?.items?.item ??
      json?.items ??
      [];
    const items = ensureArray(rawItems).filter((x) => x && typeof x === 'object');
    const totalCount = Number(body?.totalCount ?? body?.totalCnt ?? items.length) || items.length;
    return { items, totalCount };
  };

  try {
    let pageSize = 500;
    let json = await requestPage(1, pageSize);
    let hdrErr = extractTagoHeaderError(json);

    // 일부 게이트웨이에서 numOfRows=500이 파라미터 오류(10)를 내면 100으로 1회 재시도
    if (hdrErr && /INVALID_REQUEST_PARAMETER|CODE\s*10|^10:/i.test(hdrErr)) {
      pageSize = 100;
      json = await requestPage(1, pageSize);
      hdrErr = extractTagoHeaderError(json);
    }

    if (hdrErr) {
      const quota = isQuotaExceededError(hdrErr);
      const auth = isAuthOrMissingServiceError(hdrErr);
      const status = quota ? 'QUOTA_EXCEEDED' : auth ? 'AUTH_ERROR' : 'ERROR';
      if (quota) {
        setCached(negKey, { status, error: hdrErr }, 2 * 60_000);
      } else if (auth) {
        setCached(negKey, { status, error: hdrErr }, 15 * 60_000);
      } else {
        setCached(negKey, { status, error: hdrErr }, 90_000);
      }
      return { ok: false, items: [], totalCount: 0, status, error: hdrErr };
    }

    const page1 = extractBody(json);
    const allItems = page1.items.slice();
    const totalCount = Math.max(page1.totalCount, allItems.length);

    // 지자체 차량이 1페이지보다 많으면 최대 2페이지 추가 조회 (총 최대 3페이지로 트래픽 상한 보호)
    if (allItems.length > 0 && totalCount > allItems.length) {
      const extraPages = Math.min(2, Math.ceil((totalCount - allItems.length) / pageSize));
      const extras = await Promise.all(
        Array.from({ length: extraPages }, (_, idx) =>
          requestPage(idx + 2, pageSize)
            .then((j) => (extractTagoHeaderError(j) ? [] : extractBody(j).items))
            .catch(() => [])
        )
      );
      for (const batch of extras) allItems.push(...batch);
    }

    if (allItems.length === 0) {
      // 이 지자체(stdgCd)는 행안부 15157601에서 현재 초정밀 위치 미송출 상태 → 60분 네거티브 캐시
      const reason = 'NO_DATA_FOR_REGION';
      setCached(negKey, { status: 'NO_DATA_FOR_REGION', error: reason }, 60 * 60_000);
      return { ok: true, items: [], totalCount: 0, status: 'NO_DATA_FOR_REGION', error: reason };
    }

    const feed = {
      ok: true,
      items: allItems,
      totalCount,
      status: 'OK',
      error: null,
    };
    setCached(feedKey, feed, 5500);
    return feed;
  } catch (err) {
    const quota = isQuotaExceededError(err.message);
    const auth = isAuthOrMissingServiceError(err.message);
    const status = quota ? 'QUOTA_EXCEEDED' : auth ? 'AUTH_ERROR' : 'ERROR';
    const ttl = auth ? 15 * 60_000 : quota ? 2 * 60_000 : 90_000;
    setCached(negKey, { status, error: err.message }, ttl);
    return { ok: false, items: [], totalCount: 0, status, error: err.message };
  }
}

export async function fetchUltraPrecisionBuses({ serviceKey, city = 'daegu', routeNo = '' }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key) {
    return {
      live: false,
      source: 'ULTRA_GNSS',
      buses: [],
      ultraDiag: { status: 'NO_KEY', cityTotalCount: 0, matchedCount: 0 },
    };
  }

  const region = city === 'gyeongsan' ? REGION_CODES.gyeongsan : REGION_CODES.daegu;
  const feed = await fetchUltraRegionFeed({ serviceKey: key, region });

  if (!feed.ok || feed.items.length === 0) {
    return {
      live: false,
      source: 'ULTRA_GNSS',
      buses: [],
      skipped: Boolean(feed.skipped),
      error: feed.error || null,
      ultraDiag: {
        status: feed.status || 'NO_DATA_FOR_REGION',
        stdgCd: region.legalAreaCode,
        cityTotalCount: feed.totalCount || 0,
        matchedCount: 0,
        ...(feed.error ? { error: feed.error } : {}),
      },
    };
  }

  const normTarget = normalizeRouteNo(routeNo);
  const baseTarget = baseRouteNo(routeNo);
  const buses = [];
  const sampleRouteSet = new Set();

  for (let idx = 0; idx < feed.items.length; idx++) {
    const item = feed.items[idx];
    const itemRouteNo = String(
      item.routeNo ?? item.rteNo ?? item.route_no ?? item.routenm ?? item.routeNm ?? ''
    ).trim();
    if (itemRouteNo && sampleRouteSet.size < 6) sampleRouteSet.add(itemRouteNo);

    if (normTarget) {
      if (!itemRouteNo) continue;
      const normItem = normalizeRouteNo(itemRouteNo);
      const baseItem = baseRouteNo(itemRouteNo);
      if (normItem !== normTarget && baseItem !== baseTarget) continue;
    }

    const coord = normalizeKoreaCoord(
      item.lat ?? item.lati ?? item.gpsY ?? item.gpslati ?? item.yPos ?? item.y,
      item.lot ?? item.lon ?? item.lng ?? item.long ?? item.gpsX ?? item.gpslong ?? item.xPos ?? item.x
    );
    if (!coord) continue;

    const plate = String(
      item.vhclNo ?? item.vhcl_no ?? item.vehicleno ?? item.vhcNo ?? item.carNo ?? `GNSS-${idx + 1}`
    ).trim();
    const nativeSpeed = item.busSpd ?? item.bus_spd ?? item.spd ?? item.speed;
    const nativeHeading = item.drctnAngl ?? item.drctn_angl ?? item.heading ?? item.angle;
    const { speedKmh, hasNativeSpeed, heading } = enrichKinematics(
      `ultra:${city}:${plate}`,
      coord.lat,
      coord.lng,
      nativeSpeed,
      nativeHeading
    );
    buses.push({
      id: `ultra-${plate}`,
      routeId: String(item.routeId ?? item.rteId ?? item.route_id ?? itemRouteNo ?? ''),
      routeNo: itemRouteNo || routeNo,
      plateNo: plate,
      lat: coord.lat,
      lng: coord.lng,
      speedKmh,
      hasNativeSpeed,
      heading,
      hasGps: true,
      signalType: item.rcptnType ?? item.rcptn_type ?? 'GNSS 초정밀',
      eventInfo: item.busOprtnEvntInfo ?? item.bus_oprtn_evnt_info ?? '',
      collectedAt: item.clctDt ?? item.clct_dt ?? '',
      city,
      cityCode: region.tagoCityCode,
      updatedAt: Date.now(),
    });
  }

  return {
    live: buses.length > 0,
    source: 'ULTRA_GNSS',
    buses,
    ultraDiag: {
      status: 'OK',
      stdgCd: region.legalAreaCode,
      cityTotalCount: feed.totalCount,
      matchedCount: buses.length,
      sampleRoutes: Array.from(sampleRouteSet),
    },
  };
}

/**
 * 5. 대구광역시 대구버스정보시스템 (DBMS, 15139134) 노선별 실시간 버스 위치 보조 조회
 *    - Base URL: https://apis.data.go.kr/6270000/dbmsapi02/getPos02
 *    - TAGO 대구(cityCode=22) 위치 응답이 비어 있을 때 자동 폴백 (미승인 시 15분 네거티브 캐시)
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
      if (isQuotaExceededError(hdrErr)) {
        setCached(negKey, hdrErr, 2 * 60_000);
      } else if (isAuthOrMissingServiceError(hdrErr)) {
        setCached(negKey, hdrErr, 15 * 60_000);
      }
      return { live: false, source: 'DAEGU_BIS', buses: [], error: hdrErr };
    }

    const rawItems = ensureArray(
      json?.body?.items?.item || json?.body?.items || json?.response?.body?.items?.item
    );

    if (rawItems.length === 0) {
      const emptyPayload = { live: true, source: 'DAEGU_BIS', buses: [] };
      setCached(cacheKey, emptyPayload, 10_000);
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

      const plate = String(b.vhcNo2 || b.vhcNo || b.vhclNo2 || b.busNo || `DGBUS-${idx + 1}`).trim();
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
    setCached(cacheKey, payload, 10_000);
    return payload;
  } catch (err) {
    const ttl = isAuthOrMissingServiceError(err.message)
      ? 15 * 60_000
      : isQuotaExceededError(err.message)
        ? 2 * 60_000
        : 90_000;
    setCached(negKey, err.message, ttl);
    return { live: false, source: 'DAEGU_BIS', buses: [], error: err.message };
  }
}

/**
 * 6. 스마트 실시간 버스 위치 통합 조회 (트래픽 절감 + 초정밀 15157601 우선 + 확정 routeId 고정 조회)
 *    - 1차: 행안부 초정밀버스(15157601) 지자체 공유 피드 확인 (지원 지자체면 0추가호출)
 *    - 2차: 이미 확인된 활성 routeId(1~2개)만 직접 조회 (기존 매 폴링 5~7호출 → 1호출로 ~85% 절감)
 *    - 3차: 최초 탐색이거나 확정 routeId가 0대일 때만(90초 쿨다운) 노선 후보(최대 3개) 탐색
 *    - 4차: 대구(22) TAGO 0건 시 대구 BIS(15139134) 보조 폴백
 */
export async function fetchLiveBusesSmart({
  serviceKey,
  city = 'gyeongsan',
  cityCode = '',
  routeId = '',
  routeNo = '',
  preferUltra = true,
  locked = false,
  activeCandidates = [],
}) {
  const key = normalizeServiceKey(serviceKey);
  if (!key) {
    return { live: false, source: 'SIMULATION', buses: [], diag: { reason: 'NO_API_KEY' } };
  }

  const reqCityCode =
    String(cityCode || '') ||
    (city === 'daegu' ? REGION_CODES.daegu.tagoCityCode : REGION_CODES.gyeongsan.tagoCityCode);
  const normNo = normalizeRouteNo(routeNo);
  const diag = {
    requested: { city, cityCode: reqCityCode, routeId, routeNo },
    ultra: null,
    mode: 'discovery',
    quotaExceeded: false,
    tried: [],
    errors: [],
  };

  // 1) 행안부 초정밀버스(15157601) 우선 시도 (지자체 1회 공유 피드, 미지원 시 10분 스킵)
  if (preferUltra && routeNo) {
    const ultra = await fetchUltraPrecisionBuses({ serviceKey: key, city, routeNo });
    diag.ultra = ultra.ultraDiag || null;
    if (ultra.ultraDiag?.status === 'QUOTA_EXCEEDED') {
      diag.quotaExceeded = true;
    }
    if (ultra.live && ultra.buses.length > 0) {
      diag.mode = 'ultra';
      return {
        live: true,
        source: 'ULTRA_GNSS',
        buses: ultra.buses,
        activeRouteId: routeId,
        activeCityCode: reqCityCode,
        activeRouteIds: routeId ? [{ cityCode: reqCityCode, routeId }] : [],
        diag,
      };
    }
    if (ultra.error && !ultra.skipped && ultra.ultraDiag?.status !== 'NO_DATA_FOR_REGION') {
      diag.errors.push(`ULTRA:${ultra.error}`);
    }
  }

  // TAGO 호출 한도 초과 쿨다운 중이면 추가 API 소모 즉시 중단
  const tagoQuotaBlock = getCached('tago:quota-exceeded');
  if (tagoQuotaBlock) {
    diag.quotaExceeded = true;
    diag.errors.push(`TAGO_QUOTA:${tagoQuotaBlock}`);
    return {
      live: false,
      source: 'QUOTA_EXCEEDED',
      buses: [],
      activeRouteId: routeId,
      activeCityCode: reqCityCode,
      activeRouteIds: [],
      diag,
    };
  }

  const resolvedKey = normNo ? `live:resolved:${reqCityCode}:${normNo}` : '';
  const emptyDiscKey = normNo ? `live:empty-disc:${reqCityCode}:${normNo}` : '';

  const queryCandidates = async (candList) => {
    const byPlate = new Map();
    const winning = [];
    let anyOk = false;

    const settled = await Promise.all(
      candList.map(async (cand) => {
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
      if (res.error) {
        diag.errors.push(`TAGO(${cand.cityCode}:${cand.routeId}):${res.error}`);
        if (isQuotaExceededError(res.error)) {
          diag.quotaExceeded = true;
          setCached('tago:quota-exceeded', res.error, 45_000);
        }
      }
      if (res.live) anyOk = true;
      if (Array.isArray(res.buses) && res.buses.length > 0) {
        winning.push({ cityCode: cand.cityCode, routeId: cand.routeId });
        for (const bus of res.buses) {
          const plateKey = normalizeRouteNo(bus.plateNo) || bus.id;
          const prev = byPlate.get(plateKey);
          if (!prev || (!prev.hasGps && bus.hasGps)) {
            byPlate.set(plateKey, bus);
          }
        }
      }
    }

    return { buses: Array.from(byPlate.values()), winning, anyOk };
  };

  // 2) Fast Path: 클라이언트 또는 서버 캐시에 확정된 활성 routeId(1~2개)가 있으면 그것만 조회!
  const lockedList = [];
  const seenFast = new Set();
  const pushFast = (cc, rid) => {
    const c = String(cc || '').trim();
    const r = String(rid || '').trim();
    if (!c || !r) return;
    const k = `${c}:${r}`;
    if (seenFast.has(k)) return;
    seenFast.add(k);
    lockedList.push({ cityCode: c, routeId: r });
  };

  if (Array.isArray(activeCandidates) && activeCandidates.length > 0) {
    for (const c of activeCandidates.slice(0, 2)) pushFast(c.cityCode, c.routeId);
  }
  const serverResolved = resolvedKey ? getCached(resolvedKey) : null;
  if (lockedList.length === 0 && Array.isArray(serverResolved) && serverResolved.length > 0) {
    for (const c of serverResolved.slice(0, 2)) pushFast(c.cityCode, c.routeId);
  }
  if (lockedList.length === 0 && locked && routeId) {
    pushFast(reqCityCode, routeId);
  }

  let anyTagoOk = false;
  let activeRouteId = routeId;
  let activeCityCode = reqCityCode;

  if (lockedList.length > 0) {
    diag.mode = 'locked';
    const fast = await queryCandidates(lockedList);
    anyTagoOk = fast.anyOk;
    if (fast.buses.length > 0) {
      const winners = fast.winning.slice(0, 2);
      if (resolvedKey && winners.length > 0) setCached(resolvedKey, winners, 15 * 60_000);
      return {
        live: true,
        source: 'TAGO',
        buses: fast.buses,
        activeRouteId: winners[0]?.routeId || activeRouteId,
        activeCityCode: winners[0]?.cityCode || activeCityCode,
        activeRouteIds: winners,
        diag,
      };
    }
    // 한도 초과거나 최근 빈 탐색 쿨다운 중이면 불필요한 재탐색 생략
    if (diag.quotaExceeded || (emptyDiscKey && getCached(emptyDiscKey))) {
      return {
        live: anyTagoOk,
        source: diag.quotaExceeded ? 'QUOTA_EXCEEDED' : anyTagoOk ? 'TAGO' : 'NONE',
        buses: [],
        activeRouteId,
        activeCityCode,
        activeRouteIds: lockedList,
        diag,
      };
    }
  }

  // 3) Discovery Path: 최초 조회이거나 확정 routeId에서 0대가 되었을 때 최대 3개 후보만 탐색
  diag.mode = 'discovery';
  const candidates = [];
  const seenKeys = new Set(seenFast); // 이미 fast path에서 시도한 후보는 중복 호출 방지!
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

  if (routeNo && !(emptyDiscKey && getCached(emptyDiscKey))) {
    try {
      const searchRes = await searchTagoRoutes({ serviceKey: key, query: routeNo, city: 'all' });
      const baseTarget = baseRouteNo(routeNo);
      const matched = [];
      for (const item of searchRes.routes || []) {
        const normItem = normalizeRouteNo(item.routeNo);
        const baseItem = baseRouteNo(item.routeNo);
        const isExact = normItem === normNo;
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
      for (const m of matched.slice(0, 6)) {
        pushCandidate(m.cityCode, m.routeId, m.priority);
      }
      if (searchRes.errors) {
        for (const [cc, msg] of Object.entries(searchRes.errors)) {
          diag.errors.push(`ROUTES(${cc}):${msg}`);
          if (isQuotaExceededError(msg)) {
            diag.quotaExceeded = true;
            setCached('tago:quota-exceeded', msg, 45_000);
          }
        }
      }
    } catch (err) {
      diag.errors.push(`ROUTES:${err.message}`);
      if (isQuotaExceededError(err.message)) {
        diag.quotaExceeded = true;
        setCached('tago:quota-exceeded', err.message, 45_000);
      }
    }
  }

  const finalCandidates = candidates.slice(0, 6);
  if (finalCandidates.length > 0 && !diag.quotaExceeded) {
    const disc = await queryCandidates(finalCandidates);
    if (disc.anyOk) anyTagoOk = true;
    if (disc.buses.length > 0) {
      const winners = disc.winning.slice(0, 2);
      activeRouteId = winners[0]?.routeId || activeRouteId;
      activeCityCode = winners[0]?.cityCode || activeCityCode;
      if (resolvedKey && winners.length > 0) setCached(resolvedKey, winners, 15 * 60_000);
      return {
        live: true,
        source: 'TAGO',
        buses: disc.buses,
        activeRouteId,
        activeCityCode,
        activeRouteIds: winners,
        diag,
      };
    }
  }

  // 4) 대구 노선(cityCode=22)에서 TAGO 결과가 0건인 경우 대구 BIS(15139134) 보조 시도 (한도 초과가 아닐 때만)
  const allTriedDaegu = [...lockedList, ...finalCandidates].filter((c) => c.cityCode === '22');
  if (!diag.quotaExceeded) {
    for (const dc of allTriedDaegu.slice(0, 2)) {
      const bis = await fetchDaeguBisBusLocations({
        serviceKey: key,
        routeId: dc.routeId,
        routeNo,
      });
      if (bis.buses?.length > 0) {
        const winners = [{ cityCode: '22', routeId: dc.routeId }];
        if (resolvedKey) setCached(resolvedKey, winners, 15 * 60_000);
        return {
          live: true,
          source: 'DAEGU_BIS',
          buses: bis.buses,
          activeRouteId: dc.routeId,
          activeCityCode: '22',
          activeRouteIds: winners,
          diag,
        };
      }
      if (bis.error && !bis.skipped) {
        diag.errors.push(`DAEGU_BIS:${bis.error}`);
        if (isQuotaExceededError(bis.error)) diag.quotaExceeded = true;
      }
      if (bis.skipped) break;
    }
  }

  // 운행 종료/미운행 노선은 90초간 재탐색 쿨다운으로 API 호출 절약
  if (emptyDiscKey && !diag.quotaExceeded) {
    setCached(emptyDiscKey, true, 90_000);
  }

  return {
    live: anyTagoOk,
    source: diag.quotaExceeded ? 'QUOTA_EXCEEDED' : anyTagoOk ? 'TAGO' : 'NONE',
    buses: [],
    activeRouteId,
    activeCityCode,
    activeRouteIds: lockedList,
    diag,
  };
}

/**
 * 7. 국토교통부 TAGO 정류소 도착예정정보 조회
 */
export async function fetchTagoStopArrivals({ serviceKey, cityCode, nodeId }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !cityCode || !nodeId) return { live: false, arrivals: [] };

  const quotaBlock = getCached('tago:quota-exceeded');
  if (quotaBlock) {
    return {
      live: false,
      source: 'QUOTA_EXCEEDED',
      quotaExceeded: true,
      arrivals: [],
      error: quotaBlock,
    };
  }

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

  try {
    const json = await fetchJsonWithTimeout(
      `${TAGO_BASE}/ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList?${params.toString()}`
    );
    const hdrErr = extractTagoHeaderError(json);
    if (hdrErr) {
      const isQuota = isQuotaExceededError(hdrErr);
      if (isQuota) setCached('tago:quota-exceeded', hdrErr, 60_000);
      return {
        live: false,
        source: isQuota ? 'QUOTA_EXCEEDED' : 'TAGO',
        quotaExceeded: isQuota,
        arrivals: [],
        error: hdrErr,
      };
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

    const payload = { live: true, source: 'TAGO', quotaExceeded: false, arrivals };
    setCached(cacheKey, payload, 15_000);
    return payload;
  } catch (err) {
    const isQuota = isQuotaExceededError(err.message);
    if (isQuota) setCached('tago:quota-exceeded', err.message, 60_000);
    return {
      live: false,
      source: isQuota ? 'QUOTA_EXCEEDED' : 'TAGO',
      quotaExceeded: isQuota,
      arrivals: [],
      error: err.message,
    };
  }
}

/**
 * 8. 국토교통부 TAGO 좌표 기반 근접 정류소 목록 조회 (경산~대구 실정류소 nodeId 자동 매칭)
 */
export async function fetchTagoNearbyStops({ serviceKey, lat, lng }) {
  const key = normalizeServiceKey(serviceKey);
  if (!key || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
    return { live: false, stops: [] };
  }

  const quotaBlock = getCached('tago:quota-exceeded');
  if (quotaBlock) {
    return {
      live: false,
      source: 'QUOTA_EXCEEDED',
      quotaExceeded: true,
      stops: [],
      error: quotaBlock,
    };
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

  try {
    const json = await fetchJsonWithTimeout(
      `${TAGO_BASE}/BusSttnInfoInqireService/getCrdntPrxmtSttnList?${params.toString()}`
    );
    const hdrErr = extractTagoHeaderError(json);
    if (hdrErr) {
      const isQuota = isQuotaExceededError(hdrErr);
      if (isQuota) setCached('tago:quota-exceeded', hdrErr, 60_000);
      return {
        live: false,
        source: isQuota ? 'QUOTA_EXCEEDED' : 'TAGO',
        quotaExceeded: isQuota,
        stops: [],
        error: hdrErr,
      };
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
          city: String(s.citycode || '') === '22' ? 'daegu' : 'gyeongsan',
          lat: coord.lat,
          lng: coord.lng,
          isRealTago: true,
        };
      })
      .filter((s) => s && s.id && (s.cityCode === '22' || s.cityCode === '37100'));

    const payload = { live: true, source: 'TAGO', quotaExceeded: false, stops };
    setCached(cacheKey, payload, 30 * 60_000);
    return payload;
  } catch (err) {
    const isQuota = isQuotaExceededError(err.message);
    if (isQuota) setCached('tago:quota-exceeded', err.message, 60_000);
    return {
      live: false,
      source: isQuota ? 'QUOTA_EXCEEDED' : 'TAGO',
      quotaExceeded: isQuota,
      stops: [],
      error: err.message,
    };
  }
}

/**
 * 9. 국토교통부 TAGO 정류소명/번호 검색 (경산 37100 + 대구 22 전역, 병렬 조회)
 */
export async function searchTagoStopsByName({ serviceKey, query = '', city = 'all' }) {
  const key = normalizeServiceKey(serviceKey);
  const q = String(query || '').trim();
  if (!key || !q) return { live: false, stops: [] };

  const quotaBlock = getCached('tago:quota-exceeded');
  if (quotaBlock) {
    return { live: false, source: 'QUOTA_EXCEEDED', quotaExceeded: true, stops: [], error: quotaBlock };
  }

  const cacheKey = `tago:stop-search:v2:${city}:${q}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const targetCities =
    city === 'daegu'
      ? [REGION_CODES.daegu]
      : city === 'gyeongsan'
        ? [REGION_CODES.gyeongsan]
        : [REGION_CODES.gyeongsan, REGION_CODES.daegu];

  const isDigits = /^\d+$/.test(q);
  let quotaExceeded = false;
  let lastError = null;

  const settled = await Promise.all(
    targetCities.map(async (region) => {
      const params = new URLSearchParams({
        serviceKey: key,
        cityCode: region.tagoCityCode,
        numOfRows: '35',
        pageNo: '1',
        _type: 'json',
      });
      if (isDigits) params.set('nodeNo', q);
      else params.set('nodeNm', q);

      try {
        const json = await fetchJsonWithTimeout(
          `${TAGO_BASE}/BusSttnInfoInqireService/getSttnNoList?${params.toString()}`
        );
        const hdrErr = extractTagoHeaderError(json);
        if (hdrErr) {
          lastError = hdrErr;
          if (isQuotaExceededError(hdrErr)) {
            quotaExceeded = true;
            setCached('tago:quota-exceeded', hdrErr, 60_000);
          }
          return [];
        }
        const items = ensureArray(json?.response?.body?.items?.item);
        const out = [];
        for (const s of items) {
          const coord = normalizeKoreaCoord(s.gpslati, s.gpslong);
          if (!coord || !s.nodeid) continue;
          out.push({
            id: String(s.nodeid),
            name: s.nodenm || '',
            nodeNo: s.nodeno ? String(s.nodeno) : '',
            cityCode: region.tagoCityCode,
            city: region.tagoCityCode === '22' ? 'daegu' : 'gyeongsan',
            lat: coord.lat,
            lng: coord.lng,
            isRealTago: true,
          });
        }
        return out;
      } catch (err) {
        lastError = err.message;
        if (isQuotaExceededError(err.message)) {
          quotaExceeded = true;
          setCached('tago:quota-exceeded', err.message, 60_000);
        }
        console.warn(`[TAGO stop-search ${region.name}]`, err.message);
        return [];
      }
    })
  );

  const normQ = q.toLowerCase();
  const stops = [];
  const seen = new Set();
  for (const s of settled.flat()) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    stops.push(s);
  }

  stops.sort((a, b) => {
    const aName = a.name.toLowerCase();
    const bName = b.name.toLowerCase();
    const aExact = aName === normQ || a.nodeNo === q ? 0 : aName.startsWith(normQ) ? 1 : 2;
    const bExact = bName === normQ || b.nodeNo === q ? 0 : bName.startsWith(normQ) ? 1 : 2;
    if (aExact !== bExact) return aExact - bExact;
    // 경산/수성 동부권 우선 가중치
    const aEast = a.cityCode === '37100' || a.lng >= 128.685 ? 0 : 1;
    const bEast = b.cityCode === '37100' || b.lng >= 128.685 ? 0 : 1;
    if (aEast !== bEast) return aEast - bEast;
    return a.name.localeCompare(b.name, 'ko');
  });

  if (quotaExceeded && stops.length === 0) {
    return { live: false, source: 'QUOTA_EXCEEDED', quotaExceeded: true, stops: [], error: lastError };
  }

  const payload = {
    live: true,
    source: 'TAGO',
    stops,
    ...(quotaExceeded ? { quotaExceeded: true } : {}),
    ...(lastError && stops.length === 0 ? { error: lastError } : {}),
  };
  if (stops.length > 0) setCached(cacheKey, payload, 5 * 60_000);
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
