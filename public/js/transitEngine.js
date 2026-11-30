import { ALL_ROUTES, BUS_ROUTES, SUBWAY_LINES } from './data.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLng = (lng2 - lng1) * DEG2RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function computeBearing(lat1, lng1, lat2, lng2) {
  const p1 = lat1 * DEG2RAD;
  const p2 = lat2 * DEG2RAD;
  const dl = (lng2 - lng1) * DEG2RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) * RAD2DEG + 360) % 360;
}

export function bearingToKorean(deg) {
  const dirs = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

export function formatEta(seconds) {
  if (seconds <= 40) return '곧 도착';
  return `${Math.max(1, Math.round(seconds / 60))}분 후`;
}

/**
 * 실제 곡선 선로/도로 폴리라인(trackPoints)이 있으면 그 위를 따라 기하 구조를 생성하고,
 * 각 정류장/역을 선로 상의 누적 거리(stopDists)에 매핑한다.
 */
function buildRouteGeometry(route) {
  const pts =
    Array.isArray(route.trackPoints) && route.trackPoints.length >= 2
      ? route.trackPoints
      : route.stops || [];

  const segments = [];
  let totalMeters = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = haversineMeters(a.lat, a.lng, b.lat, b.lng);
    if (len < 1) continue;
    segments.push({
      a,
      b,
      startDist: totalMeters,
      endDist: totalMeters + len,
      length: len,
      bearingFwd: computeBearing(a.lat, a.lng, b.lat, b.lng),
      bearingRev: computeBearing(b.lat, b.lng, a.lat, a.lng),
    });
    totalMeters += len;
  }

  // 양방향(updown 0/1) 정류장이 섞여 있으면 단일 트랙 방향(updown=0 우선)만 투영해 단조 증가 보장
  const rawStops = route.stops || [];
  const hasDir0 = rawStops.some((s) => s.updown === 0);
  const hasDir1 = rawStops.some((s) => s.updown === 1);
  const primaryStops = hasDir0 && hasDir1 ? rawStops.filter((s) => s.updown === 0) : rawStops;

  const projectStop = (stop, idx, total) => {
    if (segments.length === 0) return 0;
    let bestD = Infinity;
    let bestDist = (idx / Math.max(1, total - 1)) * totalMeters;

    for (const seg of segments) {
      const dA = haversineMeters(stop.lat, stop.lng, seg.a.lat, seg.a.lng);
      if (dA < bestD) {
        bestD = dA;
        bestDist = seg.startDist;
      }
      const dB = haversineMeters(stop.lat, stop.lng, seg.b.lat, seg.b.lng);
      if (dB < bestD) {
        bestD = dB;
        bestDist = seg.endDist;
      }
    }
    return bestDist;
  };

  const stopDists = rawStops.map((s, idx) => projectStop(s, idx, rawStops.length));

  // 진행 거리 순으로 단조 정렬 + 45m 이내 중복 정류장 제거 (연속 정차 무한반복 방지)
  const projected = primaryStops
    .map((stop, idx) => ({ stop, dist: projectStop(stop, idx, primaryStops.length) }))
    .sort((a, b) => a.dist - b.dist);

  const orderedStops = [];
  for (const item of projected) {
    if (orderedStops.length === 0 || item.dist - orderedStops[orderedStops.length - 1].dist >= 45) {
      orderedStops.push(item);
    }
  }

  return { segments, totalMeters: Math.max(1, totalMeters), stopDists, orderedStops };
}

