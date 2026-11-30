import {
  fetchTagoRouteStops,
  searchTagoRoutes,
  normalizeRouteNo,
  baseRouteNo,
  haversineMeters,
} from './publicApi.mjs';

/**
 * 실제 지도 선로/도로 일치용 지오메트리 서비스
 * 1. OpenStreetMap Overpass API: 대구 1·2·3호선 및 대경선 실제 곡선 선로 + 전체 역사 정밀 좌표
 * 2. OSRM (OpenStreetMap Routing): 버스 노선 정류장 시퀀스를 실제 도로 중심선에 스냅
 */

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const OSRM_BASE = 'https://router.project-osrm.org/route/v1/driving';

const geoCache = new Map();

function getCached(key) {
  const entry = geoCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    geoCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data, ttlMs) {
  geoCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

/* ==================== Polyline Simplification & Stitching ==================== */

function perpDistMeters(p, a, b) {
  const cosLat = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180);
  const ax = a.lng * 111320 * cosLat;
  const ay = a.lat * 110540;
  const bx = b.lng * 111320 * cosLat;
  const by = b.lat * 110540;
  const px = p.lng * 111320 * cosLat;
  const py = p.lat * 110540;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function simplifyPath(points, toleranceMeters = 5) {
  if (!Array.isArray(points) || points.length <= 2) return points || [];
  let maxDist = 0;
  let splitIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const d = perpDistMeters(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  if (maxDist > toleranceMeters) {
    const left = simplifyPath(points.slice(0, splitIdx + 1), toleranceMeters);
    const right = simplifyPath(points.slice(splitIdx), toleranceMeters);
    return left.slice(0, -1).concat(right);
  }
  return [first, last];
}

function roundCoord(p) {
  return {
    lat: Math.round(p.lat * 1e6) / 1e6,
    lng: Math.round(p.lng * 1e6) / 1e6,
  };
}

/**
 * OSM relation의 개별 way 선분들을 인접 끝점 기준으로 연속 체인으로 이어붙임.
 * 끊어진 구간(80m 초과)은 억지로 직선 연결하지 않고 별도 체인으로 분리.
 */
export function stitchWaySegments(rawSegments, maxJoinMeters = 85) {
  const segments = rawSegments
    .map((seg) =>
      seg
        .map((pt) => ({ lat: Number(pt.lat), lng: Number(pt.lon ?? pt.lng) }))
        .filter((pt) => Number.isFinite(pt.lat) && Number.isFinite(pt.lng))
    )
    .filter((seg) => seg.length >= 2);

  if (segments.length === 0) return [];

  const remaining = segments.map((s) => s.slice());
  const chains = [];

  while (remaining.length > 0) {
    let chain = remaining.shift();
    let progress = true;

    while (progress && remaining.length > 0) {
      progress = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];

      let bestIdx = -1;
      let bestDist = maxJoinMeters;
      let bestMode = null; // 'tail-start' | 'tail-end' | 'head-end' | 'head-start'

      for (let i = 0; i < remaining.length; i++) {
        const seg = remaining[i];
        const s0 = seg[0];
        const s1 = seg[seg.length - 1];

        const dTS = haversineMeters(tail.lat, tail.lng, s0.lat, s0.lng);
        if (dTS < bestDist) {
          bestDist = dTS;
          bestIdx = i;
          bestMode = 'tail-start';
        }
        const dTE = haversineMeters(tail.lat, tail.lng, s1.lat, s1.lng);
        if (dTE < bestDist) {
          bestDist = dTE;
          bestIdx = i;
          bestMode = 'tail-end';
        }
        const dHE = haversineMeters(head.lat, head.lng, s1.lat, s1.lng);
        if (dHE < bestDist) {
          bestDist = dHE;
          bestIdx = i;
          bestMode = 'head-end';
        }
        const dHS = haversineMeters(head.lat, head.lng, s0.lat, s0.lng);
        if (dHS < bestDist) {
          bestDist = dHS;
          bestIdx = i;
          bestMode = 'head-start';
        }
      }

      if (bestIdx !== -1) {
        const picked = remaining.splice(bestIdx, 1)[0];
        if (bestMode === 'tail-start') {
          chain = chain.concat(picked.slice(1));
        } else if (bestMode === 'tail-end') {
          chain = chain.concat(picked.reverse().slice(1));
        } else if (bestMode === 'head-end') {
          chain = picked.slice(0, -1).concat(chain);
        } else if (bestMode === 'head-start') {
          chain = picked.reverse().slice(0, -1).concat(chain);
        }
        progress = true;
      }
    }

    chains.push(simplifyPath(chain, 6).map(roundCoord));
  }

  // 긴 체인 우선 정렬 (메인 선로가 첫 번째로 오도록)
  chains.sort((a, b) => b.length - a.length);
  return chains;
}

/* ==================== Overpass API (Daegu Metro + Daegyeong Line) ==================== */

async function queryOverpass(ql, timeoutMs = 15000) {
  let lastErr = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
          'User-Agent': 'gyeongsan-bus-map/1.0 (https://github.com/Hades1232/gyeongsan-bus-map)',
        },
        body: `data=${encodeURIComponent(ql)}`,
      });
      if (!res.ok) {
        throw new Error(`Overpass HTTP ${res.status}`);
      }
      const json = await res.json();
      if (json && Array.isArray(json.elements)) {
        return json;
      }
      throw new Error('Invalid Overpass JSON');
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Overpass API 조회 실패');
}

