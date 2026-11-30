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
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec <= 45) return '곧 도착';
  if (sec < 180) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}분 ${String(s).padStart(2, '0')}초`;
  }
  return `${Math.max(1, Math.ceil(sec / 60))}분 후`;
}

function angleDiffDeg(fromDeg, toDeg) {
  return ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
}

function lerpAngleDeg(fromDeg, toDeg, t) {
  return (fromDeg + angleDiffDeg(fromDeg, toDeg) * t + 360) % 360;
}

function moveLatLngByMeters(lat, lng, bearingDeg, meters) {
  if (!meters || meters <= 0) return { lat, lng };
  const rad = bearingDeg * DEG2RAD;
  const dNorth = Math.cos(rad) * meters;
  const dEast = Math.sin(rad) * meters;
  const cosLat = Math.max(0.2, Math.cos(lat * DEG2RAD));
  return {
    lat: lat + dNorth / 110540,
    lng: lng + dEast / (111320 * cosLat),
  };
}

function buildSegmentsFromPoints(pts) {
  const segments = [];
  let totalMeters = 0;
  if (!Array.isArray(pts) || pts.length < 2) {
    return { segments, totalMeters: 1 };
  }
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
  return { segments, totalMeters: Math.max(1, totalMeters) };
}

function projectPointOntoTrack(track, lat, lng, { hintDist = null, headingDeg = null, maxPerpMeters = 70 } = {}) {
  const segs = track?.segments;
  if (!segs || segs.length === 0) return null;

  const cosLat = Math.max(0.2, Math.cos(lat * DEG2RAD));
  const mx = 111320 * cosLat;
  const my = 110540;
  const px = lng * mx;
  const py = lat * my;

  let best = null;
  let bestScore = Infinity;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const ax = seg.a.lng * mx;
    const ay = seg.a.lat * my;
    const bx = seg.b.lng * mx;
    const by = seg.b.lat * my;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq < 1e-6 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const perpMeters = Math.hypot(px - projX, py - projY);
    if (perpMeters > maxPerpMeters) continue;

    const dist = seg.startDist + t * seg.length;
    let score = perpMeters;

    // 진행 방향과 일치하는 선분 선호 (왕복 겹침 도로에서 역방향 오매칭 방지)
    let dir = 1;
    if (headingDeg !== null && Number.isFinite(headingDeg)) {
      const diffFwd = Math.abs(angleDiffDeg(headingDeg, seg.bearingFwd));
      const diffRev = Math.abs(angleDiffDeg(headingDeg, seg.bearingRev));
      if (diffRev < diffFwd) {
        dir = -1;
        score += Math.min(28, diffRev * 0.25);
      } else {
        dir = 1;
        score += Math.min(28, diffFwd * 0.25);
      }
    }

    if (hintDist !== null && Number.isFinite(hintDist)) {
      const distDelta = Math.abs(dist - hintDist);
      if (distDelta > 600) {
        score += Math.min(45, (distDelta - 600) * 0.03);
      }
    }

    if (score < bestScore) {
      bestScore = score;
      best = {
        lat: seg.a.lat + (seg.b.lat - seg.a.lat) * t,
        lng: seg.a.lng + (seg.b.lng - seg.a.lng) * t,
        dist,
        perpMeters,
        dir,
        bearingFwd: seg.bearingFwd,
        bearingRev: seg.bearingRev,
        totalMeters: track.totalMeters,
      };
    }
  }

  return best;
}

function sampleTrackAtDist(track, distMeters, travelDir = 1) {
  const segs = track?.segments;
  if (!segs || !segs.length) return null;
  const clamped = Math.max(0, Math.min(track.totalMeters - 0.01, distMeters));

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
  return {
    lat: seg.a.lat + (seg.b.lat - seg.a.lat) * ratio,
    lng: seg.a.lng + (seg.b.lng - seg.a.lng) * ratio,
    heading: travelDir >= 0 ? seg.bearingFwd : seg.bearingRev,
  };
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

  const { segments, totalMeters } = buildSegmentsFromPoints(pts);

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

  return { segments, totalMeters, stopDists, orderedStops };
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
    this.routeTrackGeoms = new Map(); // routeId -> Array<{ segments, totalMeters }> (상/하행 OSRM 도로 폴리라인)
    this.vehicles = new Map();
    this.liveOverrideRoutes = new Map();
    this.lastTickTs = performance.now();
    this.speedMultiplier = 1.0;

    for (const route of ALL_ROUTES) {
      this.routes.set(route.id, route);
      this.geometries.set(route.id, buildRouteGeometry(route));
      this._rebuildTrackGeoms(route);
    }
    this._seedSimulatedVehicles();
  }

  _rebuildTrackGeoms(route) {
    if (!route?.id) return;
    const rawPaths =
      Array.isArray(route.roadPaths) && route.roadPaths.length > 0
        ? route.roadPaths
        : Array.isArray(route.trackPaths) && route.trackPaths.length > 0
          ? route.trackPaths
          : Array.isArray(route.trackPoints) && route.trackPoints.length >= 2
            ? [route.trackPoints]
            : [];
    const built = rawPaths
      .filter((p) => Array.isArray(p) && p.length >= 2)
      .map((p) => buildSegmentsFromPoints(p))
      .filter((t) => t.segments.length > 0);
    if (built.length > 0) {
      this.routeTrackGeoms.set(route.id, built);
    }
  }

  _projectOntoBestTrack(routeId, lat, lng, { preferredTrackIdx = null, hintDist = null, headingDeg = null } = {}) {
    const tracks = this.routeTrackGeoms.get(routeId);
    if (!tracks || tracks.length === 0) return null;

    let best = null;
    let bestScore = Infinity;

    for (let idx = 0; idx < tracks.length; idx++) {
      const proj = projectPointOntoTrack(tracks[idx], lat, lng, {
        hintDist: idx === preferredTrackIdx ? hintDist : null,
        headingDeg,
        maxPerpMeters: 68,
      });
      if (!proj) continue;
      let score = proj.perpMeters;
      if (preferredTrackIdx !== null && idx === preferredTrackIdx) score -= 6;
      if (score < bestScore) {
        bestScore = score;
        best = { ...proj, trackIdx: idx };
      }
    }
    return best;
  }

  registerDynamicRoute(route) {
    if (!route?.id) return;
    this.routes.set(route.id, route);
    if (route.stops?.length >= 2 || route.trackPoints?.length >= 2 || route.roadPaths?.length > 0) {
      this.geometries.set(route.id, buildRouteGeometry(route));
      this._rebuildTrackGeoms(route);
    }
  }

  /**
   * 실제 OSM 곡선 선로 또는 OSRM 도로 스냅 경로가 도착하면 지오메트리를 교체하고
   * 시뮬레이션 차량을 즉시 실제 선로/도로 위로 재배치한다.
   */
  updateRouteGeometry(routeId, { stops = null, trackPoints = null, roadPaths = null } = {}) {
    const route = this.routes.get(routeId);
    if (!route) return;
    if (Array.isArray(stops) && stops.length >= 2) {
      route.stops = stops;
    }
    if (Array.isArray(roadPaths) && roadPaths.length > 0) {
      route.roadPaths = roadPaths;
    }
    if (Array.isArray(trackPoints) && trackPoints.length >= 2) {
      route.trackPoints = trackPoints;
    }
    const prevGeom = this.geometries.get(routeId);
    const nextGeom = buildRouteGeometry(route);
    this.geometries.set(routeId, nextGeom);
    this._rebuildTrackGeoms(route);

    const prevTotal = prevGeom?.totalMeters || 1;
    const startName = route.stops?.[0]?.name || '';
    const endName = route.stops?.[route.stops.length - 1]?.name || '';

    for (const v of this.vehicles.values()) {
      if (v.routeId !== routeId) continue;
      if (v.isLiveApi) {
        // 실시간 버스도 도로 폴리라인이 뒤늦게 로드되면 즉시 도로에 투영해 곡선 주행 활성화
        const curProj = this._projectOntoBestTrack(routeId, v.lat, v.lng, { headingDeg: v.heading });
        const tgtProj = this._projectOntoBestTrack(routeId, v.targetLat ?? v.lat, v.targetLng ?? v.lng, {
          preferredTrackIdx: curProj?.trackIdx ?? null,
          hintDist: curProj?.dist ?? null,
          headingDeg: v.heading,
        });
        if (curProj && tgtProj && curProj.trackIdx === tgtProj.trackIdx) {
          v.trackIdx = curProj.trackIdx;
          v.roadDist = curProj.dist;
          v.targetRoadDist = tgtProj.dist;
          const deltaRoad = tgtProj.dist - curProj.dist;
          if (!v.anchorReached && Math.abs(deltaRoad) >= 4) {
            v.roadDir = deltaRoad >= 0 ? 1 : -1;
          } else {
            v.roadDir = curProj.dir || tgtProj.dir || v.roadDir || 1;
          }
        }
        continue;
      }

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
          dwellCooldown: 0,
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

      // 클라이언트 측 영속 GPS 이동 이력 기반 속도·방향각·갱신주기(EMA) 산출
      const prevGpsLat = prev?.lastGpsLat ?? b.lat;
      const prevGpsLng = prev?.lastGpsLng ?? b.lng;
      const firstSeenAt = prev?.firstSeenAt ?? now;
      let lastGpsLat = prevGpsLat;
      let lastGpsLng = prevGpsLng;
      let lastMovedAt = prev?.lastMovedAt ?? now;
      let lastStopOrder = prev?.lastStopOrder ?? (b.stopOrder || 0);
      let gpsIntervalSec = prev?.gpsIntervalSec ?? (b.hasNativeSpeed ? 4 : 18);

      const movedMeters = prev ? haversineMeters(prevGpsLat, prevGpsLng, b.lat, b.lng) : 0;
      const stopChanged = Boolean(prev && b.stopOrder && b.stopOrder !== prev.lastStopOrder);
      const isNewGpsMove = Boolean(prev && (movedMeters >= 6 || stopChanged));

      let spd = null;
      let heading = prev?.heading ?? (Number.isFinite(b.heading) ? b.heading : 0);

      if (b.hasNativeSpeed && b.speedKmh !== null && Number.isFinite(Number(b.speedKmh))) {
        spd = Math.max(0, Math.round(Number(b.speedKmh)));
        if (movedMeters >= 5) {
          const dtSec = Math.max(1.5, (now - lastMovedAt) / 1000);
          gpsIntervalSec = gpsIntervalSec * 0.65 + Math.min(25, Math.max(1.5, dtSec)) * 0.35;
          heading = Math.round(computeBearing(prevGpsLat, prevGpsLng, b.lat, b.lng));
          lastGpsLat = b.lat;
          lastGpsLng = b.lng;
          lastMovedAt = now;
        } else if (Number.isFinite(b.heading) && b.heading !== 0) {
          heading = b.heading;
        }
      } else if (isNewGpsMove) {
        const dtSec = Math.max(2, (now - lastMovedAt) / 1000);
        if (movedMeters >= 6) {
          gpsIntervalSec = gpsIntervalSec * 0.65 + Math.min(32, Math.max(4, dtSec)) * 0.35;
        }
        const calcKmh = movedMeters >= 6 ? (movedMeters / dtSec) * 3.6 : (prev.speedKmh || 24);
        const clamped = Math.min(80, Math.max(6, calcKmh));
        spd =
          prev.speedKmh !== null && Number.isFinite(prev.speedKmh) && prev.speedKmh > 0
            ? Math.round(clamped * 0.6 + prev.speedKmh * 0.4)
            : Math.round(clamped);
        if (movedMeters >= 6) {
          heading = Math.round(computeBearing(prevGpsLat, prevGpsLng, b.lat, b.lng));
        }
        lastGpsLat = b.lat;
        lastGpsLng = b.lng;
        lastMovedAt = now;
        lastStopOrder = b.stopOrder || lastStopOrder;
      } else if (b.speedKmh !== null && Number.isFinite(Number(b.speedKmh)) && Number(b.speedKmh) > 0) {
        spd = Math.round(Number(b.speedKmh));
        if (Number.isFinite(b.heading) && b.heading !== 0) heading = b.heading;
      } else if (prev) {
        const stationarySec = (now - lastMovedAt) / 1000;
        const holdWindow = Math.max(26, gpsIntervalSec * 1.45);
        if (stationarySec >= 45) {
          spd = 0;
        } else if (stationarySec > holdWindow && prev.speedKmh !== null && prev.speedKmh > 0) {
          // 장기 신호대기 구간: 26~45초 사이에 속도를 서서히 감속해 표시
          const ratio = Math.max(0, 1 - (stationarySec - holdWindow) / Math.max(8, 45 - holdWindow));
          spd = Math.round(prev.speedKmh * ratio);
        } else {
          spd = prev.speedKmh;
        }
      } else {
        spd = null;
        if (nextStop && haversineMeters(b.lat, b.lng, nextStop.lat, nextStop.lng) > 15) {
          heading = Math.round(computeBearing(b.lat, b.lng, nextStop.lat, nextStop.lng));
        }
      }

      // 렌더링 위치 유지: 새 GPS가 들어와도 1.4km 이내면 절대 점프하지 않고 도로를 따라 부드럽게 이동
      const curLat = prev ? prev.lat : b.lat;
      const curLng = prev ? prev.lng : b.lng;
      const jumpFromRender = prev ? haversineMeters(curLat, curLng, b.lat, b.lng) : 0;
      const shouldTeleport = !prev || jumpFromRender > 1400;
      const renderLat = shouldTeleport ? b.lat : curLat;
      const renderLng = shouldTeleport ? b.lng : curLng;

      // 이미 데드레커닝으로 약간 앞서 있는 상태에서 동일 GPS가 반복되면 뒤로 후진시키지 않음
      let anchorReached = prev ? prev.anchorReached : true;
      let deadReckonDist = prev ? prev.deadReckonDist || 0 : 0;
      if (shouldTeleport) {
        anchorReached = true;
        deadReckonDist = 0;
      } else if (isNewGpsMove) {
        // 새 GPS 좌표가 데드레커닝 위치보다 충분히 다르거나 전방에 있으면 새 목표로 부드럽게 주행
        const dirToTarget = computeBearing(renderLat, renderLng, b.lat, b.lng);
        const headingDelta = Math.abs(angleDiffDeg(heading, dirToTarget));
        if (jumpFromRender > 80 || headingDelta < 105) {
          anchorReached = false;
          deadReckonDist = 0;
        } else {
          // 데드레커닝이 살짝 앞섰지만 실제 버스가 거의 그 지점에 도착한 경우 -> 자연스럽게 정합 대기
          anchorReached = true;
          deadReckonDist = Math.max(0, deadReckonDist - movedMeters);
        }
      }

      // 도로 폴리라인 투영 (OSRM 도로 스냅 경로가 있으면 곡선 도로를 따라 매끄럽게 주행)
      let trackIdx = prev?.trackIdx ?? null;
      let roadDist = prev?.roadDist ?? null;
      let targetRoadDist = prev?.targetRoadDist ?? null;
      let roadDir = prev?.roadDir ?? 1;

      const curProj = this._projectOntoBestTrack(routeId, renderLat, renderLng, {
        preferredTrackIdx: trackIdx,
        hintDist: roadDist,
        headingDeg: heading,
      });
      const tgtProj = this._projectOntoBestTrack(routeId, b.lat, b.lng, {
        preferredTrackIdx: curProj?.trackIdx ?? trackIdx,
        hintDist: curProj?.dist ?? roadDist,
        headingDeg: heading,
      });

      if (curProj && tgtProj && curProj.trackIdx === tgtProj.trackIdx) {
        const sameTrackAsPrev = prev && prev.trackIdx === curProj.trackIdx;
        trackIdx = curProj.trackIdx;
        roadDist = curProj.dist;
        targetRoadDist = tgtProj.dist;
        const deltaRoad = targetRoadDist - roadDist;
        if (!anchorReached && Math.abs(deltaRoad) >= 4) {
          roadDir = deltaRoad >= 0 ? 1 : -1;
        } else if (sameTrackAsPrev && (prev.roadDir === 1 || prev.roadDir === -1)) {
          roadDir = prev.roadDir;
        } else {
          roadDir = curProj.dir || tgtProj.dir || roadDir;
        }
      } else if (curProj && anchorReached) {
        const sameTrackAsPrev = prev && prev.trackIdx === curProj.trackIdx;
        trackIdx = curProj.trackIdx;
        roadDist = curProj.dist;
        targetRoadDist = curProj.dist;
        roadDir = sameTrackAsPrev && (prev.roadDir === 1 || prev.roadDir === -1) ? prev.roadDir : curProj.dir || roadDir;
      } else if (tgtProj) {
        trackIdx = tgtProj.trackIdx;
        roadDist = tgtProj.dist;
        targetRoadDist = tgtProj.dist;
        roadDir = tgtProj.dir || roadDir;
      } else {
        trackIdx = null;
        roadDist = null;
        targetRoadDist = null;
      }

      const status = spd === null ? '실시간 운행' : spd < 3 ? '정차 중' : '실시간 운행';
      const endLabel = stops.length ? `${stops[stops.length - 1].name} 방면` : route.summary || '실시간 운행';
      const estSpeedMs = Math.max(5.5, (spd ?? 28) / 3.6);

      this.vehicles.set(vid, {
        id: vid,
        mode: 'bus',
        routeId: route.id,
        routeNo: b.routeNo || route.routeNo,
        routeName: route.name,
        city: route.city || b.city || 'gyeongsan',
        color: route.color || '#0D9488',
        plateNo: b.plateNo || '실시간 차량',
        lowFloor: Boolean(b.lowFloor),
        direction: roadDir >= 0 ? 1 : -1,
        directionLabel: b.currentStopName ? `${b.currentStopName} 부근` : endLabel,
        dist: roadDist ?? 0,
        lat: renderLat,
        lng: renderLng,
        targetLat: b.lat,
        targetLng: b.lng,
        lastGpsLat,
        lastGpsLng,
        lastMovedAt,
        firstSeenAt,
        lastStopOrder,
        gpsIntervalSec,
        anchorReached,
        deadReckonDist,
        trackIdx,
        roadDist,
        targetRoadDist,
        roadDir,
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

  _tickLiveBus(v, dtSec, nowWall) {
    if (!Number.isFinite(v.targetLat) || !Number.isFinite(v.targetLng)) return;

    const apiAgeSec = Math.max(0, (nowWall - (v.updatedAt || nowWall)) / 1000);
    if (apiAgeSec > 70) {
      v.status = '수신 지연';
      v.speedKmh = null;
      return;
    }

    const tracks = this.routeTrackGeoms.get(v.routeId);
    const track =
      tracks && v.trackIdx !== null && v.trackIdx !== undefined ? tracks[v.trackIdx] : null;
    const intervalSec = Math.max(2.5, v.gpsIntervalSec || 18);
    const stationarySec = Math.max(0, (nowWall - (v.lastMovedAt || nowWall)) / 1000);

    // Phase A: 새로 수신된 GPS 목표 지점까지 실제 버스 속도에 맞춘 매끄러운 주행 (배속 점프 방지)
    if (!v.anchorReached) {
      const straightGap = haversineMeters(v.lat, v.lng, v.targetLat, v.targetLng);
      const canUseRoad =
        Boolean(track) &&
        Number.isFinite(v.roadDist) &&
        Number.isFinite(v.targetRoadDist) &&
        Math.abs(v.targetRoadDist - v.roadDist) <= 950;
      const gapMeters = canUseRoad ? Math.abs(v.targetRoadDist - v.roadDist) : straightGap;

      if (straightGap > 1400) {
        v.lat = v.targetLat;
        v.lng = v.targetLng;
        v.roadDist = v.targetRoadDist;
        v.anchorReached = true;
        v.deadReckonDist = 0;
        return;
      }

      if (gapMeters <= 0.08) {
        v.lat = v.targetLat;
        v.lng = v.targetLng;
        if (canUseRoad) v.roadDist = v.targetRoadDist;
        v.anchorReached = true;
        v.deadReckonDist = 0;
        return;
      }

      // 다음 GPS 갱신 주기(약 15~20초) 안에 실제 버스 속도와 거의 동일하게 수렴 (배속·뒤처짐 모두 방지)
      const busMs =
        v.speedKmh !== null && Number.isFinite(v.speedKmh) && v.speedKmh > 2 ? v.speedKmh / 3.6 : 8.5;
      const paceMs = gapMeters / Math.max(2.0, intervalSec * 0.82);
      const maxGlideMs = Math.min(22.5, Math.max(busMs * 1.35, 13.5)); // 절대 배속 금지 (최대 ~81km/h)
      const minGlideMs = Math.min(maxGlideMs, Math.max(2.8, busMs * 0.85));
      let glideMs = Math.max(minGlideMs, Math.min(maxGlideMs, Math.max(paceMs, busMs * 1.02)));

      // 목표 근접 8m 구간에서는 부드럽게 감속해 떨림 방지
      if (gapMeters < 8) {
        glideMs = Math.max(2.2, glideMs * (gapMeters / 8));
      }

      const step = Math.min(gapMeters, glideMs * dtSec);

      if (canUseRoad) {
        const dir = v.targetRoadDist >= v.roadDist ? 1 : -1;
        v.roadDir = dir;
        v.roadDist += dir * step;
        const sampled = sampleTrackAtDist(track, v.roadDist, dir);
        if (sampled) {
          // 마지막 12m 구간에서는 도로 중심선에서 실제 GPS의 횡방향 오차만 부드럽게 수렴 (속도 2배 튐 방지)
          const remaining = Math.abs(v.targetRoadDist - v.roadDist);
          if (remaining < 12) {
            const tgtOnRoad = sampleTrackAtDist(track, v.targetRoadDist, dir);
            const blend = 1 - remaining / 12;
            const latOff = tgtOnRoad ? v.targetLat - tgtOnRoad.lat : 0;
            const lngOff = tgtOnRoad ? v.targetLng - tgtOnRoad.lng : 0;
            v.lat = sampled.lat + latOff * blend;
            v.lng = sampled.lng + lngOff * blend;
          } else {
            v.lat = sampled.lat;
            v.lng = sampled.lng;
          }
          v.heading = lerpAngleDeg(v.heading, sampled.heading, Math.min(1, dtSec * 4.5));
        }
      } else {
        const bearing = computeBearing(v.lat, v.lng, v.targetLat, v.targetLng);
        const moved = moveLatLngByMeters(v.lat, v.lng, bearing, step);
        v.lat = moved.lat;
        v.lng = moved.lng;
        v.heading = lerpAngleDeg(v.heading, bearing, Math.min(1, dtSec * 4));
      }

      v.deadReckonDist = 0;
      if (gapMeters - step <= 0.08) {
        v.anchorReached = true;
      }
      return;
    }

    // Phase B: GPS 갱신 대기 구간(15~25초)에서 제자리 멈춤 대신 도로를 따라 완만하게 제한 전진(Dead-Reckoning)
    const maxCoastSec = Math.min(26, intervalSec * 1.25);
    if (
      v.speedKmh !== null &&
      Number.isFinite(v.speedKmh) &&
      v.speedKmh >= 6 &&
      stationarySec < maxCoastSec
    ) {
      const busMs = v.speedKmh / 3.6;
      const canUseRoad = Boolean(track) && Number.isFinite(v.roadDist);
      const maxLead = canUseRoad ? Math.min(85, busMs * 8.0) : Math.min(45, busMs * 4.5);
      const curLead = v.deadReckonDist || 0;

      if (curLead < maxLead) {
        const easeOut = Math.max(0.08, 1 - curLead / maxLead);
        const creepMs = Math.min(10.5, busMs * (canUseRoad ? 0.55 : 0.42) * easeOut);
        const step = Math.min(maxLead - curLead, creepMs * dtSec);

        if (canUseRoad) {
          const dir = v.roadDir >= 0 ? 1 : -1;
          const nextRoadDist = Math.max(0, Math.min(track.totalMeters - 0.5, v.roadDist + dir * step));
          const actualStep = Math.abs(nextRoadDist - v.roadDist);
          if (actualStep > 0.05) {
            v.roadDist = nextRoadDist;
            const sampled = sampleTrackAtDist(track, v.roadDist, dir);
            if (sampled) {
              v.lat = sampled.lat;
              v.lng = sampled.lng;
              v.heading = lerpAngleDeg(v.heading, sampled.heading, Math.min(1, dtSec * 3.5));
              v.deadReckonDist = curLead + actualStep;
            }
          }
        } else if (Number.isFinite(v.heading)) {
          const moved = moveLatLngByMeters(v.lat, v.lng, v.heading, step);
          v.lat = moved.lat;
          v.lng = moved.lng;
          v.deadReckonDist = curLead + step;
        }
      }
    }
  }

  tick(nowPerf = performance.now()) {
    const dtSec = Math.min(0.2, Math.max(0.008, (nowPerf - this.lastTickTs) / 1000));
    this.lastTickTs = nowPerf;
    const wallSec = nowPerf / 1000;
    const nowWall = Date.now();

    for (const v of this.vehicles.values()) {
      if (v.isLiveApi) {
        this._tickLiveBus(v, dtSec, nowWall);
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
      v.updatedAt = nowWall;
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
    const allBusRoutes = Array.from(this.routes.values()).filter((r) => r.mode === 'bus');
    // 지하철역 선택 시에는 오직 도시철도/대경선 열차만 표시 (버스 제외)
    const candidates = target.kind === 'subway' ? SUBWAY_LINES : allBusRoutes;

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