function sampleRoutePoint(route, geom, distMeters, direction) {
  const ordered = geom.orderedStops || [];
  const stops = ordered.length ? ordered.map((o) => o.stop) : route.stops || [];
  const clamped = Math.max(0, Math.min(geom.totalMeters - 0.01, distMeters));
  const segs = geom.segments;

  if (!segs.length) {
    const fallback = stops[0] || { lat: 35.8335, lng: 128.739, name: '' };
    return {
      lat: fallback.lat,
      lng: fallback.lng,
      heading: 0,
      prevStopIdx: 0,
      nextStopIdx: 0,
      prevStop: fallback,
      nextStop: fallback,
      distToNext: 0,
      distFromPrev: 0,
    };
  }

  // 이진 탐색으로 현재 거리가 속한 선분 조회
  let lo = 0;
  let hi = segs.length - 1;
  let seg = segs[hi];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = segs[mid];
    if (clamped < s.startDist) hi = mid - 1;
    else if (clamped > s.endDist) lo = mid + 1;
    else {
      seg = s;
      break;
    }
  }

  const ratio = Math.max(0, Math.min(1, (clamped - seg.startDist) / Math.max(0.01, seg.length)));
  const lat = seg.a.lat + (seg.b.lat - seg.a.lat) * ratio;
  const lng = seg.a.lng + (seg.b.lng - seg.a.lng) * ratio;

  // 단조 정렬된 orderedStops 기준으로 직전/다음 역 인덱스 계산
  let prevStopIdx = 0;
  let nextStopIdx = Math.max(0, ordered.length - 1);

  if (ordered.length >= 2) {
    if (direction === 1) {
      let foundNext = ordered.length - 1;
      for (let i = 0; i < ordered.length; i++) {
        if (ordered[i].dist > clamped + 8) {
          foundNext = i;
          break;
        }
      }
      nextStopIdx = foundNext;
      prevStopIdx = Math.max(0, foundNext - 1);
    } else {
      let foundNext = 0;
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (ordered[i].dist < clamped - 8) {
          foundNext = i;
          break;
        }
      }
      nextStopIdx = foundNext;
      prevStopIdx = Math.min(ordered.length - 1, foundNext + 1);
    }
  }

  const nextStopDist = ordered[nextStopIdx]?.dist ?? clamped;
  const prevStopDist = ordered[prevStopIdx]?.dist ?? clamped;

  return {
    lat,
    lng,
    heading: direction === 1 ? seg.bearingFwd : seg.bearingRev,
    prevStopIdx,
    nextStopIdx,
    prevStop: ordered[prevStopIdx]?.stop || stops[0] || { name: '' },
    nextStop: ordered[nextStopIdx]?.stop || stops[stops.length - 1] || { name: '' },
    distToNext: Math.abs(nextStopDist - clamped),
    distFromPrev: Math.abs(clamped - prevStopDist),
  };
}

export class TransitEngine {
  constructor() {
    this.routes = new Map();
    this.geometries = new Map();
    this.vehicles = new Map();
    this.liveOverrideRoutes = new Map();
    this.lastTickTs = performance.now();
    this.speedMultiplier = 1.0;

    for (const route of ALL_ROUTES) {
      this.routes.set(route.id, route);
      this.geometries.set(route.id, buildRouteGeometry(route));
    }
    this._seedSimulatedVehicles();
  }

  registerDynamicRoute(route) {
    if (!route?.id) return;
    this.routes.set(route.id, route);
    if (route.stops?.length >= 2 || route.trackPoints?.length >= 2) {
      this.geometries.set(route.id, buildRouteGeometry(route));
    }
  }

  /**
   * 실제 OSM 곡선 선로 또는 OSRM 도로 스냅 경로가 도착하면 지오메트리를 교체하고
   * 시뮬레이션 차량을 즉시 실제 선로/도로 위로 재배치한다.
   */
  updateRouteGeometry(routeId, { stops = null, trackPoints = null } = {}) {
    const route = this.routes.get(routeId);
    if (!route) return;
    if (Array.isArray(stops) && stops.length >= 2) {
      route.stops = stops;
    }
    if (Array.isArray(trackPoints) && trackPoints.length >= 2) {
      route.trackPoints = trackPoints;
    }
    const prevGeom = this.geometries.get(routeId);
    const nextGeom = buildRouteGeometry(route);
    this.geometries.set(routeId, nextGeom);

    const prevTotal = prevGeom?.totalMeters || 1;
    const startName = route.stops?.[0]?.name || '';
    const endName = route.stops?.[route.stops.length - 1]?.name || '';

    for (const v of this.vehicles.values()) {
      if (v.routeId !== routeId || v.isLiveApi) continue;
      const ratio = Math.max(0.02, Math.min(0.98, v.dist / prevTotal));
      v.dist = ratio * nextGeom.totalMeters;
      const sample = sampleRoutePoint(route, nextGeom, v.dist, v.direction);
      v.lat = sample.lat;
      v.lng = sample.lng;
      v.heading = sample.heading;
      v.prevStopIdx = sample.prevStopIdx;
      v.nextStopIdx = sample.nextStopIdx;
      v.nextStopName = sample.nextStop.name;
      if (startName && endName) {
        v.directionLabel = v.direction === 1 ? `${endName} 방면` : `${startName} 방면`;
      }
    }
  }