function normalizeStationName(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/역$/g, '')
    .trim();
}

function classifyDaeguRelation(rel) {
  const tags = rel.tags || {};
  const route = String(tags.route || '').toLowerCase();
  const text = `${tags.name || ''} ${tags['name:ko'] || ''} ${tags['name:en'] || ''} ${tags.ref || ''} ${tags.network || ''}`.toLowerCase();

  if (route === 'monorail' || /3호선|line\s*3|\b3\b/.test(text)) {
    if (/대구|daegu|칠곡|용지|monorail/.test(text) || route === 'monorail') {
      return 'subway-3';
    }
  }
  if (/대경선|daegyeong/.test(text)) {
    return 'subway-dg';
  }
  if (route === 'subway') {
    if (/1호선|line\s*1/.test(text) || String(tags.ref || '').trim() === '1') return 'subway-1';
    if (/2호선|line\s*2/.test(text) || String(tags.ref || '').trim() === '2') return 'subway-2';
    if (/3호선|line\s*3/.test(text) || String(tags.ref || '').trim() === '3') return 'subway-3';
  }
  return null;
}

function isTrackMember(member) {
  if (member.type !== 'way' || !Array.isArray(member.geometry) || member.geometry.length < 2) {
    return false;
  }
  const role = String(member.role || '').toLowerCase();
  if (role.includes('platform') || role.includes('stop') || role.includes('station')) {
    return false;
  }
  return true;
}

