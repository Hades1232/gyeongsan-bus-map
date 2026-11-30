/**
 * 경산·대구 원탭 출발 보드 & 멀티 정류장/지하철 통합 비교 엔진
 * - 가짜 버스 데이터를 일절 생성하지 않으며, 실제 TAGO 정류장 도착정보 + 대구 도시철도 시각표만 결합합니다.
 * - 도보 시간(walkMin) 기반 실시간 여유시간(slackSec) 판정으로 "지금 출발 / 뛰어야 함 / N분 뒤 출발 / 도보 불가"를 계산합니다.
 */

export const COMMUTE_STORAGE_KEY = 'gs_commute_boards_v1';
export const ACTIVE_BOARD_STORAGE_KEY = 'gs_commute_active_board_v1';

export function normalizeRouteToken(val) {
  return String(val || '').replace(/\s+/g, '').trim().toLowerCase();
}

export function baseRouteToken(val) {
  return normalizeRouteToken(val).replace(/\(.*?\)/g, '').trim();
}

export function matchesRouteFilter(routeNo, routeFilter) {
  if (!Array.isArray(routeFilter) || routeFilter.length === 0) return true;
  const norm = normalizeRouteToken(routeNo);
  const base = baseRouteToken(routeNo);
  if (!norm) return false;
  return routeFilter.some((f) => {
    const nf = normalizeRouteToken(f);
    const bf = baseRouteToken(f);
    return nf === norm || (bf && bf === base);
  });
}

export function matchesSubwayDirFilter(directionLabel, dirFilter) {
  const f = String(dirFilter || '').trim();
  if (!f || f === 'all') return true;
  return String(directionLabel || '').includes(f);
}

export function estimateWalkMinutes(distanceMeters) {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) return 1;
  // 도심 보행 속도 약 4.3 km/h (신호 대기 포함 분당 ~72m)
  return Math.max(1, Math.min(20, Math.round(distanceMeters / 72)));
}

export function pickBusBadgeColor(routeNo = '', cityCode = '37100', routeType = '') {
  const no = String(routeNo || '');
  const tp = String(routeType || '');
  if (no.includes('급행') || tp.includes('급행') || tp.includes('좌석')) return '#dc2626';
  if (no.includes('순환') || tp.includes('순환')) return '#d97706';
  if (String(cityCode) === '22') {
    if (/^[가-힣]/.test(no)) return '#059669';
    return '#2563eb';
  }
  if (/^[가-힣]/.test(no)) return '#059669';
  return '#0d9488';
}

export function formatCountdown(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s <= 20) return '곧 도착';
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 10) {
    return r === 0 ? `${m}분` : `${m}분 ${String(r).padStart(2, '0')}초`;
  }
  return `${m}분`;
}

export function formatSlackDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 5 && r >= 10) return `${m}분 ${r}초`;
  return `${m}분`;
}

