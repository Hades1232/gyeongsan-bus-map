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
    const stops = route.stops || [];
    const hasDir0 = stops.some((s) => s.updown === 0);
    const hasDir1 = stops.some((s) => s.updown === 1);

    const built = rawPaths
      .filter((p) => Array.isArray(p) && p.length >= 2)
      .map((p, idx) => {
        const track = buildSegmentsFromPoints(p);
        if (!track.segments.length) return track;
        const dirStops =
          rawPaths.length === 2 && hasDir0 && hasDir1
            ? stops.filter((s) => s.updown === idx)
            : stops;
        const projected = [];
        for (const st of dirStops) {
          const pr = projectPointOntoTrack(track, st.lat, st.lng, { maxPerpMeters: 95 });
          if (pr) projected.push({ dist: pr.dist, stop: st });
        }
        projected.sort((a, b) => a.dist - b.dist);
        const deduped = [];
        for (const item of projected) {
          if (deduped.length === 0 || item.dist - deduped[deduped.length - 1].dist >= 35) {
            deduped.push(item);
          }
        }
        track.stopDists = deduped;
        return track;
      })
      .filter((t) => t.segments.length > 0);
    if (built.length > 0) {
      this.routeTrackGeoms.set(route.id, built);
    }
  }

  _findNextStopAlongTrack(track, roadDist, roadDir) {
    const list = track?.stopDists;
    if (!Array.isArray(list) || list.length === 0 || !Number.isFinite(roadDist)) return null;
    if (roadDir >= 0) {
      for (let i = 0; i < list.length; i++) {
        const gap = list[i].dist - roadDist;
        if (gap >= 40 && gap <= 2400) {
          return { dist: list[i].dist, stop: list[i].stop, gapMeters: gap };
        }
      }
    } else {
      for (let i = list.length - 1; i >= 0; i--) {
        const gap = roadDist - list[i].dist;
        if (gap >= 40 && gap <= 2400) {
          return { dist: list[i].dist, stop: list[i].stop, gapMeters: gap };
        }
      }
    }
    return null;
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
    const ordered = nextGeom.orderedStops || [];
    const startName = ordered[0]?.stop?.name || route.stops?.[0]?.name || '';
    const endName = ordered[ordered.length - 1]?.stop?.name || route.stops?.[route.stops.length - 1]?.name || '';

    for (const v of this.vehicles.values()) {
      if (v.routeId !== routeId) continue;
      if (v.isLiveApi) {
        // 실시간 버스도 도로 폴리라인이 뒤늦게 로드되면 즉시 도로에 투영하고 다음 정류장 구간 한계 갱신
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
          const tracks = this.routeTrackGeoms.get(routeId);
          const trk = tracks?.[v.trackIdx];
          const ahead = trk ? this._findNextStopAlongTrack(trk, v.roadDist, v.roadDir) : null;
          if (ahead) {
            v.corridorLimitMeters = Math.min(520, Math.max(180, ahead.gapMeters * 0.9));
            v.nextStopRoadDist = ahead.dist;
            v.nextStopName = ahead.stop.name;
          }
        }
        continue;
      }

      const ratio = Math.max(0.01, Math.min(0.99, v.dist / prevTotal));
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
    const nowSec = Date.now() / 1000;

    ALL_ROUTES.forEach((route, rIdx) => {
      const geom = this.geometries.get(route.id);
      const count = route.count || 4;
      const isDaeguBus = route.city === 'daegu';
      const linePrefix =
        route.id === 'subway-1' ? '1' : route.id === 'subway-2' ? '2' : route.id === 'subway-3' ? '3' : 'K';
      const ordered = geom.orderedStops || [];
      const startName = ordered[0]?.stop?.name || route.stops[0].name;
      const endName = ordered[ordered.length - 1]?.stop?.name || route.stops[route.stops.length - 1].name;

      if (route.mode === 'subway') {
        // 양방향(+1, -1) 독립 편성을 균등 배차 간격으로 시계 동기 배치 (어느 역에서나 양방향 열차 표시)
        const perDir = Math.max(4, Math.floor(count / 2));
        const headwaySec = Math.max(180, (route.headwayMin || 5) * 60);
        const phaseShift = (nowSec % headwaySec) / headwaySec;

        for (const direction of [1, -1]) {
          for (let k = 0; k < perDir; k++) {
            const offset = direction === 1 ? phaseShift : (phaseShift + 0.5) % 1;
            const frac = ((k + offset) / perDir) % 1;
            const dist =
              direction === 1
                ? Math.max(1, frac * (geom.totalMeters - 2))
                : Math.max(1, (1 - frac) * (geom.totalMeters - 2));
            const sample = sampleRoutePoint(route, geom, dist, direction);
            const trainNum = 100 + k * 2 + (direction === 1 ? 2 : 1);
            const plateNo = `${linePrefix}${String(trainNum).padStart(3, '0')}열차`;
            const id = `sim-${route.id}-${direction === 1 ? 'up' : 'dn'}-${k + 1}`;

            this.vehicles.set(id, {
              id,
              mode: 'subway',
              routeId: route.id,
              routeNo: route.routeNo,
              routeName: route.name,
              city: 'daegu',
              color: route.color,
              plateNo,
              lowFloor: false,
              direction,
              directionLabel: direction === 1 ? `${endName} 방면` : `${startName} 방면`,
              dist,
              lat: sample.lat,
              lng: sample.lng,
              heading: sample.heading,
              speedKmh: Math.round(route.cruiseKmh * (0.76 + (k % 3) * 0.08)),
              targetCruiseKmh: route.cruiseKmh,
              dwellRemaining: 0,
              dwellStationName: '',
              dwellCooldown: 0,
              status: '운행중',
              prevStopIdx: sample.prevStopIdx,
              nextStopIdx: sample.nextStopIdx,
              nextStopName: sample.nextStop.name,
              etaSec: Math.max(15, Math.round(sample.distToNext / (route.cruiseKmh * 0.72 / 3.6))),
              signalType: '시각표 기반 보간',
              isLiveApi: false,
              seedPhase: rIdx * 1.4 + k * 1.7 + (direction === 1 ? 0 : 3.1),
              updatedAt: Date.now(),
            });
          }
        }
        return;
      }

      for (let i = 0; i < count; i++) {
        const direction = i % 2 === 0 ? 1 : -1;
        const fraction = ((i + 0.25 + (rIdx % 3) * 0.07) / count) % 1;
        const dist = fraction * geom.totalMeters;
        const sample = sampleRoutePoint(route, geom, dist, direction);
        const plateNo = `${isDaeguBus ? '대구70자' : '경북70자'} ${1400 + ((rIdx * 421 + i * 733) % 8400)}`;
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
          lowFloor: i % 3 !== 2,
          direction,
          directionLabel: direction === 1 ? `${endName} 방면` : `${startName} 방면`,
          dist,
          lat: sample.lat,
          lng: sample.lng,
          heading: sample.heading,
          speedKmh: Math.round(route.cruiseKmh * (0.72 + (i % 3) * 0.1)),
          targetCruiseKmh: route.cruiseKmh,
          dwellRemaining: 0,
          dwellStationName: '',
          dwellCooldown: 0,
          status: '운행중',
          prevStopIdx: sample.prevStopIdx,
          nextStopIdx: sample.nextStopIdx,
          nextStopName: sample.nextStop.name,
          etaSec: Math.max(15, Math.round(sample.distToNext / (route.cruiseKmh / 3.6))),
          signalType: 'GNSS 초정밀 (시뮬)',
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
    const defaultEstKmh = route.city === 'daegu' ? 24 : 26;

    for (const b of apiBuses) {
      const vid = `live-${routeId}-${b.plateNo || b.id}`;
      activeIds.add(vid);
      const prev = this.vehicles.get(vid);

      // 정류장 순번(nodeord) 기반 현재/다음 정류장 우선 매칭 (첫 폴링부터 정확한 진행 방향 확보)
      let nearestIdx = 0;
      let matchedByOrder = false;
      const rawOrder = Number(b.stopOrder) || 0;
      if (rawOrder > 0 && stops.length >= 2) {
        const ordIdx = stops.findIndex((s) => Number(s.order) === rawOrder);
        if (ordIdx !== -1) {
          nearestIdx = ordIdx;
          matchedByOrder = true;
        }
      }
      if (!matchedByOrder) {
        let minD = Infinity;
        stops.forEach((s, idx) => {
          const d = haversineMeters(b.lat, b.lng, s.lat, s.lng);
          if (d < minD) {
            minD = d;
            nearestIdx = idx;
          }
        });
      }

      const currStop = stops[nearestIdx] || null;
      let nextIdx = stops.length ? Math.min(stops.length - 1, nearestIdx + 1) : 0;
      // 같은 상/하행 방향(updown) 안에서 다음 순번 정류장 선택
      if (
        currStop &&
        stops[nextIdx] &&
        currStop.updown !== undefined &&
        stops[nextIdx].updown !== undefined &&
        stops[nextIdx].updown !== currStop.updown
      ) {
        nextIdx = nearestIdx;
      }
      const nextStop = stops[nextIdx] || null;
      const distToNext = nextStop ? haversineMeters(b.lat, b.lng, nextStop.lat, nextStop.lng) : 320;

      // 클라이언트 측 영속 GPS 이동 이력 기반 속도·방향각·갱신주기(EMA) 산출
      const prevGpsLat = prev?.lastGpsLat ?? b.lat;
      const prevGpsLng = prev?.lastGpsLng ?? b.lng;
      const firstSeenAt = prev?.firstSeenAt ?? now;
      let lastGpsLat = prevGpsLat;
      let lastGpsLng = prevGpsLng;
      let lastMovedAt = prev?.lastMovedAt ?? now;
      let lastStopOrder = prev?.lastStopOrder ?? rawOrder;
      let gpsIntervalSec = prev?.gpsIntervalSec ?? (b.hasNativeSpeed ? 4 : 18);

      const movedMeters = prev ? haversineMeters(prevGpsLat, prevGpsLng, b.lat, b.lng) : 0;
      const stopChanged = Boolean(prev && rawOrder > 0 && rawOrder !== prev.lastStopOrder);
      const isNewGpsMove = Boolean(prev && (movedMeters >= 6 || stopChanged));

      let spd = prev?.speedKmh ?? defaultEstKmh;
      let speedEstimated = prev ? Boolean(prev.speedEstimated) : true;
      let heading = prev?.heading ?? (Number.isFinite(b.heading) && b.heading !== 0 ? b.heading : 0);

      // 첫 수신 시 nodeord -> 다음 정류장 벡터로 즉시 정확한 진행 방향각 산출
      if (!prev && currStop && nextStop && nextIdx !== nearestIdx) {
        const segLen = haversineMeters(currStop.lat, currStop.lng, nextStop.lat, nextStop.lng);
        if (segLen >= 15) {
          heading = Math.round(computeBearing(currStop.lat, currStop.lng, nextStop.lat, nextStop.lng));
        }
      } else if (!prev && nextStop && distToNext >= 15) {
        heading = Math.round(computeBearing(b.lat, b.lng, nextStop.lat, nextStop.lng));
      }

      if (b.hasNativeSpeed && b.speedKmh !== null && Number.isFinite(Number(b.speedKmh))) {
        // 초정밀 GNSS 네이티브 속도 최우선
        spd = Math.max(0, Math.round(Number(b.speedKmh)));
        speedEstimated = false;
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
        // TAGO/대구 BIS 실제 위치 변화 기반 실측 속도 계산 (클라이언트 영속 EMA)
        const dtSec = Math.max(3, (now - lastMovedAt) / 1000);
        if (movedMeters >= 6) {
          gpsIntervalSec = gpsIntervalSec * 0.6 + Math.min(45, Math.max(6, dtSec)) * 0.4;
        }
        const calcKmh = movedMeters >= 6 ? (movedMeters / dtSec) * 3.6 : (prev?.speedKmh || defaultEstKmh);
        const clamped = Math.min(75, Math.max(8, calcKmh));
        spd =
          prev && !prev.speedEstimated && prev.speedKmh !== null && prev.speedKmh > 0
            ? Math.round(clamped * 0.65 + prev.speedKmh * 0.35)
            : Math.round(clamped);
        speedEstimated = false;
        if (movedMeters >= 6) {
          heading = Math.round(computeBearing(prevGpsLat, prevGpsLng, b.lat, b.lng));
        }
        lastGpsLat = b.lat;
        lastGpsLng = b.lng;
        lastMovedAt = now;
        lastStopOrder = rawOrder || lastStopOrder;
      } else if (prev) {
        // 동일 GPS 반복 구간: TAGO 15~45초 갱신 주기를 고려해 성급히 멈추지 않고, 75초 이상 정지 시 0km/h로 감속
        const stationarySec = (now - lastMovedAt) / 1000;
        const holdWindow = Math.max(38, Math.min(52, gpsIntervalSec * 1.8));
        if (stationarySec >= 75) {
          spd = 0;
          speedEstimated = false;
        } else if (stationarySec > holdWindow && prev.speedKmh !== null && prev.speedKmh > 0) {
          const ratio = Math.max(0, 1 - (stationarySec - holdWindow) / Math.max(12, 75 - holdWindow));
          spd = Math.round(prev.speedKmh * ratio);
        } else {
          spd = prev.speedKmh ?? defaultEstKmh;
        }
      } else {
        // 최초 수신 직후: 속도 미표시/정지 상태 대신 추정 시내 평균속도로 즉시 도로 주행 시작
        spd = defaultEstKmh;
        speedEstimated = true;
      }

      // 렌더링 위치 유지: 1.4km 이내면 순간이동 없이 도로를 따라 부드럽게 연결
      const curLat = prev ? prev.lat : b.lat;
      const curLng = prev ? prev.lng : b.lng;
      const jumpFromRender = prev ? haversineMeters(curLat, curLng, b.lat, b.lng) : 0;
      const shouldTeleport = !prev || jumpFromRender > 1400;
      const renderLat = shouldTeleport ? b.lat : curLat;
      const renderLng = shouldTeleport ? b.lng : curLng;

      // 이미 전진 보간으로 약간 앞서 있을 때 동일/근접 GPS가 오면 후진 금지 → 서행 정합(crawlFactor)
      let anchorReached = prev ? prev.anchorReached : true;
      let deadReckonDist = prev ? prev.deadReckonDist || 0 : 0;
      let crawlFactor = prev ? prev.crawlFactor ?? 1.0 : 1.0;

      if (shouldTeleport) {
        anchorReached = true;
        deadReckonDist = 0;
        crawlFactor = 1.0;
      } else if (isNewGpsMove) {
        const dirToTarget = computeBearing(renderLat, renderLng, b.lat, b.lng);
        const headingDelta = Math.abs(angleDiffDeg(heading, dirToTarget));
        if (jumpFromRender > 160 || headingDelta < 100) {
          // 새 GPS가 현재 렌더링 위치보다 전방에 있음 -> 부드럽게 따라잡고 계속 주행
          anchorReached = false;
          deadReckonDist = 0;
          crawlFactor = 1.0;
        } else {
          // 보간 위치가 실제 버스보다 약간 앞서 있었음(신호대기 등) -> 후진 없이 서행하며 정합
          anchorReached = true;
          deadReckonDist = Math.max(0, deadReckonDist - movedMeters);
          crawlFactor = jumpFromRender > 35 ? 0.25 : 0.6;
        }
      } else if (prev) {
        // 동일 GPS가 지속되면 점진적으로 서행 비율 완화
        const stationarySec = (now - lastMovedAt) / 1000;
        if (stationarySec > 40) {
          crawlFactor = Math.min(crawlFactor, 0.35);
        }
      }

      // 도로 폴리라인 투영 (OSRM 상/하행 곡선 도로 위 정밀 매칭)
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

      // 다음 정류장까지의 도로 구간 거리 계산 (최대 90% 지점까지 멈춤 없이 연속 주행)
      const tracks = this.routeTrackGeoms.get(routeId);
      const activeTrack = tracks && trackIdx !== null ? tracks[trackIdx] : null;
      const aheadStop =
        activeTrack && Number.isFinite(roadDist)
          ? this._findNextStopAlongTrack(activeTrack, roadDist, roadDir)
          : null;
      const corridorLimitMeters = aheadStop
        ? Math.min(520, Math.max(180, aheadStop.gapMeters * 0.9))
        : activeTrack
          ? 280
          : Math.min(160, Math.max(90, distToNext * 0.8));

      const status =
        spd !== null && spd < 3
          ? '정차 중'
          : b.hasNativeSpeed
            ? '초정밀 운행'
            : speedEstimated
              ? '운행중 (추정)'
              : '실시간 운행';
      const endLabel = stops.length ? `${stops[stops.length - 1].name} 방면` : route.summary || '실시간 운행';
      const estSpeedMs = Math.max(4.5, (spd ?? defaultEstKmh) / 3.6);
      const nextStopLabel = aheadStop?.stop?.name || nextStop?.name || b.currentStopName || '-';
      const remToNextMeters = aheadStop?.gapMeters ?? distToNext;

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
        crawlFactor,
        corridorLimitMeters,
        nextStopRoadDist: aheadStop?.dist ?? null,
        trackIdx,
        roadDist,
        targetRoadDist,
        roadDir,
        heading,
        speedKmh: spd,
        speedEstimated,
        status,
        prevStopIdx: nearestIdx,
        nextStopIdx: nextIdx,
        nextStopName: nextStopLabel,
        etaSec: Math.max(15, Math.round(remToNextMeters / estSpeedMs)),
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
    if (apiAgeSec > 75) {
      v.status = '수신 지연';
      v.speedKmh = null;
      return;
    }

    const tracks = this.routeTrackGeoms.get(v.routeId);
    const track =
      tracks && v.trackIdx !== null && v.trackIdx !== undefined ? tracks[v.trackIdx] : null;
    const intervalSec = Math.max(3, v.gpsIntervalSec || 18);
    const stationarySec = Math.max(0, (nowWall - (v.lastMovedAt || nowWall)) / 1000);

    // Phase A: 새 GPS 앵커가 렌더링 위치보다 전방에 있으면 자연스럽게 따라잡고 바로 Phase B로 이어 주행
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

      if (gapMeters <= 0.15) {
        v.lat = v.targetLat;
        v.lng = v.targetLng;
        if (canUseRoad) v.roadDist = v.targetRoadDist;
        v.anchorReached = true;
        v.deadReckonDist = 0;
        return;
      }

      // 지연 체감 줄이되 배속 금지: 실제 버스 속도의 1.15~1.35배 범위 (상한 21 m/s ≈ 75 km/h)
      const busMs =
        v.speedKmh !== null && Number.isFinite(v.speedKmh) && v.speedKmh > 2 ? v.speedKmh / 3.6 : 7.5;
      const paceMs = gapMeters / Math.max(3.5, Math.min(12, intervalSec * 0.6));
      const maxGlideMs = Math.min(21.0, Math.max(busMs * 1.35, 13.0));
      const minGlideMs = Math.min(maxGlideMs, Math.max(3.0, busMs * 0.92));
      const glideMs = Math.max(minGlideMs, Math.min(maxGlideMs, Math.max(paceMs, busMs * 1.1)));
      const step = Math.min(gapMeters, glideMs * dtSec);

      if (canUseRoad) {
        const dir = v.targetRoadDist >= v.roadDist ? 1 : -1;
        v.roadDir = dir;
        v.roadDist += dir * step;
        const sampled = sampleTrackAtDist(track, v.roadDist, dir);
        if (sampled) {
          const remaining = Math.abs(v.targetRoadDist - v.roadDist);
          if (remaining < 10) {
            const tgtOnRoad = sampleTrackAtDist(track, v.targetRoadDist, dir);
            const blend = 1 - remaining / 10;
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
      if (gapMeters - step <= 0.15) {
        v.anchorReached = true;
      }
      return;
    }

    // Phase B: 다음 TAGO 갱신 대기 중에도 10초 만에 멈추지 않고 다음 정류장 직전(90%)까지 도로를 따라 연속 주행
    const maxCoastSec = Math.min(60, Math.max(40, intervalSec * 2.4));
    if (
      v.speedKmh !== null &&
      Number.isFinite(v.speedKmh) &&
      v.speedKmh >= 4 &&
      stationarySec < maxCoastSec
    ) {
      const busMs = v.speedKmh / 3.6;
      const canUseRoad = Boolean(track) && Number.isFinite(v.roadDist);
      const maxLead = Math.max(85, v.corridorLimitMeters || (canUseRoad ? 280 : 130));
      const curLead = v.deadReckonDist || 0;

      if (curLead < maxLead) {
        // 구간의 앞 75%는 일정한 속도로 부드럽게 주행하고, 다음 정류장 직전(마지막 25%)에서만 완만히 감속 대기
        const progress = curLead / maxLead;
        const endTaper = progress > 0.75 ? Math.max(0.14, 1 - (progress - 0.75) / 0.25) : 1.0;
        const crawl = Math.max(0.2, Math.min(1.0, v.crawlFactor ?? 1.0));
        const cruiseMs = Math.min(14.5, busMs * (canUseRoad ? 0.85 : 0.55) * crawl * endTaper);
        const step = Math.min(maxLead - curLead, cruiseMs * dtSec);

        if (canUseRoad) {
          const dir = v.roadDir >= 0 ? 1 : -1;
          const nextRoadDist = Math.max(0, Math.min(track.totalMeters - 0.5, v.roadDist + dir * step));
          const actualStep = Math.abs(nextRoadDist - v.roadDist);
          if (actualStep > 0.02) {
            v.roadDist = nextRoadDist;
            v.dist = nextRoadDist;
            const sampled = sampleTrackAtDist(track, v.roadDist, dir);
            if (sampled) {
              v.lat = sampled.lat;
              v.lng = sampled.lng;
              v.heading = lerpAngleDeg(v.heading, sampled.heading, Math.min(1, dtSec * 3.5));
              v.deadReckonDist = curLead + actualStep;
              if (Number.isFinite(v.nextStopRoadDist)) {
                const remNext = Math.max(0, (v.nextStopRoadDist - v.roadDist) * dir);
                v.etaSec = Math.max(10, Math.round(remNext / Math.max(3.5, busMs)));
              }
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
        v.speedKmh = Math.max(0, v.speedKmh - dtSec * 36);
        v.status = v.mode === 'subway' ? `${v.dwellStationName || ''}역 정차`.trim() : '정류장 정차';
        continue;
      }

      const before = sampleRoutePoint(route, geom, v.dist, v.direction);
      const near = Math.min(1, Math.min(before.distToNext, before.distFromPrev) / 180);
      const wave = 0.9 + 0.12 * Math.sin(wallSec * 0.25 + v.seedPhase);
      const desired = Math.max(v.mode === 'subway' ? 18 : 14, v.targetCruiseKmh * wave * (0.45 + 0.55 * near));
      v.speedKmh += Math.sign(desired - v.speedKmh) * Math.min(Math.abs(desired - v.speedKmh), 22 * dtSec);

      // 실제 1:1 물리 속도 적용 (기존 x1.75 배속 제거)
      let nextDist = v.dist + (v.speedKmh / 3.6) * dtSec * this.speedMultiplier * v.direction;
      const ordered = geom.orderedStops || [];
      const startLabel = ordered[0]?.stop?.name || route.stops[0].name;
      const endLabel = ordered[ordered.length - 1]?.stop?.name || route.stops[route.stops.length - 1].name;

      if (v.mode === 'subway') {
        // 지하철은 상행(+1)·하행(-1) 독립 편성으로 유지해 양방향 배차 간격이 항상 균일하게 유지됨
        if (v.direction === 1 && nextDist >= geom.totalMeters) {
          nextDist = 1;
          v.directionLabel = `${endLabel} 방면`;
          v.dwellRemaining = 14;
          v.dwellStationName = startLabel;
          v.dwellCooldown = 20;
          v.speedKmh = 0;
        } else if (v.direction === -1 && nextDist <= 0) {
          nextDist = Math.max(1, geom.totalMeters - 1);
          v.directionLabel = `${startLabel} 방면`;
          v.dwellRemaining = 14;
          v.dwellStationName = endLabel;
          v.dwellCooldown = 20;
          v.speedKmh = 0;
        }
      } else {
        if (nextDist >= geom.totalMeters) {
          nextDist = geom.totalMeters - 1;
          v.direction = -1;
          v.directionLabel = `${startLabel} 방면`;
          v.dwellRemaining = 4;
          v.dwellCooldown = 10;
          v.speedKmh = 0;
        } else if (nextDist <= 0) {
          nextDist = 1;
          v.direction = 1;
          v.directionLabel = `${endLabel} 방면`;
          v.dwellRemaining = 4;
          v.dwellCooldown = 10;
          v.speedKmh = 0;
        }
      }

      v.dist = nextDist;
      const after = sampleRoutePoint(route, geom, v.dist, v.direction);
      if (after.nextStopIdx !== before.nextStopIdx && v.dwellRemaining === 0 && !(v.dwellCooldown > 0)) {
        v.dwellRemaining = v.mode === 'subway' ? 14 : 3;
        v.dwellStationName = after.prevStop?.name || '';
        v.dwellCooldown = v.mode === 'subway' ? 18 : 8;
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
      v.etaSec = Math.max(12, Math.round(after.distToNext / Math.max(5, (v.targetCruiseKmh * 0.72) / 3.6)));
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
    const active = this.getActiveVehicles();
    const allBusRoutes = Array.from(this.routes.values()).filter((r) => r.mode === 'bus');

    // 1) 지하철역 선택: 양방향(상행 +1, 하행 -1) 모두 보장 + 종점역 출발 방면 표시 + 버스 완전 제외
    if (target.kind === 'subway') {
      const grouped = [];

      for (const route of SUBWAY_LINES) {
        const geom = this.geometries.get(route.id);
        const ordered = geom?.orderedStops || [];
        if (!geom || ordered.length < 2) continue;

        let matchedOrderIdx = -1;
        let bestD = Infinity;
        ordered.forEach((item, idx) => {
          const s = item.stop;
          const d = haversineMeters(target.lat, target.lng, s.lat, s.lng);
          const sameName = s.name && target.name && s.name.replace(/역$/, '') === target.name.replace(/역$/, '');
          if ((sameName || s.id === target.id || d < 320) && d < bestD) {
            bestD = d;
            matchedOrderIdx = idx;
          }
        });
        if (matchedOrderIdx === -1) continue;

        const stopDist = ordered[matchedOrderIdx].dist;
        const startName = ordered[0].stop.name;
        const endName = ordered[ordered.length - 1].stop.name;
        const isStartTerminus = matchedOrderIdx === 0;
        const isEndTerminus = matchedOrderIdx === ordered.length - 1;
        const avgSpeedMs = Math.max(8, (route.cruiseKmh * 0.72) / 3.6);
        const dwellPerStopSec = 14;
        const lineTrains = active.filter((v) => v.routeId === route.id && v.mode === 'subway');

        const buildEntry = (v, rem, stopsAway, dirLabel, isTerminusDeparture = false) => {
          const etaSec = Math.max(15, Math.round(rem / avgSpeedMs + stopsAway * dwellPerStopSec));
          return {
            vehicleId: v.id,
            routeId: route.id,
            routeNo: route.routeNo,
            color: route.color,
            direction: v.direction,
            directionLabel: dirLabel,
            plateNo: v.plateNo,
            speedKmh: v.speedKmh !== null && Number.isFinite(v.speedKmh) ? Math.round(v.speedKmh) : null,
            lowFloor: false,
            stopsAway,
            etaSec,
            mode: 'subway',
            isLiveApi: false,
            isTerminusDeparture,
          };
        };

        // +1 방면 (start -> end, 예: 영남대 방면 / 하양 방면 / 용지 방면 / 경산 방면)
        const plusTrains = lineTrains.filter((v) => v.direction === 1);
        const plusList = [];
        if (isStartTerminus) {
          // 시점역에서는 당역 출발 열차(방금 출발 대기 중이거나 다음 배차 순번)를 표시
          const spacing = geom.totalMeters / Math.max(1, plusTrains.length);
          const sortedByDist = plusTrains.slice().sort((a, b) => a.dist - b.dist);
          if (sortedByDist.length > 0) {
            const first = sortedByDist[0];
            if (first.dist <= 220) {
              plusList.push(buildEntry(first, 0, 0, `${endName} 방면 (당역 출발)`, true));
            } else {
              const lastApproaching = sortedByDist[sortedByDist.length - 1];
              const remNext = Math.max(0, spacing - first.dist);
              plusList.push(buildEntry(lastApproaching, remNext, 0, `${endName} 방면 (당역 출발)`, true));
            }
          }
        } else {
          for (const v of plusTrains) {
            if (v.dist <= stopDist + 80) {
              const rem = Math.max(0, stopDist - v.dist);
              const stopsAway = Math.max(0, matchedOrderIdx - v.prevStopIdx);
              plusList.push(buildEntry(v, rem, stopsAway, `${endName} 방면`));
            }
          }
          // 혹시 방금 지나간 직후 구간이 비면 순환 기준 다음 편성까지 계산해 빈 방향 방지
          if (plusList.length === 0 && plusTrains.length > 0) {
            const furthest = plusTrains.slice().sort((a, b) => b.dist - a.dist)[0];
            const rem = (geom.totalMeters - furthest.dist) + stopDist;
            plusList.push(buildEntry(furthest, rem, matchedOrderIdx + 1, `${endName} 방면`));
          }
        }
        plusList.sort((a, b) => a.etaSec - b.etaSec);

        // -1 방면 (end -> start, 예: 문양 방면 / 설화명곡 방면 / 칠곡경대병원 방면 / 구미 방면)
        const minusTrains = lineTrains.filter((v) => v.direction === -1);
        const minusList = [];
        if (isEndTerminus) {
          const spacing = geom.totalMeters / Math.max(1, minusTrains.length);
          const sortedFromEnd = minusTrains.slice().sort((a, b) => b.dist - a.dist);
          if (sortedFromEnd.length > 0) {
            const first = sortedFromEnd[0];
            if (geom.totalMeters - first.dist <= 220) {
              minusList.push(buildEntry(first, 0, 0, `${startName} 방면 (당역 출발)`, true));
            } else {
              const lastApproaching = sortedFromEnd[sortedFromEnd.length - 1];
              const remNext = Math.max(0, spacing - (geom.totalMeters - first.dist));
              minusList.push(buildEntry(lastApproaching, remNext, 0, `${startName} 방면 (당역 출발)`, true));
            }
          }
        } else {
          for (const v of minusTrains) {
            if (v.dist >= stopDist - 80) {
              const rem = Math.max(0, v.dist - stopDist);
              const stopsAway = Math.max(0, v.prevStopIdx - matchedOrderIdx);
              minusList.push(buildEntry(v, rem, stopsAway, `${startName} 방면`));
            }
          }
          if (minusList.length === 0 && minusTrains.length > 0) {
            const furthest = minusTrains.slice().sort((a, b) => a.dist - b.dist)[0];
            const rem = furthest.dist + (geom.totalMeters - stopDist);
            const remStops = (ordered.length - 1 - matchedOrderIdx) + 1;
            minusList.push(buildEntry(furthest, rem, remStops, `${startName} 방면`));
          }
        }
        minusList.sort((a, b) => a.etaSec - b.etaSec);

        // 각 방면별 최대 2편씩 확보 (한쪽 방면이 다른 방면을 밀어내지 않도록 균형 유지)
        grouped.push({
          firstPair: [plusList[0], minusList[0]].filter(Boolean).sort((a, b) => a.etaSec - b.etaSec),
          secondPair: [plusList[1], minusList[1]].filter(Boolean).sort((a, b) => a.etaSec - b.etaSec),
        });
      }

      // 1순위: 각 호선·양방향 최단 열차 먼저 배치 -> 2순위: 각 호선·양방향 차순위 열차 배치
      const primaries = grouped.flatMap((g) => g.firstPair).sort((a, b) => a.etaSec - b.etaSec);
      const secondaries = grouped.flatMap((g) => g.secondPair).sort((a, b) => a.etaSec - b.etaSec);
      return [...primaries, ...secondaries];
    }

    // 2) 데모 버스 정류장 도착 목록
    const out = [];
    for (const route of allBusRoutes) {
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