function extractStationsFromRelation(rel, nodeById, stationNodes, lineId) {
  const out = [];
  const seenNames = new Set();

  for (const m of rel.members || []) {
    if (m.type !== 'node') continue;
    const role = String(m.role || '').toLowerCase();
    if (!role.startsWith('stop') && role !== 'station') continue;

    const node = nodeById.get(m.ref);
    const lat = Number(m.lat ?? node?.lat);
    const lng = Number(m.lon ?? node?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    let rawName = node?.tags?.['name:ko'] || node?.tags?.name || '';
    let finalLat = lat;
    let finalLng = lng;

    // stop_position 노드에 이름이 없거나, 실제 역사(railway=station) 좌표와 맞추기
    let bestStation = null;
    let bestDist = 260;
    for (const st of stationNodes) {
      const d = haversineMeters(lat, lng, st.lat, st.lng);
      if (d < bestDist) {
        bestDist = d;
        bestStation = st;
      }
    }

    if (!rawName && bestStation) {
      rawName = bestStation.name;
    }
    if (bestStation && bestDist < 180) {
      finalLat = bestStation.lat;
      finalLng = bestStation.lng;
    }

    const cleanName = normalizeStationName(rawName);
    if (!cleanName || seenNames.has(cleanName)) continue;
    seenNames.add(cleanName);

    out.push({
      id: `osm-${lineId}-${m.ref}`,
      name: cleanName,
      lat: Math.round(finalLat * 1e6) / 1e6,
      lng: Math.round(finalLng * 1e6) / 1e6,
    });
  }

  return out;
}

function orientLineTerminus(lineId, stations, trackPaths) {
  if (!stations.length) return { stations, trackPaths };

  // 기존 표준 진행 방향 유지:
  // 1호선: 설화명곡(서남) -> 하양(동북)
  // 2호선: 문양(서) -> 영남대(동)
  // 3호선: 칠곡경대병원(북) -> 용지(남)
  // 대경선: 구미(북서) -> 경산(남동)
  const first = stations[0];
  const last = stations[stations.length - 1];
  let shouldReverse = false;

  if (lineId === 'subway-1' || lineId === 'subway-2' || lineId === 'subway-dg') {
    if (first.lng > last.lng) shouldReverse = true;
  } else if (lineId === 'subway-3') {
    if (first.lat < last.lat) shouldReverse = true;
  }

  const orderedStations = shouldReverse ? stations.slice().reverse() : stations;
  const orderedTracks = trackPaths.map((chain) => {
    if (chain.length < 2) return chain;
    const c0 = chain[0];
    const c1 = chain[chain.length - 1];
    const rev =
      lineId === 'subway-3' ? c0.lat < c1.lat : c0.lng > c1.lng;
    return rev ? chain.slice().reverse() : chain;
  });

  const masterTrack = buildContinuousMasterTrack(orderedTracks, orderedStations, lineId);
  return { stations: orderedStations, trackPaths: orderedTracks, masterTrack };
}

/**
 * OSM relation 선로가 85m 이상 끊겨 여러 조각(chains)으로 분리되었을 때도
 * 역 순서·축 방향을 기준으로 전 구간 단일 연속 주행선로(masterTrack)를 구성.
 * (차량기지 인입선 등 역사에서 멀리 떨어진 지선은 제외)
 */
function buildContinuousMasterTrack(orderedTracks, orderedStations, lineId) {
  if (!Array.isArray(orderedTracks) || orderedTracks.length === 0) {
    return orderedStations.map((s) => ({ lat: s.lat, lng: s.lng }));
  }

  const axisVal = (pt) => (lineId === 'subway-3' ? -pt.lat : pt.lng);

  // 역사에서 650m 이내에 1개 이상 점이 닿는 본선 조각만 유지 (차량기지 지선 배제)
  const validChains = orderedTracks.filter((chain) => {
    if (!Array.isArray(chain) || chain.length < 2) return false;
    if (!orderedStations.length) return true;
    for (let i = 0; i < chain.length; i += Math.max(1, Math.floor(chain.length / 20))) {
      const pt = chain[i];
      for (const st of orderedStations) {
        if (haversineMeters(pt.lat, pt.lng, st.lat, st.lng) <= 650) return true;
      }
    }
    return false;
  });

  const pool = (validChains.length > 0 ? validChains : [orderedTracks[0]]).slice();
  pool.sort((a, b) => axisVal(a[0]) - axisVal(b[0]));

  // 가장 긴 본선 조각이 전체 역 범위를 이미 커버하면 그대로 사용, 아니면 비겹침 조각을 순서대로 연결
  const merged = [];
  for (const chain of pool) {
    if (merged.length === 0) {
      merged.push(...chain);
      continue;
    }
    const tail = merged[merged.length - 1];
    const head = chain[0];
    const cEnd = chain[chain.length - 1];
    // 이미 지나온 구간과 완전히 겹치는 복선(병행 선로)은 건너뜀
    if (axisVal(cEnd) <= axisVal(tail) + 0.0015) continue;
    // 앞부분이 겹치면 겹친 지점 이후부터 이어붙임
    let startIdx = 0;
    while (startIdx < chain.length - 1 && axisVal(chain[startIdx]) < axisVal(tail)) {
      startIdx++;
    }
    const gap = haversineMeters(tail.lat, tail.lng, chain[startIdx].lat, chain[startIdx].lng);
    if (gap > 30) {
      // 끊긴 사이 구간에 위치한 역 좌표가 있으면 경유점으로 자연스럽게 브릿지
      const minAx = Math.min(axisVal(tail), axisVal(chain[startIdx]));
      const maxAx = Math.max(axisVal(tail), axisVal(chain[startIdx]));
      const bridgeStops = orderedStations
        .filter((s) => axisVal(s) > minAx + 0.0005 && axisVal(s) < maxAx - 0.0005)
        .sort((a, b) => axisVal(a) - axisVal(b));
      for (const bs of bridgeStops) {
        merged.push({ lat: bs.lat, lng: bs.lng });
      }
    }
    for (let i = startIdx; i < chain.length; i++) {
      const p = chain[i];
      const prev = merged[merged.length - 1];
      if (!prev || haversineMeters(prev.lat, prev.lng, p.lat, p.lng) >= 3) {
        merged.push(p);
      }
    }
  }

  // 시점·종점 역(예: 하양 연장 구간, 설화명곡, 영남대)이 선로 끝보다 300m 이상 바깥이면 깔끔하게 연장
  if (orderedStations.length >= 2 && merged.length >= 2) {
    const firstSt = orderedStations[0];
    const lastSt = orderedStations[orderedStations.length - 1];
    if (haversineMeters(firstSt.lat, firstSt.lng, merged[0].lat, merged[0].lng) > 300) {
      merged.unshift({ lat: firstSt.lat, lng: firstSt.lng });
    }
    if (haversineMeters(lastSt.lat, lastSt.lng, merged[merged.length - 1].lat, merged[merged.length - 1].lng) > 300) {
      merged.push({ lat: lastSt.lat, lng: lastSt.lng });
    }
  }

  return simplifyPath(merged, 6).map(roundCoord);
}

export async function fetchDaeguMetroGeometry() {
  const cacheKey = 'osm:daegu-metro:v2';
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const ql = `
[out:json][timeout:18];
(
  relation["route"~"^(subway|monorail|light_rail)$"](35.77,128.40,35.98,128.88);
  relation["route"="train"]["name"~"대경선|Daegyeong",i](35.77,128.30,36.15,128.82);
)->.rels;
.rels out geom;
(
  node(r.rels);
  node["railway"="station"]["station"~"^(subway|monorail|light_rail)$"](35.77,128.40,35.98,128.88);
  node["railway"="station"]["name"~"^(구미|사곡|북삼|왜관|서대구|대구|동대구|경산)역?$"](35.77,128.30,36.15,128.82);
);
out body;
`;

  const json = await queryOverpass(ql, 18000);
  const nodeById = new Map();
  const stationNodes = [];
  const relationsByLine = new Map();

  for (const el of json.elements) {
    if (el.type === 'node') {
      nodeById.set(el.id, el);
      const rTag = el.tags?.railway;
      const ptTag = el.tags?.public_transport;
      if (rTag === 'station' || ptTag === 'station') {
        const name = el.tags?.['name:ko'] || el.tags?.name || '';
        if (name) {
          stationNodes.push({
            id: el.id,
            name,
            cleanName: normalizeStationName(name),
            lat: Number(el.lat),
            lng: Number(el.lon),
            stationType: el.tags?.station || '',
          });
        }
      }
    } else if (el.type === 'relation') {
      const lineId = classifyDaeguRelation(el);
      if (!lineId) continue;
      if (!relationsByLine.has(lineId)) relationsByLine.set(lineId, []);
      relationsByLine.get(lineId).push(el);
    }
  }

  const lines = {};

  for (const [lineId, rels] of relationsByLine.entries()) {
    // 선로 way 수가 가장 많은 대표 방향 1개 relation 선택 (중복 선로 방지)
    let bestRel = null;
    let bestScore = -1;
    for (const r of rels) {
      const wayCount = (r.members || []).filter(isTrackMember).length;
      const stopCount = (r.members || []).filter((m) => m.type === 'node' && String(m.role || '').startsWith('stop')).length;
      const score = wayCount * 10 + stopCount;
      if (score > bestScore) {
        bestScore = score;
        bestRel = r;
      }
    }
    if (!bestRel) continue;

    const rawWaySegs = (bestRel.members || []).filter(isTrackMember).map((m) => m.geometry);
    const trackPaths = stitchWaySegments(rawWaySegs, 85);
    const stations = extractStationsFromRelation(bestRel, nodeById, stationNodes, lineId);
    const oriented = orientLineTerminus(lineId, stations, trackPaths);

    if (oriented.trackPaths.length > 0) {
      lines[lineId] = {
        id: lineId,
        hasRealGeometry: true,
        trackPaths: oriented.trackPaths,
        masterTrack: oriented.masterTrack,
        stops: oriented.stations,
      };
    }
  }

  // 대경선 relation이 OSM에 아직 없을 경우: 경부선 메인 선로 + 대경선 8개 역사 노드로 정밀 구성
  if (!lines['subway-dg']) {
    const dgOrder = ['구미', '사곡', '북삼', '왜관', '서대구', '대구', '동대구', '경산'];
    const dgStops = [];
    for (const targetName of dgOrder) {
      const matched = stationNodes.find(
        (s) => s.cleanName === targetName && s.stationType !== 'subway' && s.stationType !== 'monorail'
      );
      if (matched) {
        dgStops.push({
          id: `osm-dg-${matched.id}`,
          name: targetName,
          lat: Math.round(matched.lat * 1e6) / 1e6,
          lng: Math.round(matched.lng * 1e6) / 1e6,
        });
      }
    }

    try {
      const dgQl = `
[out:json][timeout:12];
way["railway"="rail"]["usage"="main"]["name"~"경부선|Gyeongbu",i](35.80,128.32,36.14,128.76);
out geom;
`;
      const dgJson = await queryOverpass(dgQl, 12000);
      const rawWays = (dgJson.elements || [])
        .filter((el) => el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 2)
        .map((el) => el.geometry);
      const stitched = stitchWaySegments(rawWays, 120);
      if (stitched.length > 0) {
        const oriented = orientLineTerminus('subway-dg', dgStops, stitched.slice(0, 6));
        lines['subway-dg'] = {
          id: 'subway-dg',
          hasRealGeometry: true,
          trackPaths: oriented.trackPaths,
          masterTrack: oriented.masterTrack,
          stops: oriented.stations,
        };
      }
    } catch {
      // 대경선 보강 실패 시 다른 호선 결과는 그대로 반환
    }
  }

  const payload = {
    live: Object.keys(lines).length > 0,
    source: 'OSM_OVERPASS',
    lines,
    updatedAt: new Date().toISOString(),
  };

  if (payload.live) {
    setCached(cacheKey, payload, 24 * 60 * 60 * 1000);
  }
  return payload;
}

/* ==================== OSRM Road-Snapping (Bus Routes) ==================== */

async function fetchOsrmChunk(chunk) {
  const coords = chunk.map((p) => `${Number(p.lng).toFixed(5)},${Number(p.lat).toFixed(5)}`).join(';');
  const url = `${OSRM_BASE}/${coords}?overview=full&geometries=geojson&continue_straight=true`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'gyeongsan-bus-map/1.0',
      },
    });
    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    const json = await res.json();
    const geomCoords = json?.routes?.[0]?.geometry?.coordinates;
    if (!Array.isArray(geomCoords) || geomCoords.length < 2) {
      throw new Error('OSRM empty geometry');
    }
    return geomCoords.map(([lng, lat]) => roundCoord({ lat, lng }));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 연속 좌표를 OSRM 도로망에 스냅하여 도로 중심선을 따라가는 폴리라인 생성
 * - 대구 장거리 노선(80~160 정류장)에서 공개 OSRM 429 제한을 피하기 위해 경유지 간격 조절 + 제한 병렬 처리
 */
