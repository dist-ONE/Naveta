import { CITY_STORAGE_KEY, DEFAULT_CITY, INTERCITY_ID, STARTUP_MODE_KEY, registerCityRoutes } from './config.js';
import { TransitMapEngine } from './mapEngine.js';
import { useTransitState } from './composables/useTransitState.js';
import { useRoutePlanner } from './composables/useRoutePlanner.js';
import { TransitAPI } from './api.js';
import { currentLang, setLanguage, t, translateCategory, translateStatus } from './i18n.js';

const { createApp, ref, computed, nextTick, onMounted, onUnmounted } = Vue;

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const FALLBACK_CITY_LIST = [
    { id: 'cluj', name: 'Cluj-Napoca', timezone: 'Europe/Bucharest', center: [46.7712, 23.6236], zoom: 13, has_live_tracking: true, is_intercity: false, is_ready: true },
    { id: 'iasi', name: 'Iași', timezone: 'Europe/Bucharest', center: [47.1585, 27.6014], zoom: 13, has_live_tracking: true, is_intercity: false, is_ready: true },
    { id: 'botosani', name: 'Botoșani', timezone: 'Europe/Bucharest', center: [47.7487, 26.6695], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true },
    { id: 'suceava', name: 'Suceava', timezone: 'Europe/Bucharest', center: [47.6514, 26.2556], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true },
    { id: 'bucharest', name: 'Bucharest', timezone: 'Europe/Bucharest', center: [44.4268, 26.1025], zoom: 12, has_live_tracking: true, is_intercity: false, is_ready: true },
    { id: 'brasov', name: 'Brașov', timezone: 'Europe/Bucharest', center: [45.6427, 25.5887], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true },
    { id: 'timisoara', name: 'Timișoara', timezone: 'Europe/Bucharest', center: [45.7489, 21.2087], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true },
    { id: 'oradea', name: 'Oradea', timezone: 'Europe/Bucharest', center: [47.0465, 21.9189], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true },
    { id: 'sibiu', name: 'Sibiu', timezone: 'Europe/Bucharest', center: [45.7983, 24.1256], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true },
    { id: 'constanta', name: 'Constanța', timezone: 'Europe/Bucharest', center: [44.1598, 28.6348], zoom: 13, has_live_tracking: false, is_intercity: false, is_ready: true }
];