  _seedSimulatedVehicles() {
    ALL_ROUTES.forEach((route, rIdx) => {
      const geom = this.geometries.get(route.id);
      const count = route.count || 4;
      const isDaeguBus = route.city === 'daegu';
      const linePrefix =
        route.id === 'subway-1' ? '1' : route.id === 'subway-2' ? '2' : route.id === 'subway-3' ? '3' : 'K';

      for (let i = 0; i < count; i++) {
        const direction = i % 2 === 0 ? 1 : -1;
        const fraction = ((i + 0.25 + (rIdx % 3) * 0.07) / count) % 1;
        const dist = fraction * geom.totalMeters;
        const sample = sampleRoutePoint(route, geom, dist, direction);
        const plateNo =
          route.mode === 'subway'
            ? `${linePrefix}${String(104 + i * 6 + rIdx * 2).padStart(3, '0')}열차`
            : `${isDaeguBus ? '대구70자' : '경북70자'} ${1400 + ((rIdx * 421 + i * 733) % 8400)}`;
        const endName = route.stops[route.stops.length - 1].name;
        const startName = route.stops[0].name;
        const id = `sim-${route.id}-${i + 1}`;

        this.vehicles.set(id, {
          id,
          mode: route.mode,
          routeId: route.id,
          routeNo: route.routeNo,
          routeName: route.name,
          city: route.city || 'daegu',
          color: route.color,
          plateNo,
          lowFloor: route.mode === 'bus' && i % 3 !== 2,
          direction,
          directionLabel: direction === 1 ? `${endName} 방면` : `${startName} 방면`,
          dist,
          lat: sample.lat,
          lng: sample.lng,
          heading: sample.heading,
          speedKmh: Math.round(route.cruiseKmh * (0.72 + (i % 3) * 0.1)),
          targetCruiseKmh: route.cruiseKmh,
          dwellRemaining: 0,
          status: '운행중',
          prevStopIdx: sample.prevStopIdx,
          nextStopIdx: sample.nextStopIdx,
          nextStopName: sample.nextStop.name,
          etaSec: Math.max(15, Math.round(sample.distToNext / (route.cruiseKmh / 3.6))),
          signalType: route.mode === 'subway' ? '시각표 기반 보간' : 'GNSS 초정밀 (시뮬)',
          isLiveApi: false,
          seedPhase: rIdx * 1.4 + i * 2.2,
          updatedAt: Date.now(),
        });
      }
    });
  }

