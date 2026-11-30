/**
 * 경산 전역 ~ 대구 신매·사월 핵심 버스 정류장/노선 + 대구 전역 도시철도(1·2·3호선·대경선) 데이터
 */

export const MAP_PRESETS = [
  { id: 'gs-core', label: '경산·영남대', lat: 35.8335, lng: 128.7390, zoom: 14 },
  { id: 'sinmae', label: '신매·사월', lat: 35.8395, lng: 128.7120, zoom: 15 },
  { id: 'gs-station', label: '경산역·시장', lat: 35.8235, lng: 128.7360, zoom: 15 },
  { id: 'hayang', label: '하양·대구대', lat: 35.9065, lng: 128.8240, zoom: 13 },
  { id: 'apryang', label: '압량·진량', lat: 35.8475, lng: 128.7860, zoom: 14 },
  { id: 'daegu-metro', label: '대구 지하철 전체', lat: 35.8620, lng: 128.6450, zoom: 12 },
];

export const BUS_STOPS = {
  sinmae_sq:    { id: 'bs-sinmae-sq', name: '신매역·신매광장', nodeNo: '22801', cityCode: '22',    lat: 35.8393, lng: 128.7048 },
  siji_cheonma: { id: 'bs-siji',      name: '시지천마타운',   nodeNo: '22804', cityCode: '22',    lat: 35.8368, lng: 128.7095 },
  sawol:        { id: 'bs-sawol',     name: '사월역(출구앞)', nodeNo: '22808', cityCode: '22',    lat: 35.8388, lng: 128.7160 },
  emart_gs:     { id: 'bs-emart',     name: '이마트 경산점',  nodeNo: '37011', cityCode: '37100', lat: 35.8391, lng: 128.7204 },
  jungsan3:     { id: 'bs-jungsan3',  name: '중산삼거리',     nodeNo: '37014', cityCode: '37100', lat: 35.8387, lng: 128.7226 },
  pentahills:   { id: 'bs-penta',     name: '펜타힐즈(중산)', nodeNo: '37018', cityCode: '37100', lat: 35.8336, lng: 128.7235 },
  oksan2:       { id: 'bs-oksan2',    name: '옥산2지구',      nodeNo: '37022', cityCode: '37100', lat: 35.8286, lng: 128.7252 },
  oksan_cross:  { id: 'bs-oksan',     name: '옥산네거리',     nodeNo: '37025', cityCode: '37100', lat: 35.8245, lng: 128.7276 },
  gs_station:   { id: 'bs-gs-stn',    name: '경산역 광장',    nodeNo: '37031', cityCode: '37100', lat: 35.8203, lng: 128.7296 },
  gs_terminal:  { id: 'bs-gs-term',   name: '경산오거리(터미널)', nodeNo: '37035', cityCode: '37100', lat: 35.8222, lng: 128.7380 },
  gs_market:    { id: 'bs-gs-mkt',    name: '경산시장',       nodeNo: '37039', cityCode: '37100', lat: 35.8252, lng: 128.7414 },
  gs_cityhall:  { id: 'bs-cityhall',  name: '경산시청·남매지', nodeNo: '37044', cityCode: '37100', lat: 35.8252, lng: 128.7450 },
  jeongpyeong:  { id: 'bs-jp',        name: '정평역(정류장)', nodeNo: '37051', cityCode: '37100', lat: 35.8370, lng: 128.7289 },
  gs_4way:      { id: 'bs-gs4',       name: '경산네거리',     nodeNo: '37055', cityCode: '37100', lat: 35.8372, lng: 128.7360 },
  homeplus_gs:  { id: 'bs-homeplus',  name: '홈플러스 경산점', nodeNo: '37058', cityCode: '37100', lat: 35.8336, lng: 128.7376 },
  imdang:       { id: 'bs-imdang',    name: '임당역(정류장)', nodeNo: '37062', cityCode: '37100', lat: 35.8356, lng: 128.7422 },
  yd_5way:      { id: 'bs-yd5',       name: '영대오거리',     nodeNo: '37066', cityCode: '37100', lat: 35.8361, lng: 128.7485 },
  yu_main:      { id: 'bs-yu',        name: '영남대 정문',    nodeNo: '37071', cityCode: '37100', lat: 35.8351, lng: 128.7538 },
  joyeong:      { id: 'bs-joyeong',   name: '조영동·영대동문', nodeNo: '37076', cityCode: '37100', lat: 35.8374, lng: 128.7638 },
  gyeyang:      { id: 'bs-gyeyang',   name: '계양동(계양네거리)', nodeNo: '37081', cityCode: '37100', lat: 35.8235, lng: 128.7510 },
  sadong:       { id: 'bs-sadong',    name: '사동지구',       nodeNo: '37085', cityCode: '37100', lat: 35.8148, lng: 128.7568 },
  baekcheon:    { id: 'bs-baekcheon', name: '백천동',         nodeNo: '37089', cityCode: '37100', lat: 35.8095, lng: 128.7455 },
  dhu_campus:   { id: 'bs-dhu',       name: '대구한의대',     nodeNo: '37093', cityCode: '37100', lat: 35.8118, lng: 128.7685 },
  apryang:      { id: 'bs-apryang',   name: '압량 신대부적',  nodeNo: '37112', cityCode: '37100', lat: 35.8396, lng: 128.7745 },
  hyeonheung:   { id: 'bs-hh',        name: '압량읍사무소',   nodeNo: '37116', cityCode: '37100', lat: 35.8490, lng: 128.7915 },
  gs_ic:        { id: 'bs-gsic',      name: '경산IC·진량입구', nodeNo: '37121', cityCode: '37100', lat: 35.8620, lng: 128.8075 },
  jillyang:     { id: 'bs-jillyang',  name: '진량공단·읍내',  nodeNo: '37125', cityCode: '37100', lat: 35.8678, lng: 128.8172 },
  daegu_univ:   { id: 'bs-du',        name: '대구대 정문',    nodeNo: '37131', cityCode: '37100', lat: 35.9012, lng: 128.8505 },
  du_west:      { id: 'bs-du-w',      name: '대구대 삼거리',  nodeNo: '37134', cityCode: '37100', lat: 35.9010, lng: 128.8190 },
  hayang_term:  { id: 'bs-hy-term',   name: '하양터미널',     nodeNo: '37141', cityCode: '37100', lat: 35.9102, lng: 128.8178 },
  hayang_stn:   { id: 'bs-hy-stn',    name: '하양역(정류장)', nodeNo: '37145', cityCode: '37100', lat: 35.9120, lng: 128.8224 },
  dcu_gate:     { id: 'bs-dcu',       name: '대구가톨릭대',   nodeNo: '37148', cityCode: '37100', lat: 35.9130, lng: 128.8095 },
  buho_stn:     { id: 'bs-buho',      name: '부호역(경일대앞)', nodeNo: '37152', cityCode: '37100', lat: 35.8995, lng: 128.8034 },
  jain:         { id: 'bs-jain',      name: '자인정류장',     nodeNo: '37161', cityCode: '37100', lat: 35.8165, lng: 128.8178 },
};

