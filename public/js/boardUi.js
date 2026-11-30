import { SUBWAY_LINES } from './data.js';
import {
  computeUnifiedDepartures,
  estimateWalkMinutes,
  formatClockTime,
  formatCountdown,
  loadActiveBoardId,
  loadCommuteBoards,
  saveActiveBoardId,
  saveCommuteBoards,
} from './commuteBoard.js';
import { haversineMeters } from './transitEngine.js';

const BOARD_POLL_MS = 25_000;
const QUICK_STOP_QUERIES = ['영남대', '임당', '정평', '사월역', '신매', '경산시장', '경산역', '압량', '하양', '동대구역', '반월당'];

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getDirectionsForStation(stationName) {
  const dirs = [];
  const seen = new Set();
  const clean = String(stationName || '').replace(/역$/, '').trim();
  for (const line of SUBWAY_LINES) {
    if (!line.stops.some((s) => s.name === clean)) continue;
    const first = line.stops[0]?.name;
    const last = line.stops[line.stops.length - 1]?.name;
    for (const endName of [last, first]) {
      if (endName && !seen.has(endName)) {
        seen.add(endName);
        dirs.push({ label: `${endName} 방면`, token: endName, lineNo: line.routeNo, color: line.color });
      }
    }
  }
  return dirs;
}