  injectLiveApiBuses(routeId, apiBuses, sourceLabel = 'TAGO GPS') {
    const route = this.routes.get(routeId);
    if (!route || !Array.isArray(apiBuses) || apiBuses.length === 0) return;

    const activeIds = new Set();
    const now = Date.now();
    const stops = route.stops || [];

    for (const b of apiBuses) {
      const vid = `live-${routeId}-${b.plateNo || b.id}`;
      activeIds.add(vid);
      const prev = this.vehicles.get(vid);

      let nearestIdx = 0;
      let minD = Infinity;
      stops.forEach((s, idx) => {
        const d = haversineMeters(b.lat, b.lng, s.lat, s.lng);
        if (d < minD) {
          minD = d;
          nearestIdx = idx;
        }
      });

      const nextIdx = stops.length ? Math.min(stops.length - 1, nearestIdx + 1) : 0;
      const nextStop = stops[nextIdx] || null;
      const distToNext = nextStop ? haversineMeters(b.lat, b.lng, nextStop.lat, nextStop.lng) : 300;

      // 클라이언트 측 영속 GPS 이동 이력 기반 속도·방향각 산출 (서버리스 콜드스타트 및 TAGO 15~30초 갱신 간격 대응)
      const prevGpsLat = prev?.lastGpsLat ?? b.lat;
      const prevGpsLng = prev?.lastGpsLng ?? b.lng;
      const firstSeenAt = prev?.firstSeenAt ?? now;
      let lastGpsLat = prevGpsLat;
      let lastGpsLng = prevGpsLng;
      let lastMovedAt = prev?.lastMovedAt ?? now;
      let lastStopOrder = prev?.lastStopOrder ?? (b.stopOrder || 0);

      const movedMeters = prev ? haversineMeters(prevGpsLat, prevGpsLng, b.lat, b.lng) : 0;
      const stopChanged = Boolean(prev && b.stopOrder && b.stopOrder !== prev.lastStopOrder);

      let spd = null;
      let heading = prev?.heading ?? (Number.isFinite(b.heading) ? b.heading : 0);

      if (b.hasNativeSpeed && b.speedKmh !== null && Number.isFinite(Number(b.speedKmh))) {
        // 행안부 초정밀버스 GNSS 실제 속도 필드 제공 시 그대로 사용
        spd = Math.max(0, Math.round(Number(b.speedKmh)));
        if (movedMeters >= 6) {
          heading = Math.round(computeBearing(prevGpsLat, prevGpsLng, b.lat, b.lng));
          lastGpsLat = b.lat;
          lastGpsLng = b.lng;
          lastMovedAt = now;
        } else if (Number.isFinite(b.heading) && b.heading !== 0) {
          heading = b.heading;
        }
      } else if (prev && (movedMeters >= 6 || stopChanged)) {
        // TAGO GPS 좌표 또는 정류장 순번이 실제로 전진한 경우: 실경과시간 기준 속도·방위각 산출
        const dtSec = Math.max(2, (now - lastMovedAt) / 1000);
        const calcKmh = movedMeters >= 6 ? (movedMeters / dtSec) * 3.6 : (prev.speedKmh || 24);
        const clamped = Math.min(82, Math.max(8, calcKmh));
        spd =
          prev.speedKmh !== null && Number.isFinite(prev.speedKmh) && prev.speedKmh > 0
            ? Math.round(clamped * 0.65 + prev.speedKmh * 0.35)
            : Math.round(clamped);
        if (movedMeters >= 6) {
          heading = Math.round(computeBearing(prevGpsLat, prevGpsLng, b.lat, b.lng));
        }
        lastGpsLat = b.lat;
        lastGpsLng = b.lng;
        lastMovedAt = now;
        lastStopOrder = b.stopOrder || lastStopOrder;
      } else if (b.speedKmh !== null && Number.isFinite(Number(b.speedKmh)) && Number(b.speedKmh) > 0) {
        // 서버 캐시에서 계산된 유효 속도가 있으면 사용
        spd = Math.round(Number(b.speedKmh));
        if (Number.isFinite(b.heading) && b.heading !== 0) heading = b.heading;
      } else if (prev) {
        // TAGO GPS 15~30초 미갱신 대기 구간: 45초 미만이면 이전 운행 속도 유지, 45초 이상 완전 정지 시에만 '정차 중'
        const stationarySec = (now - lastMovedAt) / 1000;
        if (stationarySec >= 45) {
          spd = 0;
        } else {
          spd = prev.speedKmh; // 숫자(이전 속도) 또는 null(측정 중) 유지
        }
      } else {
        // 최초 수신 샘플: 아직 2번째 GPS가 오지 않아 속도 측정 전 (거짓 '정차' 표시 방지)
        spd = null;
        if (nextStop && haversineMeters(b.lat, b.lng, nextStop.lat, nextStop.lng) > 15) {
          heading = Math.round(computeBearing(b.lat, b.lng, nextStop.lat, nextStop.lng));
        }
      }

      const status =
        spd === null ? '실시간 운행' : spd < 3 ? '정차 중' : '실시간 운행';
      const endLabel = stops.length ? `${stops[stops.length - 1].name} 방면` : route.summary || '실시간 운행';
      const estSpeedMs = Math.max(5.5, (spd ?? 28) / 3.6);

      this.vehicles.set(vid, {
        id: vid,
        mode: 'bus',
        routeId: route.id,
        routeNo: b.routeNo || route.routeNo,
        routeName: route.name,
        city: route.city || 'gyeongsan',
        color: route.color || '#0D9488',
        plateNo: b.plateNo || '실시간 차량',
        lowFloor: Boolean(b.lowFloor),
        direction: 1,
        directionLabel: b.currentStopName ? `${b.currentStopName} 부근` : endLabel,
        dist: 0,
        lat: prev ? prev.lat : b.lat,
        lng: prev ? prev.lng : b.lng,
        targetLat: b.lat,
        targetLng: b.lng,
        lastGpsLat,
        lastGpsLng,
        lastMovedAt,
        firstSeenAt,
        lastStopOrder,
        heading,
        speedKmh: spd,
        status,
        prevStopIdx: nearestIdx,
        nextStopIdx: nextIdx,
        nextStopName: b.currentStopName || nextStop?.name || '-',
        etaSec: Math.max(20, Math.round(distToNext / estSpeedMs)),
        signalType: b.signalType || sourceLabel,
        isLiveApi: true,
        updatedAt: now,
      });
    }

    this.liveOverrideRoutes.set(routeId, { source: sourceLabel, updatedAt: now });
    for (const [vid, v] of this.vehicles.entries()) {
      if (v.routeId === routeId && v.isLiveApi && !activeIds.has(vid)) {
        this.vehicles.delete(vid);
      }
    }
  }

