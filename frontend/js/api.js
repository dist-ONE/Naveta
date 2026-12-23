import { API_BASE, DEFAULT_CITY, OSRM_BASE } from './config.js';

function withCity(url, city = DEFAULT_CITY) {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}city=${encodeURIComponent(city || DEFAULT_CITY)}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

export const TransitAPI = {
    async getCities() {
        const res = await fetchWithTimeout(`${API_BASE}/api/cities`, {}, 10000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    },

    async getStops(city = DEFAULT_CITY) {
        const res = await fetchWithTimeout(withCity(`${API_BASE}/api/stops`, city), {}, 15000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return data.stops || [];
    },

    async getActiveRoutes(city = DEFAULT_CITY) {
        try {
            const res = await fetchWithTimeout(withCity(`${API_BASE}/api/routes`, city), {}, 12000);
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data.routes) && data.routes.length > 0) return data.routes;
            }
        } catch {
            // Fallback to live buses
        }

        const res = await fetchWithTimeout(withCity(`${API_BASE}/api/live_buses`, city), {}, 10000);
        if (!res.ok) return [];
        const data = await res.json();
        const seen = new Set();
        const list = [];

        (data.buses || []).forEach(b => {
            if (b.route_name && !seen.has(b.route_name)) {
                seen.add(b.route_name);
                list.push({ route_id: b.route_name, name: b.route_name, long_name: '', route_type: null });
            }
        });
        return list;
    },

    async getLineDetails(routeName, city = DEFAULT_CITY) {
        const res = await fetchWithTimeout(
            withCity(`${API_BASE}/api/line_details/${encodeURIComponent(routeName)}`, city),
            {},
            12000
        );
        if (!res.ok) return null;
        return res.json();
    },

    async getStopEtas(stopId, city = DEFAULT_CITY) {
        const res = await fetchWithTimeout(
            withCity(`${API_BASE}/api/etas?stop_id=${encodeURIComponent(stopId)}`, city),
            {},
            12000
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return data.etas || [];
    },

    async getShape(shapeId, city = DEFAULT_CITY) {
        const res = await fetchWithTimeout(
            withCity(`${API_BASE}/api/shapes/${encodeURIComponent(shapeId)}`, city),
            {},
            12000
        );
        if (!res.ok) return null;
        return res.json();
    },

    async getRouteShapes(routeName, city = DEFAULT_CITY) {
        const res = await fetchWithTimeout(
            withCity(`${API_BASE}/api/route_shapes/${encodeURIComponent(routeName)}`, city),
            {},
            12000
        );
        if (!res.ok) return [];
        const data = await res.json();
        return data.shapes || [];
    },

    async getFastestRoute(startStopId, endStopId, city = DEFAULT_CITY, { departAt = null, arriveBy = null } = {}) {
        const times = (departAt ? `&depart_at=${Math.ceil(departAt)}` : '') + (arriveBy ? `&arrive_by=${Math.floor(arriveBy)}` : '');
        const url = withCity(
            `${API_BASE}/api/route?start_stop=${encodeURIComponent(String(startStopId))}&end_stop=${encodeURIComponent(String(endStopId))}${times}`,
            city
        );
        const res = await fetchWithTimeout(url, {}, 20000);
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.detail || "No transit connection found between these stations.");
        }
        return res.json();
    },

    async getRouteGeometry(routeName, startStopId, endStopId, city = DEFAULT_CITY) {
        const url = withCity(
            `${API_BASE}/api/route_geometry?route_name=${encodeURIComponent(routeName)}&start_stop=${encodeURIComponent(startStopId)}&end_stop=${encodeURIComponent(endStopId)}`,
            city
        );
        const res = await fetchWithTimeout(url, {}, 12000);
        if (!res.ok) return [];
        const data = await res.json();
        return data.shape || [];
    },

    async searchCityAddress(query, center = [46.7712, 23.6236], cityName = 'Cluj-Napoca') {
        const clean = (query || '').trim();
        if (clean.length < 2) return [];

        const [centerLat, centerLon] = Array.isArray(center) && center.length >= 2
            ? center
            : [46.7712, 23.6236];

        const latPad = 0.16;
        const lonPad = 0.22;
        const bbox = {
            minLon: centerLon - lonPad,
            minLat: centerLat - latPad,
            maxLon: centerLon + lonPad,
            maxLat: centerLat + latPad
        };

        const results = [];
        const seen = new Set();
        const bboxStr = `${bbox.minLon},${bbox.minLat},${bbox.maxLon},${bbox.maxLat}`;

        try {
            const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(clean)}&lat=${centerLat}&lon=${centerLon}&bbox=${bboxStr}&limit=6`;
            const res = await fetchWithTimeout(photonUrl, {}, 6000);
            if (res.ok) {
                const data = await res.json();
                (data.features || []).forEach((feature, idx) => {
                    const [lon, lat] = feature.geometry?.coordinates || [];
                    const props = feature.properties || {};
                    if (lat === undefined || lon === undefined) return;

                    const streetLine = props.street
                        ? `${props.street}${props.housenumber ? ' ' + props.housenumber : ''}`
                        : null;
                    const parts = [props.name, streetLine, props.district || props.city || cityName].filter(Boolean);
                    const label = [...new Set(parts)].join(', ');

                    if (label && !seen.has(label.toLowerCase())) {
                        seen.add(label.toLowerCase());
                        results.push({
                            place_id: `ph-${props.osm_id || idx}-${lat.toFixed(5)}`,
                            display_name: label,
                            lat: String(lat),
                            lon: String(lon)
                        });
                    }
                });
            }
        } catch {
            // Fallback to Nominatim below
        }

        if (results.length < 3) {
            try {
                const viewbox = `${bbox.minLon},${bbox.maxLat},${bbox.maxLon},${bbox.minLat}`;
                const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(clean)}&viewbox=${viewbox}&bounded=1&limit=5&addressdetails=1`;
                const res = await fetchWithTimeout(nomUrl, { headers: { 'Accept-Language': 'ro,en' } }, 6000);
                if (res.ok) {
                    const data = await res.json();
                    (data || []).forEach(item => {
                        if (item.display_name && !seen.has(item.display_name.toLowerCase())) {
                            seen.add(item.display_name.toLowerCase());
                            results.push(item);
                        }
                    });
                }
            } catch {
                // Ignore geocoding network failures
            }
        }

        return results.slice(0, 6);
    },

    async getRoadPathOSRM(startLat, startLon, endLat, endLon) {
        if (Math.abs(startLat - endLat) < 0.0001 && Math.abs(startLon - endLon) < 0.0001) {
            return [[startLat, startLon], [endLat, endLon]];
        }
        const url = `${OSRM_BASE}/route/v1/driving/${startLon},${startLat};${endLon},${endLat}?overview=full&geometries=geojson`;
        try {
            const res = await fetchWithTimeout(url, {}, 8000);
            if (!res.ok) return [[startLat, startLon], [endLat, endLon]];
            const data = await res.json();
            if (data.routes && data.routes.length > 0) {
                return data.routes[0].geometry.coordinates.map(c => [c[1], c[0]]);
            }
        } catch {
            // Fallback to straight line on timeout
        }
        return [[startLat, startLon], [endLat, endLon]];
    }
};