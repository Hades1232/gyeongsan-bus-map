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
  if (seconds <= 35) return '곧 도착';
  return `${Math.max(1, Math.round(seconds / 60))}분 후`;
}

function buildRouteGeometry(route) {
  const stops = route.stops;
  const segments = [];
  let totalMeters = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const len = Math.max(60, haversineMeters(a.lat, a.lng, b.lat, b.lng));
    segments.push({
      fromIdx: i,
      toIdx: i + 1,
      startDist: totalMeters,
      endDist: totalMeters + len,
      length: len,
      bearingFwd: computeBearing(a.lat, a.lng, b.lat, b.lng),
      bearingRev: computeBearing(b.lat, b.lng, a.lat, a.lng),
    });
    totalMeters += len;
  }
  return { segments, totalMeters };
}

function sampleRoutePoint(route, geom, distMeters, direction) {
  const stops = route.stops;
  const clamped = Math.max(0, Math.min(geom.totalMeters - 0.01, distMeters));
  let seg = geom.segments[geom.segments.length - 1];
  for (let i = 0; i < geom.segments.length; i++) {
    if (clamped >= geom.segments[i].startDist && clamped <= geom.segments[i].endDist) {
      seg = geom.segments[i];
      break;
    }
  }
  const ratio = (clamped - seg.startDist) / seg.length;
  const a = stops[seg.fromIdx];
  const b = stops[seg.toIdx];
  const prevStopIdx = direction === 1 ? seg.fromIdx : seg.toIdx;
  const nextStopIdx = direction === 1 ? seg.toIdx : seg.fromIdx;
  return {
    lat: a.lat + (b.lat - a.lat) * ratio,
    lng: a.lng + (b.lng - a.lng) * ratio,
    heading: direction === 1 ? seg.bearingFwd : seg.bearingRev,
    prevStopIdx,
    nextStopIdx,
    prevStop: stops[prevStopIdx],
    nextStop: stops[nextStopIdx],
    distToNext: direction === 1 ? seg.endDist - clamped : clamped - seg.startDist,
    distFromPrev: direction === 1 ? clamped - seg.startDist : seg.endDist - clamped,
  };
}

