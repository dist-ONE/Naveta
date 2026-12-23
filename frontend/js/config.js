const NATIVE_APP_HOST = '92.5.15.145';
const PROXY_PORTS = ['', '80', '443', '8080'];

const { protocol, hostname, port, host } = window.location;
const isNativeApp = window.Capacitor !== undefined || protocol === 'capacitor:';
const isBehindProxy = !isNativeApp && hostname && PROXY_PORTS.includes(port);
const directHost = isNativeApp ? NATIVE_APP_HOST : (hostname || 'localhost');
const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';

export const API_BASE = isBehindProxy ? `${protocol}//${host}` : `http://${directHost}:8000`;
export const WS_BASE = isBehindProxy ? `${wsProtocol}//${host}` : `ws://${directHost}:8000`;
export const OSRM_BASE = isBehindProxy ? `${protocol}//${host}/osrm` : `http://${directHost}:5000`;

export const DEFAULT_CITY = 'cluj';
export const INTERCITY_ID = 'intercity';
export const CITY_STORAGE_KEY = 'transit_selected_city_v1';
export const STARTUP_MODE_KEY = 'transit_startup_mode_v1';

const CLUJ_TROLLEY_LINES = new Set(['1', '2', '3', '4', '5', '6', '7', '10', '14', '23', '25']);
const CLUJ_TRAM_LINES = new Set(['100', '101', '102']);
const IASI_TRAM_LINES = new Set(['1', '3', '6', '7', '8', '9', '11', '13']);

const cityRouteMetaRegistry = new Map();

export function registerCityRoutes(city, routesList) {
    if (!Array.isArray(routesList)) return;
    const cityKey = String(city || DEFAULT_CITY).toLowerCase();
    for (const r of routesList) {
        const name = String(r?.name || r?.route_short_name || '').trim().toUpperCase();
        if (!name) continue;
        cityRouteMetaRegistry.set(`${cityKey}:${name}`, {
            route_type: r.route_type !== undefined && r.route_type !== null ? Number(r.route_type) : null,
            long_name: r.long_name || ''
        });
    }
}

export function classifyRoute(shortName, gtfsType = null, longName = '', city = DEFAULT_CITY) {
    const name = String(shortName || '').trim().toUpperCase();
    const cityKey = String(city || DEFAULT_CITY).toLowerCase();
    const registered = cityRouteMetaRegistry.get(`${cityKey}:${name}`)
        || cityRouteMetaRegistry.get(`${INTERCITY_ID}:${name}`);

    const resolvedType = (gtfsType !== null && gtfsType !== undefined)
        ? Number(gtfsType)
        : (registered?.route_type ?? null);
    const resolvedLongName = longName || registered?.long_name || '';

    const isCluj = cityKey === 'cluj';
    const isIasi = cityKey === 'iasi';

    let type = 'bus';
    let category = 'Urban Bus';
    let color = '#059669'; // Emerald Green for Urban Buses

    if (resolvedType === 2 || /^(IRN|IR|IC|RE|R)\s?\d+/.test(name)) {
        type = 'train';
        category = 'Intercity Train';
        color = '#dc2626'; // Crimson Red for Trains
    } else if (resolvedType === 200 || cityKey === INTERCITY_ID) {
        type = 'coach';
        category = 'Intercity Bus';
        color = '#4f46e5'; // Indigo for Intercity Buses
    } else if (
        resolvedType === 0 ||
        (isCluj && CLUJ_TRAM_LINES.has(name)) ||
        (isIasi && IASI_TRAM_LINES.has(name))
    ) {
        type = 'tram';
        category = 'Tram';
        color = '#d97706'; // Amber Gold for Trams
    } else if (resolvedType === 11 || (isCluj && CLUJ_TROLLEY_LINES.has(name))) {
        type = 'trolley';
        category = 'Trolleybus';
        color = '#0284c7'; // Ocean Blue for Trolleybuses
    } else if (resolvedType === 1) {
        type = 'metro';
        category = 'Metro';
        color = '#7c3aed'; // Purple for Metro/Subway
    } else if (name.endsWith('N') || (cityKey === 'bucharest' && name.startsWith('N'))) {
        type = 'night';
        category = 'Night Bus';
        color = '#334155'; // Slate for Night Buses
    } else if (
        (isCluj && name.startsWith('M')) ||
        (isIasi && /^[1-9]\d{2}[A-Z]?$/.test(name)) ||
        (cityKey === 'bucharest' && name.startsWith('R'))
    ) {
        type = 'metro';
        category = 'Metro';
        color = '#7c3aed'; // Purple for Metropolitan / Metro lines
    }

    return {
        name,
        type,
        category,
        route: resolvedLongName || `Line ${name}`,
        color,
        first: name.endsWith('N') ? '23:15' : '05:15',
        last: name.endsWith('N') ? '04:45' : '23:15',
        peakMin: type === 'trolley' ? 6 : 9,
        offPeakMin: type === 'trolley' ? 12 : 16
    };
}