export function formatClockTime(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * 도착 남은 시간(etaSec)과 도보 시간(walkMin)을 비교해 출발 판정 계산
 * - slackSec < -30        : missed (도보 불가)
 * - -30 <= slackSec <= 45 : rush   (지금 뛰어야 함 / 빠듯함)
 * - 45 < slackSec <= 180  : go     (지금 출발 적기)
 * - slackSec > 180        : wait   (N분 뒤 출발 권장)
 */
export function classifyDeparture(etaSec, walkMin = 3) {
  const safeEta = Math.max(0, Math.round(Number(etaSec) || 0));
  const walkSec = Math.max(0, Math.round((Number(walkMin) || 0) * 60));
  const slackSec = safeEta - walkSec;

  if (slackSec < -30) {
    return {
      status: 'missed',
      catchable: false,
      walkSec,
      slackSec,
      pillText: '도보 불가',
      detailText: `도보 ${Math.round(walkSec / 60)}분 부족`,
    };
  }
  if (slackSec <= 45) {
    return {
      status: 'rush',
      catchable: true,
      walkSec,
      slackSec,
      pillText: '지금 뛰기',
      detailText: slackSec >= 0 ? `여유 ${slackSec}초 · 서둘러 출발` : `도보 대비 ${Math.abs(slackSec)}초 빠듯`,
    };
  }
  if (slackSec <= 180) {
    return {
      status: 'go',
      catchable: true,
      walkSec,
      slackSec,
      pillText: '지금 출발',
      detailText: `지금 출발 시 여유 ${formatSlackDuration(slackSec)}`,
    };
  }
  const waitMin = Math.max(1, Math.floor(slackSec / 60));
  return {
    status: 'wait',
    catchable: true,
    walkSec,
    slackSec,
    pillText: `${waitMin}분 뒤 출발`,
    detailText: `${waitMin}분 후 나가면 탑승 가능`,
  };
}

export function createDefaultBoards() {
  return [
    {
      id: 'board-morning',
      name: '등교·출근',
      subtitle: '경산 → 대구 방면',
      spots: [
        {
          uid: 'spot-yu-bus',
          kind: 'bus',
          name: '영남대앞',
          cityCode: '37100',
          nodeId: '',
          nodeNo: '',
          lat: 35.8351,
          lng: 128.7538,
          walkMin: 4,
          routeFilter: [],
          needsResolve: true,
          preferKeyword: '영남대',
        },
        {
          uid: 'spot-yu-sub',
          kind: 'subway',
          stationName: '영남대',
          name: '영남대역',
          lat: 35.8359,
          lng: 128.7535,
          walkMin: 5,
          lineFilter: [],
          dirFilter: '문양',
        },
      ],
    },
    {
      id: 'board-evening',
      name: '귀가',
      subtitle: '대구 → 경산 방면',
      spots: [
        {
          uid: 'spot-sawol-sub',
          kind: 'subway',
          stationName: '사월',
          name: '사월역',
          lat: 35.8396,
          lng: 128.7160,
          walkMin: 3,
          lineFilter: [],
          dirFilter: '영남대',
        },
        {
          uid: 'spot-sawol-bus',
          kind: 'bus',
          name: '사월역',
          cityCode: '22',
          nodeId: '',
          nodeNo: '',
          lat: 35.8388,
          lng: 128.7160,
          walkMin: 3,
          routeFilter: [],
          needsResolve: true,
          preferKeyword: '사월역',
        },
      ],
    },
  ];
}

export function loadCommuteBoards() {
  try {
    const raw = localStorage.getItem(COMMUTE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((b, idx) => ({
          id: String(b.id || `board-${idx + 1}`),
          name: String(b.name || `보드 ${idx + 1}`),
          subtitle: String(b.subtitle || ''),
          spots: Array.isArray(b.spots)
            ? b.spots.map((s, sIdx) => ({
                ...s,
                uid: String(s.uid || `spot-${idx}-${sIdx}-${Date.now()}`),
                walkMin: Math.max(0, Math.min(30, Number(s.walkMin ?? 3))),
                routeFilter: Array.isArray(s.routeFilter) ? s.routeFilter : [],
                lineFilter: Array.isArray(s.lineFilter) ? s.lineFilter : [],
                dirFilter: String(s.dirFilter || ''),
              }))
            : [],
        }));
      }
    }
  } catch {
    // ignore storage errors
  }
  return createDefaultBoards();
}

export function saveCommuteBoards(boards) {
  try {
    localStorage.setItem(COMMUTE_STORAGE_KEY, JSON.stringify(boards));
  } catch {
    // ignore storage errors
  }
}

export function loadActiveBoardId(boards) {
  try {
    const saved = localStorage.getItem(ACTIVE_BOARD_STORAGE_KEY);
    if (saved && boards.some((b) => b.id === saved)) return saved;
  } catch {
    // ignore
  }
  return boards[0]?.id || null;
}

