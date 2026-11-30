import {
  REGION_CODES,
  searchTagoRoutes,
  fetchTagoRouteStops,
  fetchTagoBusLocations,
  fetchUltraPrecisionBuses,
  fetchTagoStopArrivals,
  fetchTagoNearbyStops,
  getApiCatalog,
} from './publicApi.mjs';

export function getEffectiveDataKey(req) {
  const headerKey = req.headers?.['x-data-go-kr-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 8) {
    return headerKey.trim();
  }
  return (process.env.DATA_GO_KR_KEY || '').trim();
}

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Node http.Server 및 Vercel Serverless Function 공용 API 핸들러
 */
export async function dispatchApiRequest(req, res, forcedPath = null) {
  const urlObj = new URL(req.url || '/', `http://${req.headers?.host || 'localhost'}`);
  const pathname = forcedPath || urlObj.pathname;
  const params = urlObj.searchParams;
  const serviceKey = getEffectiveDataKey(req);

  try {
    if (pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'daegu-transit-live',
        timestamp: new Date().toISOString(),
        regions: REGION_CODES,
      });
    }

    if (pathname === '/api/config') {
      const kakaoJsKey = (process.env.KAKAO_JS_KEY || '').trim();
      const hasDataKey = Boolean((process.env.DATA_GO_KR_KEY || '').trim());
      return sendJson(res, 200, {
        kakaoJsKey,
        hasKakaoKey: Boolean(kakaoJsKey),
        hasDataKey,
        ultraPrecisionEnabled: process.env.ENABLE_ULTRA_PRECISION_API !== 'false',
        regions: REGION_CODES,
        apiCatalog: getApiCatalog(),
      });
    }

    if (pathname === '/api/buses/routes') {
      const query = (params.get('query') || '').trim();
      const city = (params.get('city') || 'all').trim();
      const data = await searchTagoRoutes({ serviceKey, query, city });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/buses/stops') {
      const cityCode = params.get('cityCode') || REGION_CODES.gyeongsan.tagoCityCode;
      const routeId = params.get('routeId') || '';
      const data = await fetchTagoRouteStops({ serviceKey, cityCode, routeId });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/buses/nearby-stops') {
      const lat = params.get('lat');
      const lng = params.get('lng');
      const data = await fetchTagoNearbyStops({ serviceKey, lat, lng });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/buses/live') {
      const city = params.get('city') || 'gyeongsan';
      const cityCode =
        params.get('cityCode') ||
        (city === 'daegu' ? REGION_CODES.daegu.tagoCityCode : REGION_CODES.gyeongsan.tagoCityCode);
      const routeId = params.get('routeId') || '';
      const routeNo = params.get('routeNo') || '';

      if (!serviceKey) {
        return sendJson(res, 200, {
          live: false,
          source: 'SIMULATION',
          buses: [],
          message: '공공데이터포털 API 키가 설정되지 않아 시뮬레이션 모드로 동작합니다.',
        });
      }

      const preferUltra = process.env.ENABLE_ULTRA_PRECISION_API !== 'false';
      if (preferUltra && routeNo) {
        const ultra = await fetchUltraPrecisionBuses({ serviceKey, city, routeNo });
        if (ultra.live && ultra.buses.length > 0) {
          return sendJson(res, 200, ultra);
        }
      }

      if (routeId) {
        const tago = await fetchTagoBusLocations({ serviceKey, cityCode, routeId });
        return sendJson(res, 200, tago);
      }

      return sendJson(res, 200, { live: false, source: 'NONE', buses: [] });
    }

    if (pathname === '/api/buses/arrivals') {
      const cityCode = params.get('cityCode') || REGION_CODES.gyeongsan.tagoCityCode;
      const nodeId = params.get('nodeId') || '';
      if (!serviceKey || !nodeId) {
        return sendJson(res, 200, { live: false, source: 'SIMULATION', arrivals: [] });
      }
      const data = await fetchTagoStopArrivals({ serviceKey, cityCode, nodeId });
      return sendJson(res, 200, data);
    }

    return sendJson(res, 404, { error: 'API 경로를 찾을 수 없습니다.' });
  } catch (err) {
    console.error(`[API Error ${pathname}]`, err);
    return sendJson(res, 502, {
      live: false,
      error: err.message || '공공 API 조회 중 오류가 발생했습니다.',
    });
  }
}