const stopSeq = (keys) => keys.map((k) => BUS_STOPS[k]);

export const ALL_BUS_STOPS = Object.values(BUS_STOPS).map((s) => ({ ...s, kind: 'bus' }));

export const SUBWAY_LINES = [
  {
    id: 'subway-1', mode: 'subway', routeNo: '1호선', name: '대구 1호선',
    summary: '설화명곡 ↔ 반월당 ↔ 동대구 ↔ 안심 ↔ 하양',
    color: '#D93F5C', headwayMin: 5, cruiseKmh: 62, count: 24,
    stops: [
      { id: 's115', name: '설화명곡', lat: 35.7987, lng: 128.4893 },
      { id: 's117', name: '대곡', lat: 35.8091, lng: 128.5125 },
      { id: 's120', name: '상인', lat: 35.8191, lng: 128.5364 },
      { id: 's123', name: '서부정류장', lat: 35.8364, lng: 128.5565 },
      { id: 's127', name: '영대병원', lat: 35.8477, lng: 128.5835 },
      { id: 's129', name: '명덕', lat: 35.8579, lng: 128.5911, transfer: ['3호선'] },
      { id: 's130', name: '반월당', lat: 35.8647, lng: 128.5933, transfer: ['2호선'] },
      { id: 's131', name: '중앙로', lat: 35.8712, lng: 128.5938 },
      { id: 's132', name: '대구역', lat: 35.8760, lng: 128.5960, transfer: ['대경선'] },
      { id: 's135', name: '동대구역', lat: 35.8797, lng: 128.6292, transfer: ['대경선'] },
      { id: 's137', name: '아양교', lat: 35.8878, lng: 128.6476 },
      { id: 's140', name: '방촌', lat: 35.8788, lng: 128.6788 },
      { id: 's142', name: '율하', lat: 35.8673, lng: 128.6931 },
      { id: 's144', name: '반야월', lat: 35.8698, lng: 128.7155 },
      { id: 's145', name: '각산', lat: 35.8707, lng: 128.7248 },
      { id: 's146', name: '안심', lat: 35.8712, lng: 128.7337 },
      { id: 's147', name: '대구한의대병원', lat: 35.8832, lng: 128.7615 },
      { id: 's148', name: '부호(경일대)', lat: 35.9003, lng: 128.8031 },
      { id: 's149', name: '하양(대가대)', lat: 35.9128, lng: 128.8222 },
    ],
  },
  {
    id: 'subway-2', mode: 'subway', routeNo: '2호선', name: '대구 2호선',
    summary: '문양 ↔ 반월당 ↔ 범어 ↔ 신매 ↔ 사월 ↔ 정평 ↔ 임당 ↔ 영남대',
    color: '#00AA80', headwayMin: 5, cruiseKmh: 65, count: 20,
    stops: [
      { id: 's216', name: '문양', lat: 35.8642, lng: 128.4369 },
      { id: 's217', name: '다사', lat: 35.8658, lng: 128.4631 },
      { id: 's220', name: '계명대', lat: 35.8535, lng: 128.4967 },
      { id: 's224', name: '죽전', lat: 35.8520, lng: 128.5368 },
      { id: 's226', name: '두류', lat: 35.8565, lng: 128.5566 },
      { id: 's229', name: '청라언덕', lat: 35.8654, lng: 128.5833, transfer: ['3호선'] },
      { id: 's230', name: '반월당', lat: 35.8647, lng: 128.5933, transfer: ['1호선'] },
      { id: 's231', name: '경대병원', lat: 35.8631, lng: 128.6034 },
      { id: 's233', name: '범어', lat: 35.8591, lng: 128.6261 },
      { id: 's235', name: '만촌', lat: 35.8559, lng: 128.6476 },
      { id: 's238', name: '수성알파시티', lat: 35.8406, lng: 128.6788 },
      { id: 's239', name: '고산', lat: 35.8404, lng: 128.6932 },
      { id: 's240', name: '신매', lat: 35.8401, lng: 128.7048 },
      { id: 's241', name: '사월', lat: 35.8396, lng: 128.7160 },
      { id: 's242', name: '정평', lat: 35.8378, lng: 128.7289 },
      { id: 's243', name: '임당', lat: 35.8364, lng: 128.7422 },
      { id: 's244', name: '영남대', lat: 35.8359, lng: 128.7535 },
    ],
  },
  {
    id: 'subway-3', mode: 'subway', routeNo: '3호선', name: '대구 3호선',
    summary: '칠곡경대병원 ↔ 서문시장 ↔ 명덕 ↔ 수성못 ↔ 용지',
    color: '#D99600', headwayMin: 6, cruiseKmh: 52, count: 16,
    stops: [
      { id: 's312', name: '칠곡경대병원', lat: 35.9589, lng: 128.5598 },
      { id: 's314', name: '팔거', lat: 35.9412, lng: 128.5620 },
      { id: 's318', name: '태전', lat: 35.9203, lng: 128.5503 },
      { id: 's324', name: '팔달시장', lat: 35.8886, lng: 128.5653 },
      { id: 's328', name: '서문시장', lat: 35.8693, lng: 128.5812 },
      { id: 's329', name: '청라언덕', lat: 35.8654, lng: 128.5833, transfer: ['2호선'] },
      { id: 's331', name: '명덕', lat: 35.8579, lng: 128.5911, transfer: ['1호선'] },
      { id: 's335', name: '수성구민운동장', lat: 35.8499, lng: 128.6242 },
      { id: 's338', name: '수성못', lat: 35.8253, lng: 128.6269 },
      { id: 's341', name: '용지', lat: 35.8183, lng: 128.6465 },
    ],
  },
  {
    id: 'subway-dg', mode: 'subway', routeNo: '대경선', name: '대경선 광역철도',
    summary: '왜관 ↔ 서대구 ↔ 대구역 ↔ 동대구역 ↔ 경산역',
    color: '#0066B3', headwayMin: 18, cruiseKmh: 88, count: 10,
    stops: [
      { id: 'sdg1', name: '왜관', lat: 35.9923, lng: 128.3991 },
      { id: 'sdg2', name: '서대구', lat: 35.8808, lng: 128.5392 },
      { id: 'sdg3', name: '대구역', lat: 35.8760, lng: 128.5960, transfer: ['1호선'] },
      { id: 'sdg4', name: '동대구역', lat: 35.8797, lng: 128.6292, transfer: ['1호선'] },
      { id: 'sdg5', name: '경산역', lat: 35.8195, lng: 128.7286 },
    ],
  },
];