export class TransitEngine {
  constructor() {
    this.geometries = new Map();
    this.vehicles = new Map();
    this.liveOverrideRoutes = new Map();
    this.lastTickTs = performance.now();
    this.speedMultiplier = 1.0;

    for (const route of ALL_ROUTES) {
      this.geometries.set(route.id, buildRouteGeometry(route));
    }
    this._seedSimulatedVehicles();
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
    const route = ALL_ROUTES.find((r) => r.id === routeId);
    if (!route || !Array.isArray(apiBuses) || apiBuses.length === 0) return;

    const activeIds = new Set();
    const now = Date.now();

    for (const b of apiBuses) {
      const vid = `live-${routeId}-${b.plateNo || b.id}`;
      activeIds.add(vid);
      const prev = this.vehicles.get(vid);

      let nearestIdx = 0;
      let minD = Infinity;
      route.stops.forEach((s, idx) => {
        const d = haversineMeters(b.lat, b.lng, s.lat, s.lng);
        if (d < minD) {
          minD = d;
          nearestIdx = idx;
        }
      });

      const nextIdx = Math.min(route.stops.length - 1, nearestIdx + 1);
      const nextStop = route.stops[nextIdx];
      const distToNext = haversineMeters(b.lat, b.lng, nextStop.lat, nextStop.lng);
      const spd = Number.isFinite(b.speedKmh) ? b.speedKmh : 0;

      this.vehicles.set(vid, {
        id: vid,
        mode: 'bus',
        routeId: route.id,
        routeNo: b.routeNo || route.routeNo,
        routeName: route.name,
        city: route.city || 'gyeongsan',
        color: route.color,
        plateNo: b.plateNo || '실시간 차량',
        lowFloor: Boolean(b.lowFloor),
        direction: 1,
        directionLabel: `${route.stops[route.stops.length - 1].name} 방면`,
        dist: 0,
        lat: prev ? prev.lat : b.lat,
        lng: prev ? prev.lng : b.lng,
        targetLat: b.lat,
        targetLng: b.lng,
        heading: Number.isFinite(b.heading) ? b.heading : prev?.heading ?? 0,
        speedKmh: spd,
        status: spd < 3 ? '정차 중' : '실시간 운행',
        prevStopIdx: nearestIdx,
        nextStopIdx: nextIdx,
        nextStopName: nextStop?.name || b.currentStopName || '',
        etaSec: Math.max(20, Math.round(distToNext / Math.max(5.5, spd / 3.6))),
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
          const lerp = Math.min(1, dtSec * 2.2);
          v.lat += (v.targetLat - v.lat) * lerp;
          v.lng += (v.targetLng - v.lng) * lerp;
        }
        continue;
      }

      if (this.liveOverrideRoutes.has(v.routeId)) continue;

      const route = ALL_ROUTES.find((r) => r.id === v.routeId);
      const geom = this.geometries.get(v.routeId);
      if (!route || !geom) continue;

      if (v.dwellRemaining > 0) {
        v.dwellRemaining = Math.max(0, v.dwellRemaining - dtSec * this.speedMultiplier);
        v.speedKmh = Math.max(0, v.speedKmh - dtSec * 42);
        v.status = v.mode === 'subway' ? '역 정차' : '정류장 정차';
        continue;
      }

      const before = sampleRoutePoint(route, geom, v.dist, v.direction);
      const near = Math.min(1, Math.min(before.distToNext, before.distFromPrev) / 150);
      const wave = 0.86 + 0.18 * Math.sin(wallSec * 0.35 + v.seedPhase);
      const desired = Math.max(v.mode === 'subway' ? 15 : 10, v.targetCruiseKmh * wave * (0.35 + 0.65 * near));
      v.speedKmh += Math.sign(desired - v.speedKmh) * Math.min(Math.abs(desired - v.speedKmh), 22 * dtSec);

      let nextDist = v.dist + (v.speedKmh / 3.6) * dtSec * 1.75 * this.speedMultiplier * v.direction;
      if (nextDist >= geom.totalMeters) {
        nextDist = geom.totalMeters - 1;
        v.direction = -1;
        v.directionLabel = `${route.stops[0].name} 방면`;
        v.dwellRemaining = 3.2;
        v.speedKmh = 0;
      } else if (nextDist <= 0) {
        nextDist = 1;
        v.direction = 1;
        v.directionLabel = `${route.stops[route.stops.length - 1].name} 방면`;
        v.dwellRemaining = 3.2;
        v.speedKmh = 0;
      }

      v.dist = nextDist;
      const after = sampleRoutePoint(route, geom, v.dist, v.direction);
      if (after.nextStopIdx !== before.nextStopIdx && v.dwellRemaining === 0) {
        v.dwellRemaining = v.mode === 'subway' ? 2.6 : 2.1;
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
    const candidates =
      target.kind === 'subway'
        ? inCoreZone
          ? [...SUBWAY_LINES, ...BUS_ROUTES]
          : SUBWAY_LINES
        : BUS_ROUTES;

    for (const route of candidates) {
      const geom = this.geometries.get(route.id);
      if (!geom) continue;

      let matchedIdx = -1;
      let bestD = Infinity;
      route.stops.forEach((s, idx) => {
        const d = haversineMeters(target.lat, target.lng, s.lat, s.lng);
        if ((s.id === target.id || d < 240) && d < bestD) {
          bestD = d;
          matchedIdx = idx;
        }
      });
      if (matchedIdx === -1) continue;

      let stopDist = 0;
      for (const seg of geom.segments) {
        if (seg.fromIdx === matchedIdx) {
          stopDist = seg.startDist;
          break;
        }
        if (seg.toIdx === matchedIdx) {
          stopDist = seg.endDist;
        }
      }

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
          speedKmh: Math.round(v.speedKmh),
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