  clearLiveApiOverrides() {
    this.liveOverrideRoutes.clear();
    for (const [vid, v] of this.vehicles.entries()) {
      if (v.isLiveApi) this.vehicles.delete(vid);
    }
  }

  tick(nowPerf = performance.now()) {
    const dtSec = Math.min(0.2, Math.max(0.008, (nowPerf - this.lastTickTs) / 1000));
    this.lastTickTs = nowPerf;
    const wallSec = nowPerf / 1000;

    for (const v of this.vehicles.values()) {
      if (v.isLiveApi) {
        if (Number.isFinite(v.targetLat) && Number.isFinite(v.targetLng)) {
          const lerp = Math.min(1, dtSec * 1.6);
          v.lat += (v.targetLat - v.lat) * lerp;
          v.lng += (v.targetLng - v.lng) * lerp;
        }
        continue;
      }

      if (this.liveOverrideRoutes.has(v.routeId)) continue;

      const route = this.routes.get(v.routeId);
      const geom = this.geometries.get(v.routeId);
      if (!route || !geom || !route.stops?.length) continue;

      if (v.dwellCooldown > 0) {
        v.dwellCooldown = Math.max(0, v.dwellCooldown - dtSec * this.speedMultiplier);
      }

      if (v.dwellRemaining > 0) {
        v.dwellRemaining = Math.max(0, v.dwellRemaining - dtSec * this.speedMultiplier);
        v.speedKmh = Math.max(0, v.speedKmh - dtSec * 42);
        v.status = v.mode === 'subway' ? '역 정차' : '정류장 정차';
        continue;
      }

      const before = sampleRoutePoint(route, geom, v.dist, v.direction);
      const near = Math.min(1, Math.min(before.distToNext, before.distFromPrev) / 150);
      const wave = 0.86 + 0.18 * Math.sin(wallSec * 0.35 + v.seedPhase);
      const desired = Math.max(v.mode === 'subway' ? 15 : 12, v.targetCruiseKmh * wave * (0.4 + 0.6 * near));
      v.speedKmh += Math.sign(desired - v.speedKmh) * Math.min(Math.abs(desired - v.speedKmh), 26 * dtSec);

      let nextDist = v.dist + (v.speedKmh / 3.6) * dtSec * 1.75 * this.speedMultiplier * v.direction;
      const ordered = geom.orderedStops || [];
      const startLabel = ordered[0]?.stop?.name || route.stops[0].name;
      const endLabel = ordered[ordered.length - 1]?.stop?.name || route.stops[route.stops.length - 1].name;

      if (nextDist >= geom.totalMeters) {
        nextDist = geom.totalMeters - 1;
        v.direction = -1;
        v.directionLabel = `${startLabel} 방면`;
        v.dwellRemaining = 2.8;
        v.dwellCooldown = 6;
        v.speedKmh = 0;
      } else if (nextDist <= 0) {
        nextDist = 1;
        v.direction = 1;
        v.directionLabel = `${endLabel} 방면`;
        v.dwellRemaining = 2.8;
        v.dwellCooldown = 6;
        v.speedKmh = 0;
      }

      v.dist = nextDist;
      const after = sampleRoutePoint(route, geom, v.dist, v.direction);
      if (after.nextStopIdx !== before.nextStopIdx && v.dwellRemaining === 0 && !(v.dwellCooldown > 0)) {
        v.dwellRemaining = v.mode === 'subway' ? 2.4 : 1.8;
        v.dwellCooldown = 6;
        v.speedKmh = 0;
        v.status = v.mode === 'subway' ? `${after.prevStop.name}역 정차` : '정류장 정차';
      } else {
        v.status = v.speedKmh < 16 ? '서행' : '운행중';
      }

      v.lat = after.lat;
      v.lng = after.lng;
      v.heading = after.heading;
      v.prevStopIdx = after.prevStopIdx;
      v.nextStopIdx = after.nextStopIdx;
      v.nextStopName = after.nextStop.name;
      v.etaSec = Math.max(12, Math.round(after.distToNext / Math.max(5, (v.targetCruiseKmh * 0.7) / 3.6)));
      v.updatedAt = Date.now();
    }
  }