createApp({
    setup() {
        const activeTab = ref('lines');
        const isDark = ref(false);
        const connectionError = ref(false);
        const mobileSheetState = ref('half');
        const mobileSheetRef = ref(null);
        const sheetTranslateY = ref(0);
        const isDraggingSheet = ref(false);
        const settingsOpen = ref(false);
        const isMapTilesLoading = ref(true);
        const isWaitingForVehicles = ref(true);

        const startupMode = ref(localStorage.getItem(STARTUP_MODE_KEY) || 'last_city');

        const allCitiesRaw = ref([...FALLBACK_CITY_LIST]);
        const cities = computed(() =>
            allCitiesRaw.value.filter(c => !c.is_intercity && c.id !== INTERCITY_ID)
        );

        const savedCity = localStorage.getItem(CITY_STORAGE_KEY);
        const initialCityId = startupMode.value === 'overview'
            ? ''
            : (savedCity && savedCity !== INTERCITY_ID ? savedCity : DEFAULT_CITY);
        const currentCity = ref(initialCityId);

        const currentCityConfig = computed(() => {
            if (!currentCity.value) return null;
            return cities.value.find(c => c.id === currentCity.value) || null;
        });

        let mapEngineInstance = null;
        const getMapEngine = () => mapEngineInstance;
        let vehicleGraceTimer = null;
        let routePlanner = null;

        function getSheetMetrics() {
            const el = mobileSheetRef.value;
            const sheetH = el ? el.offsetHeight : Math.round(window.innerHeight * 0.88);
            const peekY = Math.max(120, sheetH - 76);
            const halfY = Math.round(sheetH * 0.46);
            return { sheetH, fullY: 0, halfY, peekY };
        }

        function snapMobileSheet(targetState) {
            mobileSheetState.value = targetState;
            if (window.innerWidth >= 768) {
                sheetTranslateY.value = 0;
                return;
            }
            const { fullY, halfY, peekY } = getSheetMetrics();
            if (targetState === 'full') sheetTranslateY.value = fullY;
            else if (targetState === 'peek') sheetTranslateY.value = peekY;
            else sheetTranslateY.value = halfY;
        }

        const transitState = useTransitState(getMapEngine, currentCity, {
            onStopSelected: (stopObj) => {
                activeTab.value = 'stops';
                if (window.innerWidth < 768 && mobileSheetState.value === 'peek') {
                    snapMobileSheet('half');
                }
                if (routePlanner && !routePlanner.plannerResult.value) {
                    routePlanner.quickDestExpanded.value = false;
                    if (typeof routePlanner.chooseOriginStop === 'function') {
                        routePlanner.chooseOriginStop(stopObj);
                    } else {
                        routePlanner.plannerOriginStopId.value = String(stopObj.id);
                    }
                }
            },
            onLineSelected: () => {
                activeTab.value = 'lines';
                if (routePlanner) {
                    routePlanner.quickDestExpanded.value = false;
                }
            }
        });

        routePlanner = useRoutePlanner(
            transitState.stops,
            transitState.selectedStop,
            getMapEngine,
            currentCity,
            currentCityConfig,
            cities
        );

        function startVehicleGraceWindow() {
            isWaitingForVehicles.value = true;
            if (vehicleGraceTimer) clearTimeout(vehicleGraceTimer);
            vehicleGraceTimer = setTimeout(() => {
                isWaitingForVehicles.value = false;
            }, 3500);
        }

        function setDarkMode(dark) {
            isDark.value = Boolean(dark);
            document.documentElement.classList.toggle('dark', isDark.value);
        }

        function toggleDarkMode() {
            setDarkMode(!isDark.value);
        }

        function setStartupMode(mode) {
            startupMode.value = mode === 'overview' ? 'overview' : 'last_city';
            localStorage.setItem(STARTUP_MODE_KEY, startupMode.value);
        }

        function handleLanguageChange(lang) {
            setLanguage(lang);
            if (mapEngineInstance) {
                if (!currentCity.value) {
                    mapEngineInstance.renderCityMarkers();
                }
                mapEngineInstance.scheduleEmitBusSummary(true);
            }
        }

        function clearLocalCacheAndReload() {
            const keysToRemove = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (k.startsWith('ctp_cached_stops_') || k.startsWith('ctp_cached_routes_') || k.startsWith('ctp_cached_ts_'))) {
                    keysToRemove.push(k);
                }
            }
            keysToRemove.forEach(k => localStorage.removeItem(k));
            window.location.reload();
        }

        function onDocumentClick(e) {
            if (!settingsOpen.value) return;
            const popover = document.getElementById('settings-popover-container');
            if (popover && !popover.contains(e.target)) {
                settingsOpen.value = false;
            }
        }

        function clearAllSelections({ clearRoute = true } = {}) {
            settingsOpen.value = false;
            transitState.clearSelectedLine();
            transitState.clearSelectedStop();
            transitState.closeBusInspector();
            if (clearRoute) {
                if (typeof routePlanner.clearPlannerRoute === 'function') {
                    routePlanner.clearPlannerRoute();
                } else {
                    routePlanner.plannerOptions.value = [];
                    routePlanner.plannerResult.value = null;
                    routePlanner.plannerError.value = '';
                    routePlanner.quickDestExpanded.value = false;
                    routePlanner.cancelMapPinPick();
                }
                if (mapEngineInstance) mapEngineInstance.clearAllSelections();
            }
        }

        function onKeyDown(e) {
            if (e.key === 'Escape') clearAllSelections({ clearRoute: true });
        }

        function onWindowResize() {
            snapMobileSheet(mobileSheetState.value);
        }

        let touchStartY = 0;
        let lastTouchY = 0;
        let lastTouchTime = 0;
        let touchVelocityY = 0;
        let startTranslateY = 0;
        let didDragSheet = false;

        function cycleMobileSheet() {
            if (didDragSheet) {
                didDragSheet = false;
                return;
            }
            if (mobileSheetState.value === 'peek') snapMobileSheet('half');
            else if (mobileSheetState.value === 'half') snapMobileSheet('full');
            else snapMobileSheet('peek');
        }

        function onSheetTouchStart(e) {
            if (window.innerWidth >= 768 || e.touches.length > 1) return;
            const targetEl = e.target.nodeType === 3 ? e.target.parentNode : e.target;
            if (targetEl && targetEl.closest('select, input, button')) return;

            touchStartY = e.touches[0].clientY;
            lastTouchY = touchStartY;
            lastTouchTime = performance.now();
            touchVelocityY = 0;
            startTranslateY = sheetTranslateY.value;
            didDragSheet = false;
            isDraggingSheet.value = false;
        }

        function onSheetTouchMove(e) {
            if (window.innerWidth >= 768 || e.touches.length > 1) return;
            const currentY = e.touches[0].clientY;
            const deltaY = currentY - touchStartY;

            if (Math.abs(deltaY) > 4) {
                didDragSheet = true;
                isDraggingSheet.value = true;
            }

            if (!isDraggingSheet.value) return;
            if (e.cancelable) e.preventDefault();

            const now = performance.now();
            const dt = now - lastTouchTime;
            if (dt > 0) {
                touchVelocityY = (currentY - lastTouchY) / dt;
            }
            lastTouchY = currentY;
            lastTouchTime = now;

            const { fullY, peekY } = getSheetMetrics();
            const rawY = startTranslateY + deltaY;

            if (rawY < fullY) {
                sheetTranslateY.value = fullY + (rawY - fullY) * 0.22;
            } else if (rawY > peekY) {
                sheetTranslateY.value = peekY + (rawY - peekY) * 0.22;
            } else {
                sheetTranslateY.value = rawY;
            }
        }

        function onSheetTouchEnd() {
            if (window.innerWidth >= 768) return;
            if (!isDraggingSheet.value) return;

            isDraggingSheet.value = false;
            const { fullY, halfY, peekY } = getSheetMetrics();
            const y = sheetTranslateY.value;
            const vy = touchVelocityY;

            if (vy > 1.1) {
                snapMobileSheet('peek');
            } else if (vy < -1.1) {
                snapMobileSheet('full');
            } else if (vy > 0.4) {
                snapMobileSheet(y < halfY ? 'half' : 'peek');
            } else if (vy < -0.4) {
                snapMobileSheet(y > halfY ? 'half' : 'full');
            } else {
                const dists = [
                    { state: 'full', d: Math.abs(y - fullY) },
                    { state: 'half', d: Math.abs(y - halfY) },
                    { state: 'peek', d: Math.abs(y - peekY) }
                ];
                dists.sort((a, b) => a.d - b.d);
                snapMobileSheet(dists[0].state);
            }

            setTimeout(() => {
                didDragSheet = false;
            }, 120);
        }

        function setDefaultOrigin(stopsList) {
            if (!routePlanner.plannerOriginStopId.value && !routePlanner.plannerOriginCoords.value && !routePlanner.quickOriginQuery.value && stopsList.length > 0) {
                const central = stopsList.find(s => s.name && (s.name.includes('Memorandumului') || s.name.includes('Unirii'))) || stopsList[0];
                if (typeof routePlanner.chooseOriginStop === 'function') {
                    routePlanner.chooseOriginStop(central);
                } else {
                    routePlanner.plannerOriginStopId.value = String(central.id);
                }
            }
        }

        async function loadFeedDataset(feedCityId) {
            if (!feedCityId) return;
            const cached = transitState.hydrateCachedAssets(feedCityId);
            const tsKey = `ctp_cached_ts_v1_${feedCityId}`;
            const lastSavedTs = Number(localStorage.getItem(tsKey) || 0);
            const isCacheFresh = cached.stops.length > 0 && cached.routes.length > 0 && (Date.now() - lastSavedTs) < CACHE_TTL_MS;

            if (cached.stops.length > 0) {
                mapEngineInstance.renderStopsList(cached.stops);
                registerCityRoutes(feedCityId, cached.routes);
                setDefaultOrigin(cached.stops);
                if (isCacheFresh) {
                    transitState.isInitialLoading.value = false;
                    return;
                }
            }

            transitState.isInitialLoading.value = true;
            try {
                const [loadedStops, loadedRoutes] = await Promise.all([
                    mapEngineInstance.loadAndRenderStops(cached.stops, feedCityId),
                    TransitAPI.getActiveRoutes(feedCityId)
                ]);

                const expectedFeed = currentCity.value || INTERCITY_ID;
                if (expectedFeed !== feedCityId) return;

                transitState.stops.value = loadedStops;
                if (loadedRoutes.length > 0) {
                    transitState.dbRoutes.value = loadedRoutes;
                }
                transitState.persistAssets(loadedStops, loadedRoutes, feedCityId);
                try {
                    localStorage.setItem(tsKey, String(Date.now()));
                } catch {
                    // Ignore storage quota errors
                }
                registerCityRoutes(feedCityId, loadedRoutes);
                if (mapEngineInstance) {
                    mapEngineInstance.refreshBusIcons();
                }
                setDefaultOrigin(loadedStops);
            } finally {
                const expectedFeed = currentCity.value || INTERCITY_ID;
                if (expectedFeed === feedCityId) {
                    transitState.isInitialLoading.value = false;
                }
            }
        }

        async function exitToOverview({ zoomOut = false } = {}) {
            currentCity.value = '';
            connectionError.value = false;
            localStorage.removeItem(CITY_STORAGE_KEY);

            transitState.resetForCitySwitch();
            routePlanner.resetPlannerForCitySwitch();
            startVehicleGraceWindow();

            if (mapEngineInstance) {
                mapEngineInstance.switchCity(null, { zoomOut });
            }

            await loadFeedDataset(INTERCITY_ID);
        }

        async function selectCity(cityId, { fly = true } = {}) {
            if (!cityId || cityId === INTERCITY_ID) {
                await exitToOverview({ zoomOut: true });
                return;
            }
            const target = cities.value.find(c => c.id === cityId);
            if (!target || !target.is_ready) return;

            currentCity.value = cityId;
            localStorage.setItem(CITY_STORAGE_KEY, cityId);

            transitState.resetForCitySwitch();
            routePlanner.resetPlannerForCitySwitch();
            startVehicleGraceWindow();

            if (mapEngineInstance) {
                mapEngineInstance.switchCity(target, { fly });
            }

            await loadFeedDataset(cityId);
        }

        async function onCityDropdownChange() {
            if (!currentCity.value) {
                await exitToOverview({ zoomOut: true });
            } else {
                await selectCity(currentCity.value, { fly: true });
            }
        }

        function attachTileLoadingHooks(map) {
            if (!map) return;
            const tileFallback = setTimeout(() => {
                isMapTilesLoading.value = false;
            }, 3200);

            map.eachLayer((layer) => {
                if (layer instanceof L.TileLayer) {
                    layer.on('loading', () => {
                        isMapTilesLoading.value = true;
                    });
                    layer.on('load', () => {
                        clearTimeout(tileFallback);
                        isMapTilesLoading.value = false;
                    });
                }
            });
        }

        onMounted(async () => {
            window.addEventListener('keydown', onKeyDown);
            window.addEventListener('resize', onWindowResize);
            document.addEventListener('click', onDocumentClick);

            let initialConnectTimer = setTimeout(() => {
                connectionError.value = true;
            }, 4000);

            startVehicleGraceWindow();

            mapEngineInstance = new TransitMapEngine({
                onConnectionChange: (status) => {
                    if (initialConnectTimer) clearTimeout(initialConnectTimer);
                    connectionError.value = !status;
                },
                onBusesUpdated: (list) => {
                    transitState.liveBuses.value = list;
                    if (list.length > 0) {
                        isWaitingForVehicles.value = false;
                    }
                    if (transitState.inspectedBus.value) {
                        const updated = list.find(b => b.id === transitState.inspectedBus.value.id);
                        if (updated) transitState.inspectedBus.value = updated;
                    }
                },
                onStopClicked: (stop) => transitState.selectStop(stop),
                onBusClicked: async (bus) => {
                    transitState.inspectedBus.value = bus;
                    if (window.innerWidth < 768) {
                        snapMobileSheet('peek');
                    }
                    const match = transitState.allLines.value.find(l => l.name.toLowerCase() === bus.routeName.toLowerCase());
                    if (match) await transitState.selectLine(match, false, false);
                },
                onMapBackgroundClick: () => clearAllSelections({ clearRoute: false }),
                onMapPinPicked: async (mode, lat, lon) => {
                    routePlanner.cancelMapPinPick();
                    const nearest = routePlanner.findNearestStopsList(lat, lon, 1)[0];

                    if (mode === 'origin') {
                        routePlanner.plannerOriginStopId.value = nearest && nearest.distMeters <= 15000 ? String(nearest.stop.id) : '';
                        routePlanner.plannerOriginCoords.value = [lat, lon];
                        if (routePlanner.plannerOriginCityId) routePlanner.plannerOriginCityId.value = null;
                        if (routePlanner.plannerOriginIsCityOnly) routePlanner.plannerOriginIsCityOnly.value = false;
                        routePlanner.quickOriginQuery.value = nearest && nearest.distMeters <= 15000
                            ? nearest.stop.name
                            : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
                        if (nearest) mapEngineInstance.highlightStop(nearest.stop.id);
                    } else {
                        routePlanner.plannerDestStopId.value = nearest && nearest.distMeters <= 15000 ? String(nearest.stop.id) : '';
                        routePlanner.plannerDestCoords.value = [lat, lon];
                        if (routePlanner.plannerDestCityId) routePlanner.plannerDestCityId.value = null;
                        if (routePlanner.plannerDestIsCityOnly) routePlanner.plannerDestIsCityOnly.value = false;
                        routePlanner.quickDestQuery.value = nearest && nearest.distMeters <= 15000
                            ? nearest.stop.name
                            : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
                    }
                    routePlanner.quickDestExpanded.value = true;
                    snapMobileSheet('half');
                    if ((routePlanner.plannerOriginStopId.value || routePlanner.plannerOriginCoords.value) &&
                        (routePlanner.plannerDestStopId.value || routePlanner.plannerDestCoords.value)) {
                        await routePlanner.calculateRoute();
                    }
                },
                onExitCityOverview: async () => {
                    await exitToOverview({ zoomOut: false });
                },
                onEnterCityFromZoom: async (cityId) => {
                    await selectCity(cityId, { fly: false });
                },
                onCityMarkerClicked: async (cityId) => {
                    await selectCity(cityId, { fly: true });
                }
            });

            const bootCfg = currentCityConfig.value;
            if (bootCfg) {
                mapEngineInstance.init('map', bootCfg.center, bootCfg.zoom);
                attachTileLoadingHooks(mapEngineInstance.map);
                mapEngineInstance.connectWebSocket(bootCfg.id);
            } else {
                mapEngineInstance.currentCity = null;
                mapEngineInstance.init('map', [46.2, 25.5], 7);
                attachTileLoadingHooks(mapEngineInstance.map);
                mapEngineInstance.connectWebSocket(INTERCITY_ID);
            }

            snapMobileSheet('half');
            await nextTick();
            if (mapEngineInstance && mapEngineInstance.map) {
                mapEngineInstance.map.invalidateSize({ animate: false });
            }

            const initialFeedId = currentCity.value || INTERCITY_ID;
            const feedLoadPromise = loadFeedDataset(initialFeedId);

            try {
                const meta = await TransitAPI.getCities();
                if (Array.isArray(meta.cities) && meta.cities.length > 0) {
                    allCitiesRaw.value = meta.cities;
                    mapEngineInstance.setCities(cities.value);

                    if (!currentCity.value) {
                        mapEngineInstance.renderCityMarkers();
                    } else if (!cities.value.some(c => c.id === currentCity.value && c.is_ready)) {
                        const fallbackId = meta.default_city || cities.value.find(c => c.is_ready)?.id || '';
                        await selectCity(fallbackId, { fly: true });
                        return;
                    } else {
                        const matched = cities.value.find(c => c.id === currentCity.value);
                        if (matched && Array.isArray(matched.center)) {
                            mapEngineInstance.map.setView(matched.center, matched.zoom || 13);
                        }
                    }
                }
            } catch {
                mapEngineInstance.setCities(cities.value);
            }

            await feedLoadPromise;
        });

        onUnmounted(() => {
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onWindowResize);
            document.removeEventListener('click', onDocumentClick);
            if (vehicleGraceTimer) clearTimeout(vehicleGraceTimer);
        });

        return {
            activeTab, isDark, connectionError,
            mobileSheetState, mobileSheetRef, sheetTranslateY, isDraggingSheet, snapMobileSheet,
            isMapTilesLoading, isWaitingForVehicles,
            settingsOpen, startupMode, setDarkMode, setStartupMode, clearLocalCacheAndReload,
            currentLang, handleLanguageChange, t, translateCategory, translateStatus,
            cities, currentCity, currentCityConfig, selectCity, exitToOverview, onCityDropdownChange,
            ...transitState,
            ...routePlanner,
            clearAllSelections, toggleDarkMode, cycleMobileSheet,
            onSheetTouchStart, onSheetTouchMove, onSheetTouchEnd
        };
    }
}).mount('#app');

function hideBootSplash() {
    const splash = document.getElementById('app-boot-splash');
    if (!splash || splash.classList.contains('boot-fade-out')) return;
    splash.classList.add('boot-fade-out');
    setTimeout(() => splash.remove(), 300);
}

requestAnimationFrame(() => {
    requestAnimationFrame(hideBootSplash);
});
setTimeout(hideBootSplash, 3000);