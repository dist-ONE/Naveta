import { DEFAULT_CITY, INTERCITY_ID, classifyRoute, registerCityRoutes } from '../config.js';
import { TransitAPI } from '../api.js';
import { t, translateCategory } from '../i18n.js';

const { ref, computed } = Vue;

const stopsCacheKey = (city) => `ctp_cached_stops_v1_${city}`;
const routesCacheKey = (city) => `ctp_cached_routes_v1_${city}`;

export function useTransitState(getMapEngine, currentCityRef, uiCallbacks = {}) {
    const stops = ref([]);
    const dbRoutes = ref([]);
    const liveBuses = ref([]);
    const searchQuery = ref('');
    const isInitialLoading = ref(true);

    const lineCategoryFilter = ref('all');
    const lineSortBy = ref('active');
    const directionFilter = ref('all');
    const selectedLine = ref(null);
    const selectedLineSubTab = ref('stops');
    const selectedLineStops = ref([]);
    const selectedLineTimetables = ref({});
    const timetableStopId = ref('');
    const timetableDayType = ref('weekday');
    const loadingLineDetails = ref(false);

    const selectedStop = ref(null);
    const stopEtas = ref([]);
    const loadingStopEtas = ref(false);

    const inspectedBus = ref(null);
    const followingBusId = ref(null);
    const showStopsOnMap = ref(true);
    const showIntercityRides = ref(false);

    const activeFeedCity = () => currentCityRef?.value || INTERCITY_ID;

    function hydrateCachedAssets(city = activeFeedCity()) {
        if (!city) {
            stops.value = [];
            dbRoutes.value = [];
            return { stops: [], routes: [] };
        }
        try {
            const cachedStops = JSON.parse(localStorage.getItem(stopsCacheKey(city)) || 'null');
            stops.value = Array.isArray(cachedStops) ? cachedStops : [];

            const cachedRoutes = JSON.parse(localStorage.getItem(routesCacheKey(city)) || 'null');
            dbRoutes.value = Array.isArray(cachedRoutes) ? cachedRoutes : [];
            registerCityRoutes(city, dbRoutes.value);

            return { stops: stops.value, routes: dbRoutes.value };
        } catch {
            stops.value = [];
            dbRoutes.value = [];
            return { stops: [], routes: [] };
        }
    }

    function persistAssets(newStops, newRoutes, city = activeFeedCity()) {
        if (!city) return;
        try {
            if (Array.isArray(newStops) && newStops.length > 0) {
                localStorage.setItem(stopsCacheKey(city), JSON.stringify(newStops));
            }
            if (Array.isArray(newRoutes) && newRoutes.length > 0) {
                registerCityRoutes(city, newRoutes);
                localStorage.setItem(routesCacheKey(city), JSON.stringify(newRoutes));
            }
        } catch {
            // Ignore storage quota errors
        }
    }

    function resetForCitySwitch() {
        stops.value = [];
        dbRoutes.value = [];
        liveBuses.value = [];
        isInitialLoading.value = true;
        searchQuery.value = '';
        lineCategoryFilter.value = 'all';
        directionFilter.value = 'all';
        selectedLine.value = null;
        selectedLineStops.value = [];
        selectedLineTimetables.value = {};
        timetableStopId.value = '';
        selectedStop.value = null;
        stopEtas.value = [];
        inspectedBus.value = null;
        followingBusId.value = null;
    }

    const vehicleCountsByCategory = computed(() => {
        const city = activeFeedCity();
        const counts = {
            all: 0,
            bus: 0,
            trolley: 0,
            tram: 0,
            metro: 0,
            night: 0,
            coach: 0,
            train: 0
        };
        liveBuses.value.forEach(b => {
            const key = String(b.routeName || '').trim().toUpperCase();
            if (!key || key === 'UNKNOWN') return;
            counts.all += 1;
            const meta = classifyRoute(key, b.route_type ?? null, '', city);
            if (Object.prototype.hasOwnProperty.call(counts, meta.type)) {
                counts[meta.type] += 1;
            }
        });
        return counts;
    });

    const allLines = computed(() => {
        const city = activeFeedCity();
        const counts = {};
        liveBuses.value.forEach(b => {
            const key = String(b.routeName || '').trim().toUpperCase();
            if (key && key !== 'UNKNOWN') counts[key] = (counts[key] || 0) + 1;
        });

        const routeMap = new Map();
        dbRoutes.value.forEach(r => {
            const key = String(r.name || '').trim().toUpperCase();
            if (!key) return;
            const meta = classifyRoute(key, r.route_type, r.long_name, city);
            routeMap.set(key, {
                ...meta,
                categoryLabel: translateCategory(meta.category),
                activeCount: counts[key] || 0
            });
        });

        Object.keys(counts).forEach(key => {
            if (!routeMap.has(key)) {
                const meta = classifyRoute(key, null, '', city);
                routeMap.set(key, {
                    ...meta,
                    categoryLabel: translateCategory(meta.category),
                    activeCount: counts[key]
                });
            }
        });

        let list = Array.from(routeMap.values());
        if (lineCategoryFilter.value !== 'all') {
            list = list.filter(l => l.type === lineCategoryFilter.value);
        }
        if (searchQuery.value.trim()) {
            const q = searchQuery.value.toLowerCase();
            list = list.filter(l => l.name.toLowerCase().includes(q) || l.route.toLowerCase().includes(q));
        }
        if (lineSortBy.value === 'active') {
            list.sort((a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name, undefined, { numeric: true }));
        } else {
            list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        }
        return list;
    });

    const directionVehicleCounts = computed(() => {
        const target = (selectedLine.value && selectedLine.value.name)
            ? String(selectedLine.value.name).trim().toUpperCase()
            : null;
        let tur = 0;
        let retur = 0;
        liveBuses.value.forEach(b => {
            const name = String(b.routeName || '').trim().toUpperCase();
            if (!name || name === 'UNKNOWN') return;
            if (target && name !== target) return;
            if (Number(b.directionId) === 1) retur++;
            else tur++;
        });
        return { all: tur + retur, tur, retur };
    });

    const filteredStops = computed(() => {
        if (!searchQuery.value.trim()) return stops.value.slice(0, 120);
        const q = searchQuery.value.toLowerCase();
        return stops.value.filter(s => s.name && s.name.toLowerCase().includes(q)).slice(0, 120);
    });

    const uniqueStopLines = computed(() => {
        const seen = new Set();
        const list = [];
        stopEtas.value.forEach(eta => {
            const r = String(eta.route_name || '').trim();
            if (r && r !== 'Unknown' && !seen.has(r.toUpperCase())) {
                seen.add(r.toUpperCase());
                list.push(eta);
            }
        });
        return list;
    });

    const currentTimetableStationName = computed(() => {
        if (!timetableStopId.value) return selectedLineStops.value.length > 0 ? selectedLineStops.value[0].name : t('departureTerminal');
        const st = selectedLineStops.value.find(s => String(s.id) === String(timetableStopId.value));
        return st ? st.name : t('selectedStationLabel');
    });

    const generatedTimetable = computed(() => {
        if (!selectedLine.value) return [];
        const line = selectedLine.value;
        const targetStopId = String(timetableStopId.value || (selectedLineStops.value[0]?.id) || '');
        const exactTimes = selectedLineTimetables.value[targetStopId];

        if (exactTimes && exactTimes.length > 0) {
            const byHour = new Map();
            exactTimes.forEach(hhmm => {
                const [hh, mm] = hhmm.split(':');
                if (!byHour.has(hh)) byHour.set(hh, []);
                byHour.get(hh).push(mm);
            });
            return Array.from(byHour.keys()).sort().map(hh => ({
                hour: hh, minutes: byHour.get(hh), isCurrentHour: new Date().getHours() === parseInt(hh, 10)
            }));
        }

        const stopIndex = Math.max(0, selectedLineStops.value.findIndex(s => String(s.id) === targetStopId));
        const offsetMinutes = stopIndex * 2;
        const startHour = parseInt((line.first || '05:15').split(':')[0], 10) || 5;
        const endHour = parseInt((line.last || '23:15').split(':')[0], 10) || 23;
        const rows = [];

        for (let h = startHour; h <= endHour; h++) {
            const isPeak = (h >= 7 && h <= 9) || (h >= 15 && h <= 18);
            let interval = isPeak ? (line.peakMin || 9) : (line.offPeakMin || 16);
            if (timetableDayType.value === 'weekend') interval = Math.round(interval * 1.4);

            const mins = [];
            for (let m = (offsetMinutes % interval); m < 60; m += interval) mins.push(String(m).padStart(2, '0'));
            rows.push({ hour: String(h).padStart(2, '0'), minutes: mins, isCurrentHour: new Date().getHours() === h });
        }
        return rows;
    });

    async function setDirectionFilter(dir) {
        directionFilter.value = dir;
        const engine = getMapEngine();
        if (engine) {
            await engine.setDirectionFilter(dir);
        }
    }

    async function selectLine(lineObj, toggleIfSame = true, fitMap = true) {
        if (!lineObj || !lineObj.name) return;
        const city = activeFeedCity();
        if (toggleIfSame && selectedLine.value?.name === lineObj.name) {
            clearSelectedLine();
            return;
        }
        const engine = getMapEngine();
        directionFilter.value = 'all';
        if (engine) engine.directionFilter = 'all';
        selectedLine.value = lineObj;
        selectedLineSubTab.value = 'stops';
        loadingLineDetails.value = true;
        if (uiCallbacks.onLineSelected) uiCallbacks.onLineSelected(lineObj);

        try {
            const [geomStops, backendDetails] = await Promise.all([
                engine ? engine.drawRouteLines(lineObj.name, true, fitMap) : Promise.resolve([]),
                TransitAPI.getLineDetails(lineObj.name, city)
            ]);

            if (activeFeedCity() !== city) return;
            if (!selectedLine.value || selectedLine.value.name !== lineObj.name) return;

            const lineStops = backendDetails?.stops?.length > 0 ? backendDetails.stops : (geomStops || []);
            selectedLineTimetables.value = backendDetails?.timetables || {};
            selectedLineStops.value = lineStops;

            if (engine) await engine.setRouteFilter(lineObj.name, lineStops);

            if (selectedLine.value && selectedLine.value.name === lineObj.name && lineStops.length >= 2) {
                selectedLine.value = { ...selectedLine.value, route: `${lineStops[0].name} ↔ ${lineStops[lineStops.length - 1].name}` };
            }
            if (lineStops.length > 0) timetableStopId.value = String(lineStops[0].id);
        } finally {
            loadingLineDetails.value = false;
        }
    }

    async function selectLineFromStop(routeName) {
        const city = activeFeedCity();
        const existing = allLines.value.find(l => l.name.toLowerCase() === String(routeName).toLowerCase());
        const lineObj = existing || classifyRoute(routeName, null, '', city);
        const currentStopId = selectedStop.value ? String(selectedStop.value.id) : '';
        await selectLine(lineObj, false, true);
        if (currentStopId) {
            timetableStopId.value = currentStopId;
        }
    }

    function clearSelectedLine() {
        selectedLine.value = null;
        selectedLineStops.value = [];
        selectedLineTimetables.value = {};
        directionFilter.value = 'all';
        const engine = getMapEngine();
        if (engine) {
            engine.directionFilter = 'all';
            engine.setRouteFilter(null);
        }
    }

    async function selectStop(stopObj) {
        const city = activeFeedCity();
        selectedLine.value = null;
        selectedLineStops.value = [];
        selectedStop.value = stopObj;
        loadingStopEtas.value = true;
        stopEtas.value = [];
        if (uiCallbacks.onStopSelected) uiCallbacks.onStopSelected(stopObj);

        const engine = getMapEngine();
        if (engine) {
            engine.highlightStop(stopObj.id);
            engine.flyTo(stopObj.lat, stopObj.lon, city === INTERCITY_ID ? 10 : 15);
        }

        try {
            const etas = await TransitAPI.getStopEtas(stopObj.id, city).catch(() => []);
            if (activeFeedCity() !== city) return;

            const geomRoutes = engine ? engine.findActiveRoutesPassingStop(stopObj) : [];
            const existingRouteNames = new Set(etas.filter(e => e.route_name !== 'Unknown').map(e => String(e.route_name).toUpperCase()));

            geomRoutes.forEach(rName => {
                if (!existingRouteNames.has(String(rName).toUpperCase())) {
                    existingRouteNames.add(String(rName).toUpperCase());
                    etas.push({ route_name: rName, trip_id: null, direction_id: null, eta_minutes: 'Live', eta_seconds: 888888 });
                }
            });

            stopEtas.value = etas;
            const uniqueRoutes = Array.from(existingRouteNames);
            if (engine) {
                engine.routeLinesLayer.clearLayers();
                engine.setAllowedRoutes(uniqueRoutes);
                uniqueRoutes.forEach(rName => engine.drawRouteLines(rName, false, false));
            }
        } finally {
            loadingStopEtas.value = false;
        }
    }

    async function refreshCurrentStop() {
        const city = activeFeedCity();
        if (!selectedStop.value) return;
        loadingStopEtas.value = true;
        try {
            stopEtas.value = await TransitAPI.getStopEtas(selectedStop.value.id, city);
        } finally {
            loadingStopEtas.value = false;
        }
    }

    function clearSelectedStop() {
        selectedStop.value = null;
        stopEtas.value = [];
        const engine = getMapEngine();
        if (engine) {
            engine.highlightStop(null);
            engine.setAllowedRoutes(null);
            if (!selectedLine.value) engine.routeLinesLayer.clearLayers();
        }
    }

    function openTimetableForStop(stopObj) {
        timetableStopId.value = String(stopObj.id);
        selectedLineSubTab.value = 'timetable';
    }

    function closeBusInspector() {
        inspectedBus.value = null;
        followingBusId.value = null;
        const engine = getMapEngine();
        if (engine) {
            engine.selectedBusId = null;
            engine.followedBusId = null;
            engine.requestCanvasRedraw();
        }
    }

    function toggleFollowBus(bus) {
        const engine = getMapEngine();
        if (followingBusId.value === bus.id) {
            followingBusId.value = null;
            if (engine) engine.followedBusId = null;
        } else {
            followingBusId.value = bus.id;
            if (engine) {
                engine.followedBusId = bus.id;
                engine.flyTo(bus.lat, bus.lon, activeFeedCity() === INTERCITY_ID ? 9 : 16);
            }
        }
    }

    function setStopMarkersVisibility(visible) {
        showStopsOnMap.value = Boolean(visible);
        const engine = getMapEngine();
        if (!engine) return;
        engine.showStopsEnabled = showStopsOnMap.value;
        engine.applyStopVisibility();
    }

    function toggleStopMarkersVisibility() {
        setStopMarkersVisibility(!showStopsOnMap.value);
    }

    function setIntercityRidesVisibility(visible) {
        showIntercityRides.value = Boolean(visible);
        if (!showIntercityRides.value && !currentCityRef?.value) {
            closeBusInspector();
        }
        const engine = getMapEngine();
        if (engine) {
            engine.setIntercityRidesVisibility(showIntercityRides.value);
        }
    }

    function toggleIntercityRides() {
        setIntercityRidesVisibility(!showIntercityRides.value);
    }

    return {
        stops, dbRoutes, liveBuses, searchQuery, isInitialLoading, lineCategoryFilter, lineSortBy, directionFilter,
        selectedLine, selectedLineSubTab, selectedLineStops, timetableStopId, timetableDayType, loadingLineDetails,
        selectedStop, stopEtas, loadingStopEtas, inspectedBus, followingBusId, showStopsOnMap, showIntercityRides,
        vehicleCountsByCategory, allLines, directionVehicleCounts, filteredStops, uniqueStopLines,
        currentTimetableStationName, generatedTimetable,
        classifyRoute: (shortName, gtfsType = null, longName = '') => classifyRoute(shortName, gtfsType, longName, activeFeedCity() || DEFAULT_CITY),
        hydrateCachedAssets, persistAssets, resetForCitySwitch, setDirectionFilter,
        selectLine, selectLineFromStop, clearSelectedLine, selectStop, refreshCurrentStop, clearSelectedStop,
        openTimetableForStop, closeBusInspector, toggleFollowBus,
        setStopMarkersVisibility, toggleStopMarkersVisibility,
        setIntercityRidesVisibility, toggleIntercityRides
    };
}