  getActiveVehicles() {
    const out = [];
    for (const v of this.vehicles.values()) {
      if (!v.isLiveApi && this.liveOverrideRoutes.has(v.routeId)) continue;
      out.push(v);
    }
    return out;
  }

  getVehiclesByRoute(routeId) {
    return this.getActiveVehicles().filter((v) => v.routeId === routeId);
  }

  getVehicleById(id) {
    return this.vehicles.get(id) || null;
  }

  getArrivalsForTarget(target) {
    const out = [];
    const active = this.getActiveVehicles();
    const inCoreZone = target.lng >= 128.69;
    const allBusRoutes = Array.from(this.routes.values()).filter((r) => r.mode === 'bus');
    const candidates =
      target.kind === 'subway'
        ? inCoreZone
          ? [...SUBWAY_LINES, ...allBusRoutes]
          : SUBWAY_LINES
        : allBusRoutes;

    for (const route of candidates) {
      const geom = this.geometries.get(route.id);
      if (!geom || !route.stops?.length) continue;

      let matchedIdx = -1;
      let bestD = Infinity;
      route.stops.forEach((s, idx) => {
        const d = haversineMeters(target.lat, target.lng, s.lat, s.lng);
        if ((s.id === target.id || d < 260) && d < bestD) {
          bestD = d;
          matchedIdx = idx;
        }
      });
      if (matchedIdx === -1) continue;

      const stopDist = geom.stopDists?.[matchedIdx] ?? 0;

      for (const v of active) {
        if (v.routeId !== route.id) continue;
        let rem = null;
        let stopsAway = 0;

        if (v.isLiveApi) {
          rem = haversineMeters(v.lat, v.lng, route.stops[matchedIdx].lat, route.stops[matchedIdx].lng);
          stopsAway = Math.max(1, Math.abs(matchedIdx - v.prevStopIdx));
        } else if (v.direction === 1 && stopDist >= v.dist - 50) {
          rem = Math.max(0, stopDist - v.dist);
          stopsAway = Math.max(0, matchedIdx - v.prevStopIdx);
        } else if (v.direction === -1 && stopDist <= v.dist + 50) {
          rem = Math.max(0, v.dist - stopDist);
          stopsAway = Math.max(0, v.prevStopIdx - matchedIdx);
        }

        if (rem === null || rem > 18000) continue;
        const etaSec = Math.round(rem / Math.max(5.5, (route.cruiseKmh * 0.68) / 3.6) + stopsAway * 14);
        out.push({
          vehicleId: v.id,
          routeId: route.id,
          routeNo: route.routeNo,
          color: route.color,
          directionLabel: v.directionLabel,
          plateNo: v.plateNo,
          speedKmh: v.speedKmh !== null && Number.isFinite(v.speedKmh) ? Math.round(v.speedKmh) : null,
          lowFloor: v.lowFloor,
          stopsAway,
          etaSec,
          mode: route.mode,
          isLiveApi: v.isLiveApi,
        });
      }
    }

    return out.sort((a, b) => a.etaSec - b.etaSec);
  }
}