export function createBoardController({
  getTransitEngine,
  getSubwayStations,
  hasAnyDataKey,
  buildApiHeaders,
  showToast,
  onJumpToMap,
  onOpenSettings,
  onQuotaDetected,
  onLiveSuccess,
}) {
  const boards = loadCommuteBoards();
  let activeBoardId = loadActiveBoardId(boards);

  // Per-spot live TAGO bus arrivals: spot.uid -> { loading, items, fetchedAt, live, error, quotaExceeded }
  const busStateByUid = new Map();
  let observedRoutesBySpot = new Map();
  let expandedFilterSpotUid = null;
  let sortMode = 'catchable'; // 'catchable' | 'arrival'
  let modeFilter = 'all'; // 'all' | 'bus' | 'subway'
  let spotFilterUid = 'all';
  let active = true;
  let pollTimer = null;
  let pollInFlight = false;
  let lastPollAt = 0;
  let boardQuotaExceeded = false;

  // Add Spot Modal State
  let addModalTab = 'bus'; // 'bus' | 'subway' | 'nearby'
  let addModalWalkMin = 4;
  let addSearchTimer = null;
  let lastModalBusResults = [];
  let lastModalNearbyResults = [];
  let editingBoardMode = 'edit'; // 'edit' | 'create'

  const dom = {
    refreshBtn: document.getElementById('board-refresh-btn'),
    profileTabs: document.getElementById('board-profile-tabs'),
    editBoardBtn: document.getElementById('board-edit-btn'),
    newBoardBtn: document.getElementById('board-new-btn'),
    notice: document.getElementById('board-notice'),

    heroCard: document.getElementById('board-hero'),
    heroStatusChip: document.getElementById('hero-status-chip'),
    heroClock: document.getElementById('hero-clock'),
    heroHeadline: document.getElementById('hero-headline'),
    heroSubline: document.getElementById('hero-subline'),
    heroPrimarySlot: document.getElementById('hero-primary-slot'),
    heroCompareRow: document.getElementById('hero-compare-row'),
    heroBackupRow: document.getElementById('hero-backup-row'),

    spotsCount: document.getElementById('board-spots-count'),
    spotsList: document.getElementById('board-spots-list'),
    nearbyBtn: document.getElementById('board-nearby-btn'),
    addSpotBtn: document.getElementById('board-add-spot-btn'),

    freshness: document.getElementById('board-freshness'),
    sortCatchableBtn: document.getElementById('sort-catchable-btn'),
    sortArrivalBtn: document.getElementById('sort-arrival-btn'),
    filterChips: document.getElementById('board-filter-chips'),
    feedList: document.getElementById('board-feed-list'),

    addModal: document.getElementById('add-spot-modal'),
    closeAddModalBtn: document.getElementById('close-add-spot-btn'),
    spotSearchBar: document.getElementById('spot-search-bar'),
    spotSearchInput: document.getElementById('spot-search-input'),
    spotSearchGoBtn: document.getElementById('spot-search-go-btn'),
    modalWalkChips: document.getElementById('modal-walk-chips'),
    spotSearchResults: document.getElementById('spot-search-results'),

    boardEditModal: document.getElementById('board-edit-modal'),
    boardEditTitle: document.getElementById('board-edit-title'),
    closeBoardEditBtn: document.getElementById('close-board-edit-btn'),
    cancelBoardEditBtn: document.getElementById('cancel-board-edit-btn'),
    deleteBoardBtn: document.getElementById('delete-board-btn'),
    boardEditForm: document.getElementById('board-edit-form'),
    inputBoardName: document.getElementById('input-board-name'),
    inputBoardSub: document.getElementById('input-board-sub'),
  };

  function getActiveBoard() {
    return boards.find((b) => b.id === activeBoardId) || boards[0] || null;
  }

  function persist() {
    saveCommuteBoards(boards);
    saveActiveBoardId(activeBoardId);
  }

  /* ==================== Live TAGO Resolution & Polling ==================== */

  async function resolveStarterBusSpots(board) {
    if (!board || !hasAnyDataKey()) return;
    const unresolved = board.spots.filter((s) => s.kind === 'bus' && !s.nodeId && s.needsResolve);
    if (unresolved.length === 0) return;

    const headers = buildApiHeaders();
    let changed = false;

    await Promise.allSettled(
      unresolved.map(async (spot) => {
        try {
          const qs = new URLSearchParams({
            lat: String(spot.lat),
            lng: String(spot.lng),
          });
          const res = await fetch(`/api/buses/nearby-stops?${qs.toString()}`, { headers });
          if (!res.ok) return;
          const json = await res.json();
          if (json.quotaExceeded) {
            boardQuotaExceeded = true;
            onQuotaDetected?.();
            return;
          }
          const stops = Array.isArray(json.stops) ? json.stops : [];
          if (stops.length === 0) return;

          // 같은 시/도 코드 + 키워드 우선, 없으면 최단거리 실정류장 자동 매칭
          const scored = stops
            .map((st) => {
              const dist = haversineMeters(spot.lat, spot.lng, st.lat, st.lng);
              const cityBonus = String(st.cityCode) === String(spot.cityCode) ? -120 : 0;
              const kwBonus =
                spot.preferKeyword && String(st.name || '').includes(spot.preferKeyword) ? -180 : 0;
              return { st, score: dist + cityBonus + kwBonus, dist };
            })
            .sort((a, b) => a.score - b.score);

          const best = scored[0]?.st;
          if (best && best.id) {
            spot.nodeId = best.id;
            spot.nodeNo = best.nodeNo || '';
            spot.name = best.name || spot.name;
            spot.cityCode = String(best.cityCode || spot.cityCode || '37100');
            spot.lat = best.lat;
            spot.lng = best.lng;
            spot.needsResolve = false;
            changed = true;
          }
        } catch {
          // ignore
        }
      })
    );

    if (changed) persist();
  }

  async function pollActiveBoard({ force = false } = {}) {
    const board = getActiveBoard();
    if (!board) return;
    if (!active && !force) return;
    if (document.hidden && !force) return;
    if (pollInFlight) return;
    if (!hasAnyDataKey()) {
      renderAll();
      return;
    }

    pollInFlight = true;
    dom.refreshBtn?.classList.add('is-spinning');

    try {
      await resolveStarterBusSpots(board);

      const busSpots = board.spots.filter((s) => s.kind === 'bus' && s.nodeId);
      if (busSpots.length === 0) {
        renderAll();
        return;
      }

      for (const s of busSpots) {
        if (!busStateByUid.has(s.uid)) {
          busStateByUid.set(s.uid, { loading: true, items: [], fetchedAt: Date.now(), live: false });
        }
      }
      renderAll();

      const headers = buildApiHeaders();
      let anyQuota = false;
      let anyOk = false;

      await Promise.allSettled(
        busSpots.map(async (spot) => {
          try {
            const qs = new URLSearchParams({
              cityCode: spot.cityCode || '37100',
              nodeId: spot.nodeId,
            });
            const res = await fetch(`/api/buses/arrivals?${qs.toString()}`, { headers });
            if (!res.ok) {
              const prev = busStateByUid.get(spot.uid);
              busStateByUid.set(spot.uid, {
                loading: false,
                items: prev?.items || [],
                fetchedAt: prev?.fetchedAt || Date.now(),
                live: false,
                error: `HTTP ${res.status}`,
                quotaExceeded: false,
              });
              return;
            }
            const json = await res.json();
            const isQuota = Boolean(
              json.quotaExceeded ||
                json.source === 'QUOTA_EXCEEDED' ||
                /LIMITED_NUMBER|QUOTA|429/i.test(String(json.error || ''))
            );
            if (isQuota) {
              anyQuota = true;
              busStateByUid.set(spot.uid, {
                loading: false,
                items: [],
                fetchedAt: Date.now(),
                live: false,
                error: json.error || 'QUOTA_EXCEEDED',
                quotaExceeded: true,
              });
              return;
            }
            if (json.live) anyOk = true;
            busStateByUid.set(spot.uid, {
              loading: false,
              items: Array.isArray(json.arrivals) ? json.arrivals : [],
              fetchedAt: Date.now(),
              live: Boolean(json.live),
              error: json.error || null,
              quotaExceeded: false,
            });
          } catch (err) {
            const prev = busStateByUid.get(spot.uid);
            busStateByUid.set(spot.uid, {
              loading: false,
              items: prev?.items || [],
              fetchedAt: prev?.fetchedAt || Date.now(),
              live: false,
              error: err.message || '네트워크 오류',
              quotaExceeded: false,
            });
          }
        })
      );

      lastPollAt = Date.now();
      if (anyQuota) {
        boardQuotaExceeded = true;
        onQuotaDetected?.();
      } else if (anyOk) {
        boardQuotaExceeded = false;
        onLiveSuccess?.();
      }
    } finally {
      pollInFlight = false;
      dom.refreshBtn?.classList.remove('is-spinning');
      renderAll();
    }
  }

  function startPolling({ immediate = true } = {}) {
    clearInterval(pollTimer);
    pollTimer = null;
    if (!active || document.hidden) return;
    if (immediate) pollActiveBoard({ force: false });
    pollTimer = setInterval(() => {
      if (active && !document.hidden) pollActiveBoard({ force: false });
    }, BOARD_POLL_MS);
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  /* ==================== Compute & Render ==================== */

  function collectSubwayArrivalsByUid(board) {
    const map = new Map();
    const engine = getTransitEngine();
    const stations = getSubwayStations();
    if (!engine || !board) return map;

    for (const spot of board.spots) {
      if (spot.kind !== 'subway') continue;
      const cleanName = String(spot.stationName || spot.name || '').replace(/역$/, '').trim();
      const station = stations.find((st) => st.name === cleanName);
      if (station) {
        map.set(spot.uid, engine.getArrivalsForTarget(station));
      } else {
        map.set(spot.uid, []);
      }
    }
    return map;
  }

  function renderProfileTabs() {
    dom.profileTabs.innerHTML = boards
      .map(
        (b) => `
          <button
            type="button"
            class="profile-tab ${b.id === activeBoardId ? 'is-active' : ''}"
            role="tab"
            aria-selected="${b.id === activeBoardId ? 'true' : 'false'}"
            data-board-id="${escapeHtml(b.id)}"
          >${escapeHtml(b.name)}</button>
        `
      )
      .join('');
  }

  function renderNotice(board) {
    const hasBusSpots = board?.spots?.some((s) => s.kind === 'bus');
    if (!hasAnyDataKey() && hasBusSpots) {
      dom.notice.classList.remove('hidden');
      dom.notice.innerHTML = `
        <span><strong>공공 API 키 미연동</strong> — 지하철은 바로 볼 수 있고, 버스 실시간 도착을 보려면 TAGO 키를 설정하세요.</span>
        <button type="button" class="board-notice-btn" data-open-settings="1">API 설정</button>
      `;
      return;
    }
    if (boardQuotaExceeded && hasBusSpots) {
      dom.notice.classList.remove('hidden');
      dom.notice.innerHTML = `
        <span><strong>공공 API 일일 한도(1,000건) 초과</strong> — 공공데이터포털에서 무료 <strong>운영계정(일 100만 건)</strong>으로 전환하면 해결됩니다. 지하철은 계속 정상 표시됩니다.</span>
        <button type="button" class="board-notice-btn" data-open-settings="1">안내·설정</button>
      `;
      return;
    }
    dom.notice.classList.add('hidden');
  }

  function renderHero(board, computed, nowMs) {
    const { hero, missedCount } = computed;
    const primary = hero.primary;
    dom.heroClock.textContent = formatClockTime(nowMs);

    dom.heroCard.classList.remove('is-go', 'is-rush', 'is-wait', 'is-neutral');

    if (!board || board.spots.length === 0) {
      dom.heroCard.classList.add('is-neutral');
      dom.heroStatusChip.textContent = '보드 비어 있음';
      dom.heroHeadline.textContent = '자주 타는 정류장·역을 추가하세요';
      dom.heroSubline.textContent = '여러 버스 정류장과 지하철역을 넣어두면 도보 시간 기준으로 제일 빠른 차를 바로 알려드립니다.';
      dom.heroPrimarySlot.innerHTML = '';
      dom.heroCompareRow.classList.add('hidden');
      dom.heroBackupRow.classList.add('hidden');
      return;
    }

    if (!primary) {
      const anyLoading = board.spots.some((s) => s.kind === 'bus' && busStateByUid.get(s.uid)?.loading);
      dom.heroCard.classList.add('is-neutral');
      if (anyLoading) {
        dom.heroStatusChip.textContent = '조회 중';
        dom.heroHeadline.textContent = '실시간 도착정보를 확인하는 중...';
        dom.heroSubline.textContent = '등록된 정류장과 지하철역 데이터를 합치고 있습니다.';
      } else if (missedCount > 0) {
        dom.heroStatusChip.textContent = '도보 시간 초과';
        dom.heroHeadline.textContent = '지금 도보로 탈 수 있는 차가 없어요';
        dom.heroSubline.textContent = '현재 접근 중인 차량이 모두 도보 시간보다 가까이 있습니다. 다음 배차를 기다려 주세요.';
      } else if (boardQuotaExceeded) {
        dom.heroStatusChip.textContent = 'API 한도 초과';
        dom.heroHeadline.textContent = '버스 API 일일 한도를 초과했습니다';
        dom.heroSubline.textContent = '상단 설정에서 운영계정 전환 안내를 확인하거나 지하철역을 추가해 보세요.';
      } else {
        dom.heroStatusChip.textContent = '운행 대기';
        dom.heroHeadline.textContent = '현재 도착 예정 차량이 없습니다';
        dom.heroSubline.textContent = '운행 종료 시간대이거나 정류장 노선 필터에 해당하는 버스가 아직 없습니다.';
      }
      dom.heroPrimarySlot.innerHTML = '';
      dom.heroCompareRow.classList.add('hidden');
      dom.heroBackupRow.classList.add('hidden');
      return;
    }

    const v = primary.verdict;
    const toneClass = v.status === 'go' ? 'is-go' : v.status === 'rush' ? 'is-rush' : 'is-wait';
    dom.heroCard.classList.add(toneClass);

    if (v.status === 'go') {
      dom.heroStatusChip.textContent = '지금 출발 적기';
      dom.heroHeadline.textContent = '지금 나가면 딱 맞아요';
      dom.heroSubline.textContent = `${primary.spotName}(도보 ${primary.walkMin}분) · ${primary.arriveAtLabel} 도착 예정`;
    } else if (v.status === 'rush') {
      dom.heroStatusChip.textContent = '서둘러 출발';
      dom.heroHeadline.textContent = '지금 바로 나가야 탈 수 있어요';
      dom.heroSubline.textContent = `${primary.spotName}(도보 ${primary.walkMin}분) 기준 빠듯함 · ${primary.arriveAtLabel} 도착 예정`;
    } else {
      const waitMin = Math.max(1, Math.floor(v.slackSec / 60));
      dom.heroStatusChip.textContent = `${primary.leaveAtLabel} 출발 권장`;
      dom.heroHeadline.textContent = `${waitMin}분 뒤 출발하면 돼요`;
      dom.heroSubline.textContent = `${primary.spotName}(도보 ${primary.walkMin}분) · 지금 나가면 약 ${waitMin}분 대기`;
    }

    const stopsText = primary.isTerminusDeparture
      ? '당역 출발 대기'
      : primary.stopsAway === 0
        ? '곧 진입'
        : primary.stopsAway === 1
          ? '전 정류장 출발'
          : `${primary.stopsAway}정거장 전`;

    dom.heroPrimarySlot.innerHTML = `
      <div class="hero-pick" data-jump-entry="${escapeHtml(primary.entryKey)}" role="button" tabindex="0" title="지도에서 위치 보기">
        <div class="hero-pick-left">
          <span class="hero-route-badge" style="background:${primary.color}">${escapeHtml(primary.routeNo)}</span>
          <div class="hero-pick-meta">
            <div class="hero-pick-title">${escapeHtml(primary.spotName)} · ${escapeHtml(primary.directionLabel)}</div>
            <div class="hero-pick-sub">도보 ${primary.walkMin}분 · ${stopsText}${primary.lowFloor ? ' · 저상' : ''} · ${escapeHtml(primary.sourceLabel)}</div>
          </div>
        </div>
        <div class="hero-pick-right">
          <div class="hero-eta">${formatCountdown(primary.etaSec)}</div>
          <div class="hero-slack">${escapeHtml(v.detailText)}</div>
        </div>
      </div>
    `;

    // 버스 vs 지하철 동시 등록 시 빠른 수단 비교 바 표시
    if (hero.fastestBus && hero.fastestSubway) {
      const busWins = hero.fastestBus.etaSec <= hero.fastestSubway.etaSec;
      dom.heroCompareRow.classList.remove('hidden');
      dom.heroCompareRow.innerHTML = `
        <div class="compare-pill ${busWins ? 'is-winner' : ''}">
          <span class="compare-label">
            <span>버스 최단</span>
            <span>${busWins ? '더 빠름' : `+${Math.max(1, Math.round((hero.fastestBus.etaSec - hero.fastestSubway.etaSec) / 60))}분`}</span>
          </span>
          <span class="compare-val">${escapeHtml(hero.fastestBus.routeNo)}번 · ${formatCountdown(hero.fastestBus.etaSec)}</span>
        </div>
        <div class="compare-pill ${!busWins ? 'is-winner' : ''}">
          <span class="compare-label">
            <span>지하철 최단</span>
            <span>${!busWins ? '더 빠름' : `+${Math.max(1, Math.round((hero.fastestSubway.etaSec - hero.fastestBus.etaSec) / 60))}분`}</span>
          </span>
          <span class="compare-val">${escapeHtml(hero.fastestSubway.routeNo)} · ${formatCountdown(hero.fastestSubway.etaSec)}</span>
        </div>
      `;
    } else {
      dom.heroCompareRow.classList.add('hidden');
    }

    // 놓치면 다음 차 안내
    if (hero.backup) {
      const bk = hero.backup;
      const gapMin = hero.headwayGapSec !== null ? Math.round(hero.headwayGapSec / 60) : 0;
      dom.heroBackupRow.classList.remove('hidden');
      dom.heroBackupRow.innerHTML = `
        <span>놓치면 다음 · <strong>${escapeHtml(bk.routeNo)}${bk.mode === 'bus' ? '번' : ''}</strong> (${escapeHtml(bk.spotName)}) · ${formatCountdown(bk.etaSec)}</span>
        ${gapMin >= 10 ? `<span class="hero-gap-warn">+${gapMin}분 공백</span>` : ''}
      `;
    } else {
      dom.heroBackupRow.classList.add('hidden');
    }
  }

  function renderSpots(board, nowMs) {
    if (!board) return;
    dom.spotsCount.textContent = String(board.spots.length);

    if (board.spots.length === 0) {
      dom.spotsList.innerHTML = `
        <div class="feed-empty">
          아직 등록된 정류장이나 지하철역이 없습니다.<br />
          위 <strong>+ 정류장·역 추가</strong> 또는 <strong>내 주변</strong> 버튼으로 자주 타는 곳을 넣어 보세요.
        </div>
      `;
      return;
    }

    dom.spotsList.innerHTML = board.spots
      .map((spot) => {
        const isBus = spot.kind === 'bus';
        const isDaegu = String(spot.cityCode) === '22';
        const tagClass = !isBus ? 'is-sub' : isDaegu ? 'is-dg' : 'is-gs';
        const tagText = !isBus ? '지하철' : isDaegu ? '대구' : '경산';
        const filterOpen = expandedFilterSpotUid === spot.uid;

        let statusHtml = '';
        let filterSummary = '';

        if (isBus) {
          const st = busStateByUid.get(spot.uid);
          if (!hasAnyDataKey()) {
            statusHtml = `<span class="spot-meta-status is-err">API 키 필요</span>`;
          } else if (!spot.nodeId) {
            statusHtml = `<span class="spot-meta-status">${boardQuotaExceeded ? '한도 초과로 매칭 대기' : '정류장 매칭 중...'}</span>`;
          } else if (st?.loading) {
            statusHtml = `<span class="spot-meta-status">도착정보 불러오는 중...</span>`;
          } else if (st?.quotaExceeded) {
            statusHtml = `<span class="spot-meta-status is-err">일일 한도 초과</span>`;
          } else if (st?.error && !st.live) {
            statusHtml = `<span class="spot-meta-status is-err">조회 지연</span>`;
          } else {
            const cnt = st?.items?.length || 0;
            const ageSec = st?.fetchedAt ? Math.max(0, Math.floor((nowMs - st.fetchedAt) / 1000)) : 0;
            statusHtml = `<span class="spot-meta-status">${cnt > 0 ? `도착 ${cnt}건` : '도착 예정 없음'} · ${ageSec < 5 ? '방금' : `${ageSec}초 전`}</span>`;
          }
          filterSummary =
            spot.routeFilter?.length > 0 ? `노선 필터: ${spot.routeFilter.join(', ')}` : '전체 노선';
        } else {
          statusHtml = `<span class="spot-meta-status">시각표 양방향</span>`;
          filterSummary = spot.dirFilter ? `${spot.dirFilter} 방면만` : '양방향 모두';
        }

        let filterBoxHtml = '';
        if (filterOpen) {
          if (isBus) {
            const observed = observedRoutesBySpot.get(spot.uid) || [];
            const mergedRoutes = Array.from(new Set([...(spot.routeFilter || []), ...observed]));
            filterBoxHtml = `
              <div class="spot-filter-box">
                <button type="button" class="filter-opt-chip ${!spot.routeFilter?.length ? 'is-selected' : ''}" data-spot-clear-filter="${escapeHtml(spot.uid)}">전체 노선</button>
                ${mergedRoutes
                  .map((rNo) => {
                    const sel = (spot.routeFilter || []).includes(rNo);
                    return `<button type="button" class="filter-opt-chip ${sel ? 'is-selected' : ''}" data-spot-toggle-route="${escapeHtml(spot.uid)}" data-route-no="${escapeHtml(rNo)}">${escapeHtml(rNo)}번</button>`;
                  })
                  .join('')}
                ${
                  mergedRoutes.length === 0
                    ? `<span style="font-size:11.5px;color:#64748b">현재 도착 예정 버스가 잡히면 여기서 노선별 필터를 고를 수 있습니다</span>`
                    : ''
                }
              </div>
            `;
          } else {
            const dirs = getDirectionsForStation(spot.stationName || spot.name);
            filterBoxHtml = `
              <div class="spot-filter-box">
                <button type="button" class="filter-opt-chip ${!spot.dirFilter ? 'is-selected' : ''}" data-spot-set-dir="${escapeHtml(spot.uid)}" data-dir-token="">양방향 모두</button>
                ${dirs
                  .map((d) => {
                    const sel = spot.dirFilter === d.token;
                    return `<button type="button" class="filter-opt-chip ${sel ? 'is-selected' : ''}" data-spot-set-dir="${escapeHtml(spot.uid)}" data-dir-token="${escapeHtml(d.token)}">${escapeHtml(d.label)}</button>`;
                  })
                  .join('')}
              </div>
            `;
          }
        }

        return `
          <div class="spot-card">
            <div class="spot-card-top">
              <div class="spot-card-info">
                <div class="spot-name-row">
                  <span class="spot-kind-tag ${tagClass}">${tagText}</span>
                  <span class="spot-name">${escapeHtml(spot.name)}</span>
                  ${spot.nodeNo ? `<span class="spot-nodeno">${escapeHtml(spot.nodeNo)}</span>` : ''}
                </div>
                <div class="spot-meta-line">
                  ${statusHtml}
                  <span>·</span>
                  <span>${escapeHtml(filterSummary)}</span>
                </div>
              </div>
              <div class="spot-card-controls">
                <div class="walk-stepper" aria-label="도보 시간 조절">
                  <button type="button" class="walk-step-btn" data-walk-delta="-1" data-spot-uid="${escapeHtml(spot.uid)}" aria-label="도보 1분 감소">−</button>
                  <span class="walk-step-val">도보 ${spot.walkMin}분</span>
                  <button type="button" class="walk-step-btn" data-walk-delta="1" data-spot-uid="${escapeHtml(spot.uid)}" aria-label="도보 1분 증가">+</button>
                </div>
                <button type="button" class="spot-mini-btn ${filterOpen ? 'is-active' : ''}" data-toggle-filter="${escapeHtml(spot.uid)}">${isBus ? '노선' : '방면'}</button>
                <button type="button" class="spot-mini-btn" data-spot-map="${escapeHtml(spot.uid)}">지도</button>
                <button type="button" class="spot-mini-btn is-del" data-spot-del="${escapeHtml(spot.uid)}" aria-label="${escapeHtml(spot.name)} 삭제">✕</button>
              </div>
            </div>
            ${filterBoxHtml}
          </div>
        `;
      })
      .join('');
  }

  function renderFilterChips(board) {
    const chips = [
      { type: 'mode', val: 'all', label: '전체' },
      { type: 'mode', val: 'bus', label: '버스만' },
      { type: 'mode', val: 'subway', label: '지하철만' },
    ];
    let html = chips
      .map(
        (c) =>
          `<button type="button" class="fchip ${modeFilter === c.val && spotFilterUid === 'all' ? 'is-active' : ''}" data-mode-filter="${c.val}">${c.label}</button>`
      )
      .join('');

    if (board && board.spots.length > 1) {
      for (const s of board.spots) {
        html += `<button type="button" class="fchip ${spotFilterUid === s.uid ? 'is-active' : ''}" data-spot-filter="${escapeHtml(s.uid)}">${escapeHtml(s.name)}</button>`;
      }
    }
    dom.filterChips.innerHTML = html;
  }

  let lastComputedItemsByKey = new Map();

  function renderFeed(board, computed, nowMs) {
    dom.sortCatchableBtn.classList.toggle('is-active', sortMode === 'catchable');
    dom.sortArrivalBtn.classList.toggle('is-active', sortMode === 'arrival');

    const hasBusSpots = board?.spots?.some((s) => s.kind === 'bus');
    if (!hasBusSpots) {
      dom.freshness.textContent = '지하철 시각표 실시간 카운트다운 · API 소모 0건';
    } else if (boardQuotaExceeded) {
      dom.freshness.textContent = '버스 API 일일 한도 초과 · 지하철만 실시간 카운트다운';
    } else if (lastPollAt > 0) {
      const age = Math.max(0, Math.floor((nowMs - lastPollAt) / 1000));
      dom.freshness.textContent = `${age < 4 ? '방금 갱신' : `${age}초 전 갱신`} · 25초 주기 (매초 카운트다운)`;
    } else {
      dom.freshness.textContent = hasAnyDataKey() ? 'TAGO 실시간 도착정보 불러오는 중...' : 'API 키 설정 시 버스 실시간 연동';
    }

    lastComputedItemsByKey = new Map();
    for (const item of computed.items) {
      lastComputedItemsByKey.set(item.entryKey, item);
    }
    if (computed.hero.primary) {
      lastComputedItemsByKey.set(computed.hero.primary.entryKey, computed.hero.primary);
    }

    if (computed.items.length === 0) {
      dom.feedList.innerHTML = `
        <div class="feed-empty">
          표시할 도착 예정 버스·열차가 없습니다.<br />
          ${
            !hasAnyDataKey() && modeFilter === 'bus'
              ? '상단 <strong>설정</strong>에서 공공데이터포털 TAGO 인증키를 입력하면 실시간 버스 도착이 표시됩니다.'
              : '필터를 <strong>전체</strong>로 바꾸거나 다른 정류장·역을 추가해 보세요.'
          }
        </div>
      `;
      return;
    }

    const topKey = computed.hero.primary?.entryKey || null;
    let shownMissedDivider = false;
    let html = '';

    for (const item of computed.items.slice(0, 24)) {
      if (sortMode === 'catchable' && !item.verdict.catchable && !shownMissedDivider) {
        shownMissedDivider = true;
        html += `<div class="feed-divider">도보 시간 부족 (놓치는 차)</div>`;
      }

      const isTop = item.entryKey === topKey && item.verdict.catchable;
      const vClass = `is-${item.verdict.status}`;
      const stopsText = item.isTerminusDeparture
        ? '당역 출발 대기'
        : item.stopsAway === 0
          ? '곧 진입'
          : item.stopsAway === 1
            ? '전 정류장 출발'
            : `${item.stopsAway}정거장 전`;

      html += `
        <div class="feed-row ${isTop ? 'is-top' : ''} ${!item.verdict.catchable ? 'is-missed' : ''}">
          <div class="feed-left">
            <span class="feed-badge" style="background:${item.color}">${escapeHtml(item.routeNo)}</span>
            <div class="feed-info">
              <div class="feed-line1">
                <span class="feed-stop-name">${escapeHtml(item.spotName)}</span>
                <span class="feed-walk-tag">도보 ${item.walkMin}분</span>
              </div>
              <div class="feed-line2">
                ${escapeHtml(item.directionLabel)} · ${stopsText}${item.lowFloor ? ' · 저상' : ''} · ${escapeHtml(item.sourceLabel)}
              </div>
            </div>
          </div>
          <div class="feed-right">
            <div class="feed-eta-col">
              <div class="feed-eta">${formatCountdown(item.etaSec)}</div>
              <span class="feed-verdict ${vClass}">${escapeHtml(item.verdict.pillText)}</span>
            </div>
            <button type="button" class="feed-map-btn" data-jump-entry="${escapeHtml(item.entryKey)}" title="지도에서 보기" aria-label="지도에서 보기">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2">
                <path d="M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10z" />
                <circle cx="12" cy="11" r="2" />
              </svg>
            </button>
          </div>
        </div>
      `;
    }

    dom.feedList.innerHTML = html;
  }

  function renderAll() {
    const board = getActiveBoard();
    const nowMs = Date.now();
    renderProfileTabs();
    renderNotice(board);

    const subwayArrivalsByUid = collectSubwayArrivalsByUid(board);
    const computed = computeUnifiedDepartures({
      spots: board?.spots || [],
      busStateByUid,
      subwayArrivalsByUid,
      nowMs,
      sortMode,
      modeFilter,
      spotFilterUid,
    });
    observedRoutesBySpot = computed.observedRoutesBySpot;

    renderHero(board, computed, nowMs);
    renderSpots(board, nowMs);
    renderFilterChips(board);
    renderFeed(board, computed, nowMs);
  }

  /* ==================== Add Spot Modal ==================== */

  function openAddSpotModal(initialTab = 'bus') {
    addModalTab = initialTab;
    dom.addModal.classList.remove('hidden');
    dom.spotSearchInput.value = '';
    syncAddModalTab();
    if (initialTab === 'nearby') {
      loadNearbyCandidatesForModal();
    } else if (initialTab === 'subway') {
      renderSubwayModalList('');
    } else {
      renderBusModalPrompt();
      setTimeout(() => dom.spotSearchInput.focus(), 60);
    }
  }

  function closeAddSpotModal() {
    dom.addModal.classList.add('hidden');
  }

  function syncAddModalTab() {
    dom.addModal.querySelectorAll('.atab-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.atab === addModalTab);
    });
    const showSearch = addModalTab !== 'nearby';
    dom.spotSearchBar.classList.toggle('hidden', !showSearch);
    if (addModalTab === 'bus') {
      dom.spotSearchInput.placeholder = '정류장명 또는 번호 검색 (예: 영남대, 사월역, 경산시장, 동대구)';
    } else if (addModalTab === 'subway') {
      dom.spotSearchInput.placeholder = '지하철역 이름 검색 (예: 영남대, 임당, 사월, 반월당, 동대구역)';
    }
  }

  function isSpotAlreadyInBoard(board, candidate) {
    if (!board) return false;
    if (candidate.kind === 'bus') {
      return board.spots.some((s) => s.kind === 'bus' && s.nodeId && s.nodeId === candidate.nodeId);
    }
    return board.spots.some(
      (s) =>
        s.kind === 'subway' &&
        (s.stationName || s.name.replace(/역$/, '')) === candidate.stationName &&
        (s.dirFilter || '') === (candidate.dirFilter || '')
    );
  }

  function addSpotToActiveBoard(spotData) {
    const board = getActiveBoard();
    if (!board) return false;
    if (isSpotAlreadyInBoard(board, spotData)) {
      showToast(`이미 '${board.name}' 보드에 추가된 곳입니다.`);
      return false;
    }
    const uid = `spot-${spotData.kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    board.spots.push({
      uid,
      kind: spotData.kind,
      name: spotData.name,
      stationName: spotData.stationName || '',
      cityCode: String(spotData.cityCode || '37100'),
      nodeId: spotData.nodeId || '',
      nodeNo: spotData.nodeNo || '',
      lat: spotData.lat,
      lng: spotData.lng,
      walkMin: Math.max(0, Math.min(30, Number(spotData.walkMin ?? addModalWalkMin))),
      routeFilter: Array.isArray(spotData.routeFilter) ? spotData.routeFilter : [],
      lineFilter: Array.isArray(spotData.lineFilter) ? spotData.lineFilter : [],
      dirFilter: String(spotData.dirFilter || ''),
      needsResolve: false,
    });
    persist();
    showToast(`'${spotData.name}'을 '${board.name}' 보드에 추가했습니다.`);
    renderAll();
    if (spotData.kind === 'bus' && spotData.nodeId && active) {
      pollActiveBoard({ force: true });
    }
    return true;
  }

  function renderBusModalPrompt() {
    if (!hasAnyDataKey()) {
      dom.spotSearchResults.innerHTML = `
        <div class="feed-empty">
          버스 정류장 검색에는 공공데이터포털 TAGO 키가 필요합니다.<br />
          상단 <strong>설정</strong>에서 인증키를 먼저 등록해 주세요.
        </div>
      `;
      return;
    }
    dom.spotSearchResults.innerHTML = `
      <div style="padding:8px 2px">
        <div style="font-size:12px;font-weight:750;color:#475569;margin-bottom:8px">자주 찾는 경산·대구 정류장 바로 검색</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          ${QUICK_STOP_QUERIES.map(
            (q) => `<button type="button" class="filter-opt-chip" data-quick-stop-q="${escapeHtml(q)}">${escapeHtml(q)}</button>`
          ).join('')}
        </div>
      </div>
    `;
  }

  async function searchBusStopsForModal(query) {
    const q = String(query || '').trim();
    if (!q) {
      renderBusModalPrompt();
      return;
    }
    if (!hasAnyDataKey()) {
      renderBusModalPrompt();
      return;
    }
    dom.spotSearchResults.innerHTML = `<div class="feed-empty">경산·대구 TAGO 정류장 검색 중...</div>`;
    try {
      const res = await fetch(`/api/buses/stop-search?city=all&query=${encodeURIComponent(q)}`, {
        headers: buildApiHeaders(),
      });
      const json = res.ok ? await res.json() : { stops: [] };
      if (json.quotaExceeded) {
        boardQuotaExceeded = true;
        onQuotaDetected?.();
        dom.spotSearchResults.innerHTML = `<div class="feed-empty">공공 API 일일 한도를 초과해 정류장 검색이 중단되었습니다.<br />공공데이터포털 운영계정 전환 후 다시 시도해 주세요.</div>`;
        return;
      }
      const stops = Array.isArray(json.stops) ? json.stops : [];
      lastModalBusResults = stops;
      renderBusModalResults(stops);
    } catch {
      dom.spotSearchResults.innerHTML = `<div class="feed-empty">정류장 검색 중 네트워크 오류가 발생했습니다.</div>`;
    }
  }

  function renderBusModalResults(stops) {
    const board = getActiveBoard();
    if (!stops.length) {
      dom.spotSearchResults.innerHTML = `<div class="feed-empty">검색 결과가 없습니다. 정류장 이름 일부(예: 영남대, 사월, 경산시장)나 5자리 번호로 검색해 보세요.</div>`;
      return;
    }
    dom.spotSearchResults.innerHTML = stops
      .slice(0, 25)
      .map((st, idx) => {
        const isDaegu = String(st.cityCode) === '22';
        const added = isSpotAlreadyInBoard(board, { kind: 'bus', nodeId: st.id });
        return `
          <div class="spot-res-row">
            <div class="spot-res-main">
              <div class="spot-res-title">
                <span class="spot-kind-tag ${isDaegu ? 'is-dg' : 'is-gs'}">${isDaegu ? '대구' : '경산'}</span>
                <span>${escapeHtml(st.name)}</span>
              </div>
              <div class="spot-res-sub">${st.nodeNo ? `정류소 번호 ${escapeHtml(st.nodeNo)}` : 'TAGO 실정류장'} · ${escapeHtml(st.id)}</div>
            </div>
            <div class="spot-res-actions">
              <button type="button" class="spot-add-btn ${added ? 'is-added' : ''}" data-add-bus-idx="${idx}">
                ${added ? '추가됨' : `+ 추가 (${addModalWalkMin}분)`}
              </button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderSubwayModalList(query = '') {
    const q = String(query || '').trim().toLowerCase();
    const stations = getSubwayStations();
    const filtered = q
      ? stations.filter(
          (st) => st.name.toLowerCase().includes(q) || (st.lines || []).some((l) => l.toLowerCase().includes(q))
        )
      : stations;

    if (!filtered.length) {
      dom.spotSearchResults.innerHTML = `<div class="feed-empty">일치하는 대구 지하철·대경선 역이 없습니다.</div>`;
      return;
    }

    const board = getActiveBoard();
    dom.spotSearchResults.innerHTML = filtered
      .slice(0, 30)
      .map((st) => {
        const dirs = getDirectionsForStation(st.name);
        const bothAdded = isSpotAlreadyInBoard(board, { kind: 'subway', stationName: st.name, dirFilter: '' });
        return `
          <div class="spot-res-row">
            <div class="spot-res-main">
              <div class="spot-res-title">
                <span class="spot-kind-tag is-sub" style="background:${st.color || '#00AA80'}">${escapeHtml((st.lines || []).join('·'))}</span>
                <span>${escapeHtml(st.name)}역</span>
              </div>
              <div class="spot-res-sub">도보 ${addModalWalkMin}분 · 원하는 방면을 눌러 바로 추가</div>
            </div>
            <div class="spot-res-actions">
              <button type="button" class="spot-add-btn ${bothAdded ? 'is-added' : ''}" data-add-sub-name="${escapeHtml(st.name)}" data-add-sub-dir="">양방향</button>
              ${dirs
                .slice(0, 2)
                .map((d) => {
                  const dirAdded = isSpotAlreadyInBoard(board, {
                    kind: 'subway',
                    stationName: st.name,
                    dirFilter: d.token,
                  });
                  return `<button type="button" class="spot-add-btn ${dirAdded ? 'is-added' : ''}" data-add-sub-name="${escapeHtml(st.name)}" data-add-sub-dir="${escapeHtml(d.token)}">${escapeHtml(d.token)}행</button>`;
                })
                .join('')}
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function loadNearbyCandidatesForModal() {
    dom.spotSearchResults.innerHTML = `<div class="feed-empty">현재 위치를 확인하고 주변 정류장·지하철역을 찾는 중...</div>`;

    if (!navigator.geolocation) {
      dom.spotSearchResults.innerHTML = `<div class="feed-empty">이 브라우저는 위치 정보(GPS)를 지원하지 않습니다. 버스 정류장 탭에서 이름으로 검색해 주세요.</div>`;
      return;
    }

    let pos;
    try {
      pos = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 8000,
          maximumAge: 30_000,
        });
      });
    } catch {
      dom.spotSearchResults.innerHTML = `<div class="feed-empty">위치 권한이 거부되었거나 GPS를 잡을 수 없습니다.<br />브라우저 위치 권한을 허용하거나 위 탭에서 직접 검색해 주세요.</div>`;
      return;
    }

    const { latitude: lat, longitude: lng } = pos.coords;
    const candidates = [];

    // 1) 반경 1.5km 이내 지하철역 (오프라인 즉시)
    for (const st of getSubwayStations()) {
      const dist = haversineMeters(lat, lng, st.lat, st.lng);
      if (dist <= 1500) {
        candidates.push({
          kind: 'subway',
          name: `${st.name}역`,
          stationName: st.name,
          lines: st.lines || [],
          color: st.color || '#00AA80',
          lat: st.lat,
          lng: st.lng,
          dist,
          walkMin: estimateWalkMinutes(dist),
        });
      }
    }

    // 2) 반경 700m 이내 실제 TAGO 버스 정류장
    if (hasAnyDataKey()) {
      try {
        const res = await fetch(`/api/buses/nearby-stops?lat=${lat}&lng=${lng}`, {
          headers: buildApiHeaders(),
        });
        const json = res.ok ? await res.json() : { stops: [] };
        if (json.quotaExceeded) {
          boardQuotaExceeded = true;
          onQuotaDetected?.();
        }
        for (const st of json.stops || []) {
          const dist = haversineMeters(lat, lng, st.lat, st.lng);
          if (dist <= 750) {
            candidates.push({
              kind: 'bus',
              name: st.name,
              nodeId: st.id,
              nodeNo: st.nodeNo || '',
              cityCode: String(st.cityCode || '37100'),
              lat: st.lat,
              lng: st.lng,
              dist,
              walkMin: estimateWalkMinutes(dist),
            });
          }
        }
      } catch {
        // keep subway candidates
      }
    }

    candidates.sort((a, b) => a.dist - b.dist);
    lastModalNearbyResults = candidates;

    if (!candidates.length) {
      dom.spotSearchResults.innerHTML = `<div class="feed-empty">주변 750m 이내에 경산·대구 버스 정류장이나 지하철역이 없습니다.<br />버스 정류장 탭에서 이름으로 직접 검색해 추가하세요.</div>`;
      return;
    }

    const board = getActiveBoard();
    dom.spotSearchResults.innerHTML = candidates
      .slice(0, 20)
      .map((c, idx) => {
        const isBus = c.kind === 'bus';
        const isDaegu = String(c.cityCode) === '22';
        const added = isSpotAlreadyInBoard(board, c);
        return `
          <div class="spot-res-row">
            <div class="spot-res-main">
              <div class="spot-res-title">
                <span class="spot-kind-tag ${!isBus ? 'is-sub' : isDaegu ? 'is-dg' : 'is-gs'}">${!isBus ? escapeHtml((c.lines || []).join('·') || '지하철') : isDaegu ? '대구' : '경산'}</span>
                <span>${escapeHtml(c.name)}</span>
              </div>
              <div class="spot-res-sub">약 ${Math.round(c.dist)}m · 자동 계산 도보 ${c.walkMin}분${c.nodeNo ? ` · 번호 ${escapeHtml(c.nodeNo)}` : ''}</div>
            </div>
            <div class="spot-res-actions">
              <button type="button" class="spot-add-btn ${added ? 'is-added' : ''}" data-add-nearby-idx="${idx}">
                ${added ? '추가됨' : `+ 추가 (${c.walkMin}분)`}
              </button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  /* ==================== Board Create / Edit Modal ==================== */

  function openBoardEditModal(mode = 'edit') {
    editingBoardMode = mode;
    const board = getActiveBoard();
    if (mode === 'create') {
      dom.boardEditTitle.textContent = '새 출발 보드 만들기';
      dom.inputBoardName.value = '';
      dom.inputBoardSub.value = '';
      dom.deleteBoardBtn.classList.add('hidden');
    } else if (board) {
      dom.boardEditTitle.textContent = '출발 보드 편집';
      dom.inputBoardName.value = board.name;
      dom.inputBoardSub.value = board.subtitle || '';
      dom.deleteBoardBtn.classList.toggle('hidden', boards.length <= 1);
    }
    dom.boardEditModal.classList.remove('hidden');
    setTimeout(() => dom.inputBoardName.focus(), 50);
  }

  function closeBoardEditModal() {
    dom.boardEditModal.classList.add('hidden');
  }

  /* ==================== Event Wiring ==================== */

  function wireBoardEvents() {
    dom.refreshBtn?.addEventListener('click', () => {
      pollActiveBoard({ force: true });
    });

    dom.profileTabs?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-board-id]');
      if (!btn) return;
      activeBoardId = btn.dataset.boardId;
      modeFilter = 'all';
      spotFilterUid = 'all';
      expandedFilterSpotUid = null;
      persist();
      renderAll();
      pollActiveBoard({ force: true });
    });

    dom.editBoardBtn?.addEventListener('click', () => openBoardEditModal('edit'));
    dom.newBoardBtn?.addEventListener('click', () => openBoardEditModal('create'));

    dom.notice?.addEventListener('click', (e) => {
      if (e.target.closest('[data-open-settings]')) {
        onOpenSettings?.();
      }
    });

    dom.addSpotBtn?.addEventListener('click', () => openAddSpotModal('bus'));
    dom.nearbyBtn?.addEventListener('click', () => openAddSpotModal('nearby'));

    dom.sortCatchableBtn?.addEventListener('click', () => {
      sortMode = 'catchable';
      renderAll();
    });
    dom.sortArrivalBtn?.addEventListener('click', () => {
      sortMode = 'arrival';
      renderAll();
    });

    dom.filterChips?.addEventListener('click', (e) => {
      const mBtn = e.target.closest('[data-mode-filter]');
      if (mBtn) {
        modeFilter = mBtn.dataset.modeFilter;
        spotFilterUid = 'all';
        renderAll();
        return;
      }
      const sBtn = e.target.closest('[data-spot-filter]');
      if (sBtn) {
        const uid = sBtn.dataset.spotFilter;
        spotFilterUid = spotFilterUid === uid ? 'all' : uid;
        modeFilter = 'all';
        renderAll();
      }
    });

    // Spot card interactions (walk time, filter drawer, map jump, delete)
    dom.spotsList?.addEventListener('click', (e) => {
      const board = getActiveBoard();
      if (!board) return;

      const stepBtn = e.target.closest('[data-walk-delta]');
      if (stepBtn) {
        const spot = board.spots.find((s) => s.uid === stepBtn.dataset.spotUid);
        if (spot) {
          const delta = Number(stepBtn.dataset.walkDelta) || 0;
          spot.walkMin = Math.max(0, Math.min(25, (spot.walkMin || 0) + delta));
          persist();
          renderAll();
        }
        return;
      }

      const fltToggle = e.target.closest('[data-toggle-filter]');
      if (fltToggle) {
        const uid = fltToggle.dataset.toggleFilter;
        expandedFilterSpotUid = expandedFilterSpotUid === uid ? null : uid;
        renderAll();
        return;
      }

      const clearFlt = e.target.closest('[data-spot-clear-filter]');
      if (clearFlt) {
        const spot = board.spots.find((s) => s.uid === clearFlt.dataset.spotClearFilter);
        if (spot) {
          spot.routeFilter = [];
          persist();
          renderAll();
        }
        return;
      }

      const toggleRouteBtn = e.target.closest('[data-spot-toggle-route]');
      if (toggleRouteBtn) {
        const spot = board.spots.find((s) => s.uid === toggleRouteBtn.dataset.spotToggleRoute);
        const rNo = toggleRouteBtn.dataset.routeNo;
        if (spot && rNo) {
          spot.routeFilter = Array.isArray(spot.routeFilter) ? spot.routeFilter : [];
          if (spot.routeFilter.includes(rNo)) {
            spot.routeFilter = spot.routeFilter.filter((x) => x !== rNo);
          } else {
            spot.routeFilter.push(rNo);
          }
          persist();
          renderAll();
        }
        return;
      }

      const setDirBtn = e.target.closest('[data-spot-set-dir]');
      if (setDirBtn) {
        const spot = board.spots.find((s) => s.uid === setDirBtn.dataset.spotSetDir);
        if (spot) {
          spot.dirFilter = setDirBtn.dataset.dirToken || '';
          persist();
          renderAll();
        }
        return;
      }

      const mapBtn = e.target.closest('[data-spot-map]');
      if (mapBtn) {
        const spot = board.spots.find((s) => s.uid === mapBtn.dataset.spotMap);
        if (spot) {
          onJumpToMap?.({
            kind: spot.kind,
            name: spot.name,
            stationName: spot.stationName || spot.name.replace(/역$/, ''),
            nodeId: spot.nodeId,
            nodeNo: spot.nodeNo,
            cityCode: spot.cityCode,
            lat: spot.lat,
            lng: spot.lng,
          });
        }
        return;
      }

      const delBtn = e.target.closest('[data-spot-del]');
      if (delBtn) {
        const uid = delBtn.dataset.spotDel;
        const target = board.spots.find((s) => s.uid === uid);
        board.spots = board.spots.filter((s) => s.uid !== uid);
        busStateByUid.delete(uid);
        if (spotFilterUid === uid) spotFilterUid = 'all';
        if (expandedFilterSpotUid === uid) expandedFilterSpotUid = null;
        persist();
        renderAll();
        if (target) showToast(`'${target.name}'을 보드에서 삭제했습니다.`);
      }
    });

    // Jump to Map from Hero or Feed row
    const handleJumpEntry = (e) => {
      const btn = e.target.closest('[data-jump-entry]');
      if (!btn) return;
      const item = lastComputedItemsByKey.get(btn.dataset.jumpEntry);
      if (!item) return;
      onJumpToMap?.({
        kind: item.mode,
        name: item.spotName,
        stationName: item.stationName || item.spotName.replace(/역$/, ''),
        nodeId: item.nodeId,
        nodeNo: item.nodeNo,
        cityCode: item.cityCode,
        lat: item.lat,
        lng: item.lng,
        routeId: item.routeId,
        routeNo: item.routeNo,
        vehicleId: item.vehicleId || null,
      });
    };
    dom.heroPrimarySlot?.addEventListener('click', handleJumpEntry);
    dom.feedList?.addEventListener('click', handleJumpEntry);

    // Add Spot Modal Events
    dom.closeAddModalBtn?.addEventListener('click', closeAddSpotModal);
    dom.addModal?.addEventListener('click', (e) => {
      if (e.target === dom.addModal) closeAddSpotModal();
    });

    dom.addModal?.querySelectorAll('.atab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        addModalTab = btn.dataset.atab;
        dom.spotSearchInput.value = '';
        syncAddModalTab();
        if (addModalTab === 'bus') renderBusModalPrompt();
        else if (addModalTab === 'subway') renderSubwayModalList('');
        else loadNearbyCandidatesForModal();
      });
    });

    dom.modalWalkChips?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-walk]');
      if (!chip) return;
      addModalWalkMin = Number(chip.dataset.walk) || 4;
      dom.modalWalkChips.querySelectorAll('.wchip').forEach((c) => {
        c.classList.toggle('is-active', Number(c.dataset.walk) === addModalWalkMin);
      });
      if (addModalTab === 'bus' && lastModalBusResults.length) renderBusModalResults(lastModalBusResults);
      else if (addModalTab === 'subway') renderSubwayModalList(dom.spotSearchInput.value);
    });

    dom.spotSearchInput?.addEventListener('input', () => {
      const q = dom.spotSearchInput.value;
      if (addModalTab === 'subway') {
        renderSubwayModalList(q);
      } else if (addModalTab === 'bus') {
        clearTimeout(addSearchTimer);
        if (!q.trim()) {
          renderBusModalPrompt();
          return;
        }
        addSearchTimer = setTimeout(() => searchBusStopsForModal(q), 340);
      }
    });

    dom.spotSearchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (addModalTab === 'bus') searchBusStopsForModal(dom.spotSearchInput.value);
        else if (addModalTab === 'subway') renderSubwayModalList(dom.spotSearchInput.value);
      }
    });

    dom.spotSearchGoBtn?.addEventListener('click', () => {
      if (addModalTab === 'bus') searchBusStopsForModal(dom.spotSearchInput.value);
      else if (addModalTab === 'subway') renderSubwayModalList(dom.spotSearchInput.value);
    });

    dom.spotSearchResults?.addEventListener('click', (e) => {
      const quickQ = e.target.closest('[data-quick-stop-q]');
      if (quickQ) {
        const q = quickQ.dataset.quickStopQ;
        dom.spotSearchInput.value = q;
        searchBusStopsForModal(q);
        return;
      }

      const busBtn = e.target.closest('[data-add-bus-idx]');
      if (busBtn) {
        const st = lastModalBusResults[Number(busBtn.dataset.addBusIdx)];
        if (st) {
          addSpotToActiveBoard({
            kind: 'bus',
            name: st.name,
            nodeId: st.id,
            nodeNo: st.nodeNo || '',
            cityCode: st.cityCode || '37100',
            lat: st.lat,
            lng: st.lng,
            walkMin: addModalWalkMin,
          });
          renderBusModalResults(lastModalBusResults);
        }
        return;
      }

      const subBtn = e.target.closest('[data-add-sub-name]');
      if (subBtn) {
        const name = subBtn.dataset.addSubName;
        const dir = subBtn.dataset.addSubDir || '';
        const st = getSubwayStations().find((x) => x.name === name);
        if (st) {
          addSpotToActiveBoard({
            kind: 'subway',
            name: `${st.name}역`,
            stationName: st.name,
            lat: st.lat,
            lng: st.lng,
            walkMin: addModalWalkMin,
            dirFilter: dir,
          });
          renderSubwayModalList(dom.spotSearchInput.value);
        }
        return;
      }

      const nearBtn = e.target.closest('[data-add-nearby-idx]');
      if (nearBtn) {
        const c = lastModalNearbyResults[Number(nearBtn.dataset.addNearbyIdx)];
        if (c) {
          addSpotToActiveBoard({
            kind: c.kind,
            name: c.name,
            stationName: c.stationName || '',
            nodeId: c.nodeId || '',
            nodeNo: c.nodeNo || '',
            cityCode: c.cityCode || '37100',
            lat: c.lat,
            lng: c.lng,
            walkMin: c.walkMin,
          });
          nearBtn.textContent = '추가됨';
          nearBtn.classList.add('is-added');
        }
      }
    });

    // Board Create/Edit Modal Events
    dom.closeBoardEditBtn?.addEventListener('click', closeBoardEditModal);
    dom.cancelBoardEditBtn?.addEventListener('click', closeBoardEditModal);
    dom.boardEditModal?.addEventListener('click', (e) => {
      if (e.target === dom.boardEditModal) closeBoardEditModal();
    });

    dom.boardEditForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = dom.inputBoardName.value.trim();
      const subtitle = dom.inputBoardSub.value.trim();
      if (!name) return;

      if (editingBoardMode === 'create') {
        const id = `board-${Date.now()}`;
        boards.push({ id, name, subtitle, spots: [] });
        activeBoardId = id;
        modeFilter = 'all';
        spotFilterUid = 'all';
        persist();
        closeBoardEditModal();
        renderAll();
        showToast(`'${name}' 보드를 만들었습니다. 정류장·역을 추가해 주세요.`);
        openAddSpotModal('bus');
      } else {
        const board = getActiveBoard();
        if (board) {
          board.name = name;
          board.subtitle = subtitle;
          persist();
          closeBoardEditModal();
          renderAll();
          showToast('보드 이름을 저장했습니다.');
        }
      }
    });

    dom.deleteBoardBtn?.addEventListener('click', () => {
      if (boards.length <= 1) return;
      const idx = boards.findIndex((b) => b.id === activeBoardId);
      if (idx === -1) return;
      const removed = boards.splice(idx, 1)[0];
      activeBoardId = boards[Math.max(0, idx - 1)].id;
      modeFilter = 'all';
      spotFilterUid = 'all';
      persist();
      closeBoardEditModal();
      renderAll();
      pollActiveBoard({ force: true });
      showToast(`'${removed.name}' 보드를 삭제했습니다.`);
    });
  }

  return {
    init() {
      wireBoardEvents();
      renderAll();
    },
    start() {
      active = true;
      renderAll();
      startPolling({ immediate: true });
    },
    pause() {
      active = false;
      stopPolling();
    },
    onTick() {
      if (active) renderAll();
    },
    onVisibilityChange(hidden) {
      if (hidden) {
        stopPolling();
      } else if (active) {
        const stale = Date.now() - lastPollAt > 8000;
        startPolling({ immediate: stale });
      }
    },
    onApiConfigChanged() {
      boardQuotaExceeded = false;
      busStateByUid.clear();
      if (active) startPolling({ immediate: true });
      else renderAll();
    },
    addStopFromMap(stop) {
      if (!stop) return;
      if (stop.kind === 'subway') {
        const clean = String(stop.name || '').replace(/역$/, '');
        addSpotToActiveBoard({
          kind: 'subway',
          name: `${clean}역`,
          stationName: clean,
          lat: stop.lat,
          lng: stop.lng,
          walkMin: 4,
          dirFilter: '',
        });
      } else if (stop.kind === 'bus' && stop.isRealTago && stop.id) {
        addSpotToActiveBoard({
          kind: 'bus',
          name: stop.name,
          nodeId: stop.id,
          nodeNo: stop.nodeNo || '',
          cityCode: stop.cityCode || '37100',
          lat: stop.lat,
          lng: stop.lng,
          walkMin: 4,
        });
      } else {
        showToast('실제 TAGO 정류장(지도를 확대해 표시되는 B 핀)을 선택해 주세요.');
      }
    },
  };
}
