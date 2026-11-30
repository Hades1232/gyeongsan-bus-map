import {
  REGION_CODES,
  searchTagoRoutes,
  fetchTagoRouteStops,
  fetchLiveBusesSmart,
  fetchTagoStopArrivals,
  fetchTagoNearbyStops,
  searchTagoStopsByName,
  getApiCatalog,
} from './publicApi.mjs';
import {
  fetchDaeguMetroGeometry,
  fetchBusRouteShape,
  snapPointsToRoads,
} from './geometryService.mjs';

export function getEffectiveDataKey(req) {
  const headerKey = req.headers?.['x-data-go-kr-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 8) {
    return headerKey.trim();
  }
  return (process.env.DATA_GO_KR_KEY || '').trim();
}

export function sendJson(res, statusCode, payload, cacheControl = 'no-store') {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
  });
  res.end(body);
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    if (chunks.reduce((acc, c) => acc + c.length, 0) > 256 * 1024) break;
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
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

    if (pathname === '/api/metro/geometry') {
      const data = await fetchDaeguMetroGeometry();
      const cacheHdr = data.live
        ? 'public, s-maxage=86400, stale-while-revalidate=604800'
        : 'no-store';
      return sendJson(res, 200, data, cacheHdr);
    }

    if (pathname === '/api/route-geometry') {
      const body = await readJsonBody(req);
      const pts = Array.isArray(body?.points) ? body.points.slice(0, 180) : [];
      const data = await snapPointsToRoads(pts);
      return sendJson(res, 200, data, 'no-store');
    }

    const hasCustomKey = typeof req.headers?.['x-data-go-kr-key'] === 'string' && req.headers['x-data-go-kr-key'].trim().length > 8;
    const cdnCache = (sMaxAge, swr = 0, allow = true) => {
      if (!allow || hasCustomKey) return 'private, no-store';
      return `public, s-maxage=${sMaxAge}${swr > 0 ? `, stale-while-revalidate=${swr}` : ''}`;
    };

    if (pathname === '/api/buses/routes') {
      const query = (params.get('query') || '').trim();
      const city = (params.get('city') || 'all').trim();
      const data = await searchTagoRoutes({ serviceKey, query, city });
      return sendJson(res, 200, data, cdnCache(600, 3600, Boolean(data.live && data.routes?.length)));
    }

    if (pathname === '/api/buses/stops') {
      const cityCode = params.get('cityCode') || REGION_CODES.gyeongsan.tagoCityCode;
      const routeId = params.get('routeId') || '';
      const data = await fetchTagoRouteStops({ serviceKey, cityCode, routeId });
      return sendJson(res, 200, data, cdnCache(3600, 86400, Boolean(data.live && data.stops?.length)));
    }

    if (pathname === '/api/buses/route-shape') {
      const cityCode = params.get('cityCode') || REGION_CODES.gyeongsan.tagoCityCode;
      const routeId = params.get('routeId') || '';
      const routeNo = (params.get('routeNo') || '').trim();
      const data = await fetchBusRouteShape({ serviceKey, cityCode, routeId, routeNo });
      return sendJson(res, 200, data, cdnCache(43200, 86400, Boolean(data.live)));
    }

    if (pathname === '/api/buses/nearby-stops') {
      const lat = params.get('lat');
      const lng = params.get('lng');
      const data = await fetchTagoNearbyStops({ serviceKey, lat, lng });
      return sendJson(res, 200, data, cdnCache(1800, 86400, Boolean(data.live && data.stops?.length)));
    }

    if (pathname === '/api/buses/stop-search') {
      const query = (params.get('query') || '').trim();
      const city = (params.get('city') || 'all').trim();
      const data = await searchTagoStopsByName({ serviceKey, query, city });
      return sendJson(res, 200, data, cdnCache(600, 3600, Boolean(data.live && data.stops?.length)));
    }

    if (pathname === '/api/buses/live') {
      const city = params.get('city') || 'gyeongsan';
      const cityCode =
        params.get('cityCode') ||
        (city === 'daegu' ? REGION_CODES.daegu.tagoCityCode : REGION_CODES.gyeongsan.tagoCityCode);
      const routeId = params.get('routeId') || '';
      const routeNo = (params.get('routeNo') || '').trim();
      const locked = params.get('locked') === '1';
      const activeParam = (params.get('active') || '').trim();
      const activeCandidates = activeParam
        ? activeParam
            .split(',')
            .map((pair) => {
              const [cc, rid] = pair.split(':');
              return cc && rid ? { cityCode: cc.trim(), routeId: rid.trim() } : null;
            })
            .filter(Boolean)
            .slice(0, 2)
        : [];

      if (!serviceKey) {
        return sendJson(res, 200, {
          live: false,
          source: 'SIMULATION',
          buses: [],
          message: '공공데이터포털 API 키가 설정되지 않아 시뮬레이션 모드로 동작합니다.',
        });
      }

      const preferUltra = process.env.ENABLE_ULTRA_PRECISION_API !== 'false';
      const data = await fetchLiveBusesSmart({
        serviceKey,
        city,
        cityCode,
        routeId,
        routeNo,
        preferUltra,
        locked,
        activeCandidates,
      });
      const isUltra = data.source === 'ULTRA_GNSS';
      const cacheHdr = cdnCache(
        isUltra ? 4 : 10,
        isUltra ? 4 : 5,
        Boolean(data.live && !data.diag?.quotaExceeded)
      );
      return sendJson(res, 200, data, cacheHdr);
    }

    if (pathname === '/api/buses/arrivals') {
      const cityCode = params.get('cityCode') || REGION_CODES.gyeongsan.tagoCityCode;
      const nodeId = params.get('nodeId') || '';
      if (!serviceKey || !nodeId) {
        return sendJson(res, 200, { live: false, source: 'SIMULATION', arrivals: [] });
      }
      const data = await fetchTagoStopArrivals({ serviceKey, cityCode, nodeId });
      return sendJson(res, 200, data, cdnCache(15, 10, Boolean(data.live && !data.error && !data.quotaExceeded)));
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