export const UNIQUE_SUBWAY_STATIONS = (() => {
  const byName = new Map();
  const list = [];
  for (const line of SUBWAY_LINES) {
    for (const s of line.stops) {
      if (!byName.has(s.name)) {
        const entry = {
          kind: 'subway',
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng,
          color: line.color,
          lines: [line.routeNo],
        };
        byName.set(s.name, entry);
        list.push(entry);
      } else {
        const e = byName.get(s.name);
        if (!e.lines.includes(line.routeNo)) e.lines.push(line.routeNo);
      }
    }
  }
  return list;
})();

export const BUS_ROUTES = [
  {
    id: 'bus-100', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '100', name: '경산 100번',
    summary: '경산터미널 ↔ 경산시장 ↔ 영남대 ↔ 임당 ↔ 정평 ↔ 사월 ↔ 신매광장',
    color: '#0D9488', headwayMin: 8, cruiseKmh: 40, count: 5,
    stops: stopSeq(['gs_terminal', 'gs_market', 'gs_cityhall', 'gyeyang', 'yd_5way', 'yu_main', 'yd_5way', 'imdang', 'gs_4way', 'jeongpyeong', 'jungsan3', 'emart_gs', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-100-1', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '100-1', name: '경산 100-1번',
    summary: '경산역 ↔ 옥산2지구 ↔ 펜타힐즈 ↔ 중산삼거리 ↔ 사월 ↔ 신매광장',
    color: '#0D9488', headwayMin: 10, cruiseKmh: 38, count: 4,
    stops: stopSeq(['gs_station', 'oksan_cross', 'oksan2', 'pentahills', 'jungsan3', 'emart_gs', 'sawol', 'siji_cheonma', 'sinmae_sq']),
  },
  {
    id: 'bus-509', mode: 'bus', city: 'daegu', cityCode: '22',
    routeNo: '509', name: '509번 (대구·경산)',
    summary: '사동·영남대 ↔ 임당역 ↔ 정평역 ↔ 사월역 ↔ 신매역',
    color: '#2563EB', headwayMin: 9, cruiseKmh: 44, count: 5,
    stops: stopSeq(['sadong', 'yu_main', 'yd_5way', 'imdang', 'gs_4way', 'jeongpyeong', 'jungsan3', 'emart_gs', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-894', mode: 'bus', city: 'daegu', cityCode: '22',
    routeNo: '894', name: '894번 (대구·경산)',
    summary: '부호(경일대) ↔ 하양 ↔ 진량 ↔ 영남대 ↔ 경산시장 ↔ 옥산 ↔ 사월 ↔ 신매',
    color: '#1D4ED8', headwayMin: 10, cruiseKmh: 46, count: 5,
    stops: stopSeq(['buho_stn', 'dcu_gate', 'hayang_term', 'jillyang', 'gs_ic', 'hyeonheung', 'apryang', 'joyeong', 'yu_main', 'yd_5way', 'gyeyang', 'gs_cityhall', 'gs_market', 'gs_terminal', 'oksan_cross', 'oksan2', 'pentahills', 'jungsan3', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-719', mode: 'bus', city: 'daegu', cityCode: '22',
    routeNo: '719', name: '719번 (대구·경산)',
    summary: '압량 신대부적 ↔ 영남대 ↔ 임당역 ↔ 정평역 ↔ 사월역 ↔ 신매',
    color: '#2563EB', headwayMin: 11, cruiseKmh: 42, count: 4,
    stops: stopSeq(['apryang', 'joyeong', 'yu_main', 'yd_5way', 'imdang', 'gs_4way', 'jeongpyeong', 'jungsan3', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-609', mode: 'bus', city: 'daegu', cityCode: '22',
    routeNo: '609', name: '609번 (대구·펜타힐즈)',
    summary: '펜타힐즈(중산) ↔ 중산삼거리 ↔ 이마트 경산점 ↔ 사월역 ↔ 신매역',
    color: '#2563EB', headwayMin: 11, cruiseKmh: 40, count: 4,
    stops: stopSeq(['pentahills', 'jungsan3', 'emart_gs', 'sawol', 'siji_cheonma', 'sinmae_sq']),
  },
  {
    id: 'bus-309', mode: 'bus', city: 'daegu', cityCode: '22',
    routeNo: '309', name: '309번 (대구·압량)',
    summary: '압량 신대부적 ↔ 영남대 ↔ 임당 ↔ 정평 ↔ 사월 ↔ 신매광장',
    color: '#2563EB', headwayMin: 11, cruiseKmh: 42, count: 4,
    stops: stopSeq(['apryang', 'joyeong', 'yu_main', 'yd_5way', 'imdang', 'gs_4way', 'jeongpyeong', 'jungsan3', 'emart_gs', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-814', mode: 'bus', city: 'daegu', cityCode: '22',
    routeNo: '814', name: '814번 (대구·하양)',
    summary: '대구대 ↔ 하양역 ↔ 대구가톨릭대 ↔ 부호역(경일대)',
    color: '#1D4ED8', headwayMin: 10, cruiseKmh: 48, count: 4,
    stops: stopSeq(['daegu_univ', 'du_west', 'hayang_stn', 'hayang_term', 'dcu_gate', 'buho_stn']),
  },
  {
    id: 'bus-949', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '949', name: '경산 949번',
    summary: '대구한의대 ↔ 사동 ↔ 옥산지구 ↔ 펜타힐즈 ↔ 사월 ↔ 신매',
    color: '#0D9488', headwayMin: 14, cruiseKmh: 42, count: 4,
    stops: stopSeq(['dhu_campus', 'sadong', 'gyeyang', 'gs_cityhall', 'oksan_cross', 'oksan2', 'pentahills', 'jungsan3', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-399', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '399', name: '경산 399번',
    summary: '자인 ↔ 경산시장 ↔ 홈플러스 ↔ 정평 ↔ 사월 ↔ 신매광장',
    color: '#0D9488', headwayMin: 12, cruiseKmh: 44, count: 4,
    stops: stopSeq(['jain', 'dhu_campus', 'sadong', 'gs_cityhall', 'gs_market', 'homeplus_gs', 'gs_4way', 'jeongpyeong', 'jungsan3', 'sawol', 'sinmae_sq']),
  },
  {
    id: 'bus-gs1', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '경산1', name: '경산1번',
    summary: '경산역 ↔ 옥산 ↔ 정평 ↔ 경산시장 ↔ 영남대 ↔ 압량 ↔ 진량 ↔ 대구대',
    color: '#059669', headwayMin: 13, cruiseKmh: 40, count: 5,
    stops: stopSeq(['gs_station', 'oksan2', 'jeongpyeong', 'gs_4way', 'homeplus_gs', 'gs_market', 'gs_cityhall', 'yd_5way', 'yu_main', 'joyeong', 'apryang', 'hyeonheung', 'jillyang', 'du_west', 'daegu_univ']),
  },
  {
    id: 'bus-gs2', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '경산2', name: '경산2번',
    summary: '백천동 ↔ 사동 ↔ 경산시청 ↔ 경산오거리 ↔ 경산역 ↔ 펜타힐즈 ↔ 사월역',
    color: '#059669', headwayMin: 14, cruiseKmh: 37, count: 4,
    stops: stopSeq(['baekcheon', 'sadong', 'gs_cityhall', 'gs_market', 'gs_terminal', 'gs_station', 'oksan_cross', 'oksan2', 'pentahills', 'jungsan3', 'sawol']),
  },
  {
    id: 'bus-ap1', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '압량1', name: '압량1번',
    summary: '영남대역 ↔ 조영동 ↔ 압량 신대부적 ↔ 압량읍사무소 ↔ 진량',
    color: '#0F766E', headwayMin: 15, cruiseKmh: 39, count: 3,
    stops: stopSeq(['yu_main', 'joyeong', 'apryang', 'hyeonheung', 'gs_ic', 'jillyang']),
  },
  {
    id: 'bus-hy1', mode: 'bus', city: 'gyeongsan', cityCode: '37100',
    routeNo: '하양1', name: '하양1번',
    summary: '부호역(경일대) ↔ 대구가톨릭대 ↔ 하양역 ↔ 대구대 ↔ 진량공단',
    color: '#0F766E', headwayMin: 14, cruiseKmh: 42, count: 3,
    stops: stopSeq(['buho_stn', 'dcu_gate', 'hayang_term', 'hayang_stn', 'du_west', 'daegu_univ', 'jillyang']),
  },
];

export const ALL_ROUTES = [...BUS_ROUTES, ...SUBWAY_LINES];