export function saveActiveBoardId(boardId) {
  try {
    if (boardId) localStorage.setItem(ACTIVE_BOARD_STORAGE_KEY, boardId);
  } catch {
    // ignore
  }
}

/**
 * 활성 보드의 모든 버스 정류장(TAGO 실시간) + 지하철역(시각표 양방향)을
 * 하나의 통합 출발 피드와 최우선 "지금 나가야 해?" 판정으로 계산
 */
export function computeUnifiedDepartures({
  spots = [],
  busStateByUid = new Map(),
  subwayArrivalsByUid = new Map(),
  nowMs = Date.now(),
  sortMode = 'catchable',
  modeFilter = 'all',
  spotFilterUid = 'all',
} = {}) {
  const allEntries = [];
  const observedRoutesBySpot = new Map();

  for (const spot of spots) {
    if (!spot || !spot.uid) continue;

    if (spot.kind === 'bus') {
      const busState = busStateByUid.get(spot.uid);
      const rawItems = Array.isArray(busState?.items) ? busState.items : [];
      const fetchedAt = busState?.fetchedAt || nowMs;
      const elapsedSec = Math.max(0, Math.floor((nowMs - fetchedAt) / 1000));
      const isStale = elapsedSec >= 75;

      const routeSet = new Set();
      for (const item of rawItems) {
        const rNo = String(item.routeNo || '').trim();
        if (rNo) routeSet.add(rNo);
        if (!matchesRouteFilter(rNo, spot.routeFilter)) continue;

        const baseEta = Number(item.arrTimeSec ?? item.baseEtaSec ?? item.etaSec ?? 0);
        const remSec = Math.max(0, baseEta - elapsedSec);
        // 이미 도착 예정 시각이 40초 이상 지난 오래된 항목은 자연 제외
        if (baseEta - elapsedSec < -40) continue;

        const verdict = classifyDeparture(remSec, spot.walkMin);
        const leaveMs = nowMs + Math.max(0, verdict.slackSec) * 1000;
        const arriveMs = nowMs + remSec * 1000;

        allEntries.push({
          entryKey: `bus:${spot.uid}:${item.routeId || rNo}:${baseEta}:${item.arrPrevStops ?? 0}`,
          mode: 'bus',
          spotUid: spot.uid,
          spotName: spot.name,
          nodeId: spot.nodeId || '',
          nodeNo: spot.nodeNo || '',
          cityCode: String(item.cityCode || spot.cityCode || '37100'),
          lat: spot.lat,
          lng: spot.lng,
          walkMin: spot.walkMin,
          routeId: String(item.routeId || ''),
          routeNo: rNo || '버스',
          color: pickBusBadgeColor(rNo, item.cityCode || spot.cityCode, item.routeType),
          directionLabel: item.routeType ? `${item.routeType}버스` : '실시간 버스',
          stopsAway: Number(item.arrPrevStops ?? item.stopsAway ?? 0) || 0,
          lowFloor: Boolean(item.lowFloor),
          isTerminusDeparture: false,
          sourceLabel: 'TAGO 실시간',
          etaSec: remSec,
          leaveAtLabel: formatClockTime(leaveMs),
          arriveAtLabel: formatClockTime(arriveMs),
          verdict,
          isStale,
          elapsedSec,
        });
      }
      observedRoutesBySpot.set(spot.uid, Array.from(routeSet).sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })));
    } else if (spot.kind === 'subway') {
      const subArrs = Array.isArray(subwayArrivalsByUid.get(spot.uid)) ? subwayArrivalsByUid.get(spot.uid) : [];
      for (const a of subArrs) {
        if (Array.isArray(spot.lineFilter) && spot.lineFilter.length > 0 && !spot.lineFilter.includes(a.routeNo)) {
          continue;
        }
        if (!matchesSubwayDirFilter(a.directionLabel, spot.dirFilter)) continue;

        const remSec = Math.max(0, Math.round(Number(a.etaSec) || 0));
        const verdict = classifyDeparture(remSec, spot.walkMin);
        const leaveMs = nowMs + Math.max(0, verdict.slackSec) * 1000;
        const arriveMs = nowMs + remSec * 1000;

        allEntries.push({
          entryKey: `sub:${spot.uid}:${a.vehicleId || a.routeId}:${a.directionLabel}:${remSec}`,
          mode: 'subway',
          spotUid: spot.uid,
          spotName: spot.name,
          stationName: spot.stationName || spot.name.replace(/역$/, ''),
          lat: spot.lat,
          lng: spot.lng,
          walkMin: spot.walkMin,
          routeId: a.routeId,
          routeNo: a.routeNo,
          vehicleId: a.vehicleId || null,
          color: a.color || '#00AA80',
          directionLabel: a.directionLabel,
          stopsAway: Number(a.stopsAway ?? 0) || 0,
          lowFloor: false,
          isTerminusDeparture: Boolean(a.isTerminusDeparture),
          sourceLabel: '시각표 기반',
          etaSec: remSec,
          leaveAtLabel: formatClockTime(leaveMs),
          arriveAtLabel: formatClockTime(arriveMs),
          verdict,
          isStale: false,
          elapsedSec: 0,
        });
      }
    }
  }

  // 같은 보드에 인접한 동일 번호 버스가 중복(도착시간 25초 이내)이면 도보 시간이 더 짧은 항목만 유지
  const deduped = [];
  allEntries.sort((a, b) => a.etaSec - b.etaSec || a.walkMin - b.walkMin);
  for (const item of allEntries) {
    if (item.mode === 'bus') {
      const dup = deduped.find(
        (x) =>
          x.mode === 'bus' &&
          x.spotUid !== item.spotUid &&
          normalizeRouteToken(x.routeNo) === normalizeRouteToken(item.routeNo) &&
          Math.abs(x.etaSec - item.etaSec) <= 25
      );
      if (dup) continue;
    }
    deduped.push(item);
  }

  // 전체 보드 기준 최우선 추천(Hero) 계산
  const catchableAll = deduped.filter((x) => x.verdict.catchable);
  const primary = catchableAll[0] || null;
  let backup = null;
  if (primary) {
    // 1순위: primary와 다른 수단/노선이거나 최소 45초 뒤 오는 다음 탈 수 있는 차
    backup =
      catchableAll.find(
        (x) =>
          x !== primary &&
          (x.routeNo !== primary.routeNo || x.spotUid !== primary.spotUid || x.etaSec - primary.etaSec >= 45)
      ) ||
      catchableAll[1] ||
      null;
  }

  const headwayGapSec = primary && backup ? Math.max(0, backup.etaSec - primary.etaSec) : null;
  const fastestBus = catchableAll.find((x) => x.mode === 'bus') || null;
  const fastestSubway = catchableAll.find((x) => x.mode === 'subway') || null;

  // 피드 필터링
  let filtered = deduped;
  if (modeFilter === 'bus' || modeFilter === 'subway') {
    filtered = filtered.filter((x) => x.mode === modeFilter);
  }
  if (spotFilterUid && spotFilterUid !== 'all') {
    filtered = filtered.filter((x) => x.spotUid === spotFilterUid);
  }

  // 피드 정렬
  const sorted = filtered.slice();
  if (sortMode === 'catchable') {
    sorted.sort((a, b) => {
      if (a.verdict.catchable !== b.verdict.catchable) {
        return a.verdict.catchable ? -1 : 1;
      }
      return a.etaSec - b.etaSec || a.walkMin - b.walkMin;
    });
  } else {
    sorted.sort((a, b) => a.etaSec - b.etaSec || a.walkMin - b.walkMin);
  }

  return {
    items: sorted,
    totalCount: deduped.length,
    catchableCount: catchableAll.length,
    missedCount: deduped.length - catchableAll.length,
    hero: {
      primary,
      backup,
      headwayGapSec,
      fastestBus,
      fastestSubway,
    },
    observedRoutesBySpot,
  };
}