export async function snapPointsToRoads(rawPoints) {
  const pts = (rawPoints || [])
    .map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));

  if (pts.length < 2) {
    return { roadSnapped: false, path: pts };
  }

  // 연속 중복 점 제거 (25m 이내 제거해 OSRM 유턴 방지; 정류장이 매우 많은 대구 장거리 노선은 최소 간격 확대)
  const minStepMeters = pts.length > 75 ? 260 : pts.length > 48 ? 140 : 25;
  const deduped = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = deduped[deduped.length - 1];
    if (haversineMeters(prev.lat, prev.lng, pts[i].lat, pts[i].lng) >= minStepMeters) {
      deduped.push(pts[i]);
    }
  }
  const lastPt = pts[pts.length - 1];
  if (haversineMeters(deduped[deduped.length - 1].lat, deduped[deduped.length - 1].lng, lastPt.lat, lastPt.lng) >= 15) {
    deduped.push(lastPt);
  }
  if (deduped.length < 2) {
    return { roadSnapped: false, path: pts };
  }

  const cacheKey = `osrm:v2:${deduped.length}:${deduped[0].lat.toFixed(4)},${deduped[0].lng.toFixed(4)}:${deduped[deduped.length - 1].lat.toFixed(4)},${deduped[deduped.length - 1].lng.toFixed(4)}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const CHUNK_SIZE = 34;
  const chunks = [];
  for (let i = 0; i < deduped.length - 1; i += CHUNK_SIZE - 1) {
    chunks.push(deduped.slice(i, Math.min(deduped.length, i + CHUNK_SIZE)));
  }

  let anySnapped = false;
  const chunkResults = new Array(chunks.length);
  // 최대 2개 청크씩만 동시 호출해 공개 OSRM 속도 제한(429) 회피
  for (let i = 0; i < chunks.length; i += 2) {
    const slice = chunks.slice(i, i + 2);
    const settled = await Promise.all(
      slice.map(async (chunk) => {
        try {
          const snapped = await fetchOsrmChunk(chunk);
          anySnapped = true;
          return snapped;
        } catch {
          return chunk.map(roundCoord);
        }
      })
    );
    settled.forEach((res, idx) => {
      chunkResults[i + idx] = res;
    });
  }

  let merged = [];
  for (const part of chunkResults) {
    if (!part || !part.length) continue;
    if (merged.length === 0) {
      merged = part.slice();
    } else {
      merged = merged.concat(part.slice(1));
    }
  }

  const simplified = simplifyPath(merged, 6).map(roundCoord);
  const result = {
    roadSnapped: anySnapped,
    path: simplified,
  };

  if (anySnapped) {
    setCached(cacheKey, result, 24 * 60 * 60 * 1000);
  }
  return result;
}

/**
 * TAGO 실제 경유 정류소 전체를 불러온 뒤, 상/하행 방향별로 분리해 OSRM 도로 스냅핑 적용
 * - 1차 routeId의 정류소가 비어 있으면 동일 노선번호의 타 routeId/타 지자체(22/37100)로 자동 재시도
 */
export async function fetchBusRouteShape({ serviceKey, cityCode, routeId, routeNo = '' }) {
  if (!serviceKey || (!routeId && !routeNo)) {
    return { live: false, roadSnapped: false, stops: [], roadPaths: [] };
  }

  const cacheKey = `bus-shape:v2:${cityCode}:${routeId || routeNo}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  let resolvedCityCode = String(cityCode || '37100');
  let resolvedRouteId = String(routeId || '');
  let stops = [];

  if (resolvedRouteId) {
    try {
      const tago = await fetchTagoRouteStops({
        serviceKey,
        cityCode: resolvedCityCode,
        routeId: resolvedRouteId,
      });
      stops = tago.stops || [];
    } catch {
      stops = [];
    }
  }

  // 1차 routeId에서 정류소가 안 나오면 routeNo로 대구/경산 후보 routeId 탐색
  if (stops.length < 2 && routeNo) {
    try {
      const found = await searchTagoRoutes({ serviceKey, query: routeNo, city: 'all' });
      const normT = normalizeRouteNo(routeNo);
      const baseT = baseRouteNo(routeNo);
      const candidates = (found.routes || [])
        .filter((r) => {
          const nr = normalizeRouteNo(r.routeNo);
          const br = baseRouteNo(r.routeNo);
          return (nr === normT || br === baseT) && !(r.cityCode === resolvedCityCode && r.id === resolvedRouteId);
        })
        .sort((a, b) => {
          const sa = (a.cityCode === resolvedCityCode ? 0 : 2) + (normalizeRouteNo(a.routeNo) === normT ? 0 : 1);
          const sb = (b.cityCode === resolvedCityCode ? 0 : 2) + (normalizeRouteNo(b.routeNo) === normT ? 0 : 1);
          return sa - sb;
        });

      for (const cand of candidates.slice(0, 3)) {
        try {
          const alt = await fetchTagoRouteStops({
            serviceKey,
            cityCode: cand.cityCode,
            routeId: cand.id,
          });
          if (alt.stops?.length >= 2) {
            stops = alt.stops;
            resolvedCityCode = cand.cityCode;
            resolvedRouteId = cand.id;
            break;
          }
        } catch {
          // try next candidate
        }
      }
    } catch {
      // ignore fallback error
    }
  }

  if (stops.length < 2) {
    return { live: false, roadSnapped: false, stops, roadPaths: [] };
  }

  // updowncd(0=상행/정방향, 1=하행/역방향) 기준으로 방향 분리
  const dir0 = stops.filter((s) => s.updown === 0);
  const dir1 = stops.filter((s) => s.updown === 1);

  let groups = [];
  if (dir0.length >= 2 && dir1.length >= 2) {
    groups = [dir0, dir1];
  } else {
    // updown 구분이 없는 경우: 시점에서 가장 먼 회차 정류소를 기준으로 왕복 분리 체크
    let maxDist = 0;
    let pivotIdx = 0;
    for (let i = 1; i < stops.length; i++) {
      const d = haversineMeters(stops[0].lat, stops[0].lng, stops[i].lat, stops[i].lng);
      if (d > maxDist) {
        maxDist = d;
        pivotIdx = i;
      }
    }
    const endDist = haversineMeters(
      stops[0].lat,
      stops[0].lng,
      stops[stops.length - 1].lat,
      stops[stops.length - 1].lng
    );
    if (pivotIdx > 3 && pivotIdx < stops.length - 3 && endDist < maxDist * 0.45) {
      groups = [stops.slice(0, pivotIdx + 1), stops.slice(pivotIdx)];
    } else {
      groups = [stops];
    }
  }

  // 상·하행 순차 스냅으로 공개 OSRM 429 방지
  const snappedGroups = [];
  for (const grp of groups) {
    snappedGroups.push(await snapPointsToRoads(grp));
  }
  const roadPaths = snappedGroups.map((g) => g.path).filter((p) => p.length >= 2);
  const roadSnapped = snappedGroups.some((g) => g.roadSnapped);

  const payload = {
    live: true,
    roadSnapped,
    cityCode: resolvedCityCode,
    routeId: resolvedRouteId,
    stops,
    roadPaths,
  };

  setCached(cacheKey, payload, 12 * 60 * 60 * 1000);
  return payload;
}
