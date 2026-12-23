import { INTERCITY_ID, classifyRoute } from '../config.js';
import { TransitAPI } from '../api.js';
import { t } from '../i18n.js';
import { formatClock, formatDay, planCrossCityTrips } from '../crossCityTrips.js';

const { ref, computed, watch } = Vue;

const SEARCH_STOP_WORDS = new Set(['in', 'la', 'din', 'de', 'from', 'to', 'spre', 'catre', 'the', 'a', 'an']);

function normalizeSearchStr(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokenizeQuery(str) {
    return normalizeSearchStr(str)
        .split(' ')
        .filter(tok => tok.length > 0 && !SEARCH_STOP_WORDS.has(tok));
}

function matchesAllTokens(candidateText, tokens) {
    if (!tokens.length) return false;
    const hay = normalizeSearchStr(candidateText);
    return tokens.every(tok => hay.includes(tok));
}

const CITY_LANDMARKS = {
    cluj: [
        { place_id: 'lm-iulius-cj', cityId: 'cluj', display_name: 'Iulius Mall Cluj-Napoca (Str. Alexandru Vaida Voevod)', lat: 46.77205, lon: 23.62565 },
        { place_id: 'lm-vivo-cj', cityId: 'cluj', display_name: 'VIVO! Mall Cluj-Napoca (Florești / Polus)', lat: 46.75120, lon: 23.53380 },
        { place_id: 'lm-fsega', cityId: 'cluj', display_name: 'FSEGA — Facultatea de Științe Economice Cluj (Str. Teodor Mihali)', lat: 46.77315, lon: 23.62135 },
        { place_id: 'lm-gara-cj', cityId: 'cluj', display_name: 'Gara Cluj-Napoca (Piața Gării)', lat: 46.78420, lon: 23.58660 },
        { place_id: 'lm-unirii-cj', cityId: 'cluj', display_name: 'Piața Unirii (Centru Cluj-Napoca)', lat: 46.76990, lon: 23.58980 },
        { place_id: 'lm-ubb-cj', cityId: 'cluj', display_name: 'Universitatea Babeș-Bolyai (Cluj-Napoca)', lat: 46.76760, lon: 23.59160 },
        { place_id: 'lm-airport-cj', cityId: 'cluj', display_name: 'Aeroportul Internațional Avram Iancu Cluj-Napoca', lat: 46.78280, lon: 23.68610 }
    ],
    botosani: [
        { place_id: 'lm-uvertura-bt', cityId: 'botosani', display_name: 'Uvertura Mall Botoșani (Calea Națională)', lat: 47.74695, lon: 26.66560 },
        { place_id: 'lm-shopping-bt', cityId: 'botosani', display_name: 'Botoșani Shopping Center (Carrefour Botoșani)', lat: 47.74180, lon: 26.64390 },
        { place_id: 'lm-bt-centru', cityId: 'botosani', display_name: 'Piața Revoluției / Centru Botoșani', lat: 47.74780, lon: 26.66690 },
        { place_id: 'lm-bt-gara', cityId: 'botosani', display_name: 'Gara Botoșani', lat: 47.74450, lon: 26.65250 }
    ],
    iasi: [
        { place_id: 'lm-palas-is', cityId: 'iasi', display_name: 'Palas Mall / Palatul Culturii Iași', lat: 47.15690, lon: 27.58850 },
        { place_id: 'lm-iulius-is', cityId: 'iasi', display_name: 'Iulius Mall Iași (Tudor Vladimirescu)', lat: 47.15520, lon: 27.60460 },
        { place_id: 'lm-gara-is', cityId: 'iasi', display_name: 'Gara Iași (Piața Gării)', lat: 47.16890, lon: 27.57140 },
        { place_id: 'lm-copou-is', cityId: 'iasi', display_name: 'Universitatea Alexandru Ioan Cuza (Copou, Iași)', lat: 47.17420, lon: 27.57250 }
    ],
    suceava: [
        { place_id: 'lm-iulius-sv', cityId: 'suceava', display_name: 'Iulius Mall Suceava', lat: 47.65120, lon: 26.27360 },
        { place_id: 'lm-sv-centru', cityId: 'suceava', display_name: 'Centru Suceava', lat: 47.64610, lon: 26.25830 },
        { place_id: 'lm-sv-gara', cityId: 'suceava', display_name: 'Gara Suceava (Burdujeni)', lat: 47.66950, lon: 26.27180 }
    ],
    bucharest: [
        { place_id: 'lm-afi-b', cityId: 'bucharest', display_name: 'AFI Cotroceni Mall București', lat: 44.43090, lon: 26.05190 },
        { place_id: 'lm-baneasa-b', cityId: 'bucharest', display_name: 'Băneasa Shopping City București', lat: 44.50650, lon: 26.08250 },
        { place_id: 'lm-unirii-b', cityId: 'bucharest', display_name: 'Piața Unirii București', lat: 44.42680, lon: 26.10250 },
        { place_id: 'lm-gara-nord', cityId: 'bucharest', display_name: 'Gara de Nord București', lat: 44.44650, lon: 26.07430 },
        { place_id: 'lm-otopeni', cityId: 'bucharest', display_name: 'Aeroportul Henri Coandă Otopeni București', lat: 44.57110, lon: 26.08580 }
    ]
};

const LEG_COLORS = ['#059669', '#0284c7', '#4f46e5', '#d97706', '#e11d48'];

const TRANSFER_PENALTY_MINUTES = 4;

function arrivalScore(option) {
    return option.waitMinutes + option.mlEtaMinutes + option.transfersCount * TRANSFER_PENALTY_MINUTES;
}

export function useRoutePlanner(stopsRef, selectedStopRef, getMapEngine, currentCityRef, currentCityConfigRef, citiesListRef = null) {
    const quickDestExpanded = ref(false);
    const quickDestQuery = ref('');
    const quickOriginQuery = ref('');
    const originDropdownOpen = ref(false);
    const destDropdownOpen = ref(false);

    const plannerOriginStopId = ref('');
    const plannerOriginCoords = ref(null);
    const plannerOriginCityId = ref(null);
    const plannerOriginIsCityOnly = ref(false);

    const plannerDestStopId = ref('');
    const plannerDestCoords = ref(null);
    const plannerDestCityId = ref(null);
    const plannerDestIsCityOnly = ref(false);

    const plannerOriginAddressResults = ref([]);
    const plannerAddressResults = ref([]);
    const plannerWalkMeters = ref(0);
    const plannerOptions = ref([]);
    const selectedOptionIndex = ref(0);
    const plannerResult = ref(null);
    const plannerLoading = ref(false);
    const plannerError = ref('');
    const pickMode = ref(null);
    let latestSearch = 0;

    const isOverview = () => !currentCityRef?.value;
    const activeFeedCity = () => currentCityRef?.value || INTERCITY_ID;

    const allLandmarks = computed(() => Object.values(CITY_LANDMARKS).flat());

    watch(plannerResult, (newVal) => {
        if (!newVal) {
            const engine = getMapEngine();
            if (engine) {
                engine.plannerLayer.clearLayers();
                engine.plannerStopMarkers = [];
                engine.setPlannerAllowedStops(null);
                if (!engine.currentRouteFilter) {
                    engine.setAllowedRoutes(null);
                }
            }
        }
    });

    const readyCitiesList = computed(() => {
        if (!citiesListRef?.value) return [];
        return citiesListRef.value.filter(c => c.is_ready && !c.is_intercity && c.id !== INTERCITY_ID);
    });

    const matchingOriginCities = computed(() => {
        const tokens = tokenizeQuery(quickOriginQuery.value);
        if (!tokens.length) return [];
        return readyCitiesList.value
            .filter(c => matchesAllTokens(c.name, tokens))
            .slice(0, 4);
    });

    const matchingOriginStops = computed(() => {
        const tokens = tokenizeQuery(quickOriginQuery.value);
        if (!tokens.length) return stopsRef.value.slice(0, 8);
        return stopsRef.value
            .filter(s => s.name && matchesAllTokens(s.name, tokens))
            .slice(0, 6);
    });

    const matchingDestCities = computed(() => {
        const tokens = tokenizeQuery(quickDestQuery.value);
        if (!tokens.length) return [];
        return readyCitiesList.value
            .filter(c => matchesAllTokens(c.name, tokens))
            .slice(0, 4);
    });

    const matchingDestStops = computed(() => {
        const tokens = tokenizeQuery(quickDestQuery.value);
        if (!tokens.length) return [];
        return stopsRef.value
            .filter(s => s.name && matchesAllTokens(s.name, tokens))
            .slice(0, 6);
    });

    function findNearestInList(listStops, lat, lon, count = 4) {
        const engine = getMapEngine();
        if (!Array.isArray(listStops) || !listStops.length || !engine) return [];
        const list = listStops.map(s => ({
            stop: s,
            distMeters: Math.round(engine.map.distance([lat, lon], [s.lat, s.lon]))
        }));
        list.sort((a, b) => a.distMeters - b.distMeters);
        return list.slice(0, count);
    }

    function findNearestStopsList(lat, lon, count = 4) {
        return findNearestInList(stopsRef.value, lat, lon, count);
    }

    function findNearestStop(lat, lon) {
        const list = findNearestStopsList(lat, lon, 1);
        return list.length > 0 ? list[0] : null;
    }

    function detectCityForCoords(coords) {
        const engine = getMapEngine();
        if (!coords || !engine || !readyCitiesList.value.length) return null;
        let bestCity = null;
        let bestDist = Infinity;
        for (const c of readyCitiesList.value) {
            if (!Array.isArray(c.center) || c.center.length < 2) continue;
            const d = engine.map.distance(coords, c.center);
            if (d <= 28000 && d < bestDist) {
                bestDist = d;
                bestCity = c;
            }
        }
        return bestCity;
    }

    function filterRedundantWalkLegs(rawLegs) {
        const hasTransitLeg = rawLegs.some(l => l.type === 'bus');
        const engine = getMapEngine();
        return rawLegs.filter(leg => {
            if (leg.type !== 'walk' || !hasTransitLeg) return true;
            const st = leg.stops || [];
            if (st.length < 2) return false;
            const first = st[0];
            const last = st[st.length - 1];
            if (first.lat && first.lon && last.lat && last.lon && engine) {
                const distM = engine.map.distance([first.lat, first.lon], [last.lat, last.lon]);
                if (distM < 80) return false;
            }
            return true;
        });
    }

    async function searchRomaniaWideAddress(query) {
        const cleanedTokens = tokenizeQuery(query);
        const searchStr = cleanedTokens.length > 0 ? cleanedTokens.join(' ') : String(query || '').trim();
        if (searchStr.length < 2) return [];
        const results = [];
        const seen = new Set();
        try {
            const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(searchStr)}&bbox=20.2,43.6,29.7,48.3&limit=6`;
            const res = await fetch(url);
            if (res.ok) {
                const data = await res.json();
                (data.features || []).forEach((feature, idx) => {
                    const [lon, lat] = feature.geometry?.coordinates || [];
                    const props = feature.properties || {};
                    if (lat === undefined || lon === undefined) return;
                    const streetLine = props.street
                        ? `${props.street}${props.housenumber ? ' ' + props.housenumber : ''}`
                        : null;
                    const parts = [props.name, streetLine, props.city || props.county, 'Romania'].filter(Boolean);
                    const label = [...new Set(parts)].join(', ');
                    if (label && !seen.has(label.toLowerCase())) {
                        seen.add(label.toLowerCase());
                        results.push({
                            place_id: `ro-${props.osm_id || idx}-${lat.toFixed(4)}`,
                            display_name: label,
                            lat: String(lat),
                            lon: String(lon)
                        });
                    }
                });
            }
        } catch {
            // Ignore network errors
        }
        return results.slice(0, 6);
    }

    let originAddrTimeout = null;
    let lastOriginSearchedQuery = '';

    function onQuickOriginInput() {
        originDropdownOpen.value = true;
        plannerOriginStopId.value = '';
        plannerOriginCoords.value = null;
        plannerOriginCityId.value = null;
        plannerOriginIsCityOnly.value = false;
        lastOriginSearchedQuery = '';

        const rawQuery = quickOriginQuery.value.trim();
        const tokens = tokenizeQuery(rawQuery);
        const qNorm = normalizeSearchStr(rawQuery);

        const localMatches = tokens.length > 0
            ? allLandmarks.value.filter(l => matchesAllTokens(l.display_name, tokens))
            : [];
        plannerOriginAddressResults.value = localMatches;

        clearTimeout(originAddrTimeout);
        if (tokens.length === 0) return;

        originAddrTimeout = setTimeout(async () => {
            const nationalHits = await searchRomaniaWideAddress(rawQuery);
            if (normalizeSearchStr(quickOriginQuery.value) !== qNorm) return;

            lastOriginSearchedQuery = qNorm;
            const merged = [...localMatches];
            nationalHits.forEach(r => {
                if (!merged.some(m => m.display_name.toLowerCase() === r.display_name.toLowerCase())) {
                    merged.push(r);
                }
            });
            plannerOriginAddressResults.value = merged.slice(0, 6);
        }, 250);
    }

    function chooseOriginCity(cityObj) {
        if (!cityObj || !Array.isArray(cityObj.center)) return;
        plannerOriginStopId.value = '';
        plannerOriginCoords.value = [cityObj.center[0], cityObj.center[1]];
        plannerOriginCityId.value = cityObj.id;
        plannerOriginIsCityOnly.value = true;
        quickOriginQuery.value = cityObj.name;
        originDropdownOpen.value = false;
        plannerOriginAddressResults.value = [];
    }

    function chooseOriginStop(stopObj) {
        plannerOriginStopId.value = String(stopObj.id);
        plannerOriginCoords.value = [stopObj.lat, stopObj.lon];
        plannerOriginCityId.value = currentCityRef?.value || detectCityForCoords([stopObj.lat, stopObj.lon])?.id || null;
        plannerOriginIsCityOnly.value = false;
        quickOriginQuery.value = stopObj.name;
        originDropdownOpen.value = false;
        plannerOriginAddressResults.value = [];
    }

    function chooseOriginAddress(place) {
        const lat = parseFloat(place.lat);
        const lon = parseFloat(place.lon);
        plannerOriginStopId.value = '';
        plannerOriginCoords.value = [lat, lon];
        plannerOriginCityId.value = place.cityId || detectCityForCoords([lat, lon])?.id || null;
        plannerOriginIsCityOnly.value = false;
        quickOriginQuery.value = place.display_name.split('—')[0].split(',')[0].trim();
        originDropdownOpen.value = false;
        plannerOriginAddressResults.value = [];
    }

    let addrTimeout = null;
    let lastSearchedQuery = '';

    function onQuickDestInput() {
        quickDestExpanded.value = true;
        destDropdownOpen.value = true;
        plannerDestStopId.value = '';
        plannerDestCoords.value = null;
        plannerDestCityId.value = null;
        plannerDestIsCityOnly.value = false;
        plannerOptions.value = [];
        plannerResult.value = null;
        plannerError.value = '';
        lastSearchedQuery = '';

        const rawQuery = quickDestQuery.value.trim();
        const tokens = tokenizeQuery(rawQuery);
        const qNorm = normalizeSearchStr(rawQuery);

        const localMatches = tokens.length > 0
            ? allLandmarks.value.filter(l => matchesAllTokens(l.display_name, tokens))
            : [];
        plannerAddressResults.value = localMatches;

        clearTimeout(addrTimeout);
        if (tokens.length === 0) return;

        const searchCity = activeFeedCity();
        addrTimeout = setTimeout(async () => {
            const localRemote = !isOverview()
                ? await TransitAPI.searchCityAddress(
                    rawQuery,
                    currentCityConfigRef?.value?.center || [46.7712, 23.6236],
                    currentCityConfigRef?.value?.name || 'Cluj-Napoca'
                )
                : [];

            const nationalHits = await searchRomaniaWideAddress(rawQuery);

            if (normalizeSearchStr(quickDestQuery.value) !== qNorm || activeFeedCity() !== searchCity) return;

            lastSearchedQuery = qNorm;
            const merged = [...localMatches];
            [...localRemote, ...nationalHits].forEach(r => {
                if (!merged.some(m => m.display_name.toLowerCase() === r.display_name.toLowerCase())) {
                    merged.push(r);
                }
            });
            plannerAddressResults.value = merged.slice(0, 6);
        }, 250);
    }

    async function chooseDestCity(cityObj) {
        if (!cityObj || !Array.isArray(cityObj.center)) return;
        plannerDestStopId.value = '';
        plannerDestCoords.value = [cityObj.center[0], cityObj.center[1]];
        plannerDestCityId.value = cityObj.id;
        plannerDestIsCityOnly.value = true;
        quickDestQuery.value = cityObj.name;
        destDropdownOpen.value = false;
        plannerAddressResults.value = [];
        plannerWalkMeters.value = 0;
        await calculateRoute();
    }

    async function chooseDestStop(stopObj) {
        plannerDestStopId.value = String(stopObj.id);
        plannerDestCoords.value = [stopObj.lat, stopObj.lon];
        plannerDestCityId.value = currentCityRef?.value || detectCityForCoords([stopObj.lat, stopObj.lon])?.id || null;
        plannerDestIsCityOnly.value = false;
        quickDestQuery.value = stopObj.name;
        destDropdownOpen.value = false;
        plannerAddressResults.value = [];
        plannerWalkMeters.value = 0;
        await calculateRoute();
    }

    async function chooseDestAddress(place) {
        const lat = parseFloat(place.lat);
        const lon = parseFloat(place.lon);
        plannerDestStopId.value = '';
        plannerDestCoords.value = [lat, lon];
        plannerDestCityId.value = place.cityId || detectCityForCoords([lat, lon])?.id || null;
        plannerDestIsCityOnly.value = false;
        quickDestQuery.value = place.display_name.split('—')[0].split(',')[0].trim();
        destDropdownOpen.value = false;
        plannerAddressResults.value = [];

        const nearest = findNearestStop(lat, lon);
        if (nearest && nearest.distMeters <= 15000) {
            plannerDestStopId.value = String(nearest.stop.id);
            plannerWalkMeters.value = nearest.distMeters;
        } else {
            plannerWalkMeters.value = 0;
        }
        await calculateRoute();
    }

    function startMapPinPick(mode) {
        const engine = getMapEngine();
        if (pickMode.value === mode) {
            cancelMapPinPick();
            return;
        }
        pickMode.value = mode;
        if (engine) engine.pickMode = mode;
        document.body.classList.add('map-pick-active');
    }

    function cancelMapPinPick() {
        const engine = getMapEngine();
        pickMode.value = null;
        if (engine) engine.pickMode = null;
        document.body.classList.remove('map-pick-active');
    }

    function clearPlannerRoute() {
        latestSearch++;
        plannerLoading.value = false;
        cancelMapPinPick();
        quickDestQuery.value = '';
        destDropdownOpen.value = false;
        originDropdownOpen.value = false;
        plannerDestStopId.value = '';
        plannerDestCoords.value = null;
        plannerDestCityId.value = null;
        plannerDestIsCityOnly.value = false;
        plannerAddressResults.value = [];
        plannerWalkMeters.value = 0;
        plannerOptions.value = [];
        selectedOptionIndex.value = 0;
        plannerResult.value = null;
        plannerError.value = '';
        quickDestExpanded.value = false;
    }

    function swapOriginDest() {
        if (!plannerDestStopId.value && !plannerDestCoords.value) return;

        const tmpStop = plannerOriginStopId.value;
        const tmpCoords = plannerOriginCoords.value;
        const tmpCityId = plannerOriginCityId.value;
        const tmpCityOnly = plannerOriginIsCityOnly.value;
        const tmpText = quickOriginQuery.value;

        plannerOriginStopId.value = plannerDestStopId.value;
        plannerOriginCoords.value = plannerDestCoords.value;
        plannerOriginCityId.value = plannerDestCityId.value;
        plannerOriginIsCityOnly.value = plannerDestIsCityOnly.value;
        quickOriginQuery.value = quickDestQuery.value;

        plannerDestStopId.value = tmpStop;
        plannerDestCoords.value = tmpCoords;
        plannerDestCityId.value = tmpCityId;
        plannerDestIsCityOnly.value = tmpCityOnly;
        quickDestQuery.value = tmpText;

        calculateRoute();
    }

    async function resolveFreeTextOrigin(rawQuery) {
        const tokens = tokenizeQuery(rawQuery);
        if (!tokens.length) return false;

        const exactCity = readyCitiesList.value.find(c => normalizeSearchStr(c.name) === normalizeSearchStr(rawQuery));
        if (exactCity) {
            chooseOriginCity(exactCity);
            return true;
        }

        const landmark = allLandmarks.value.find(l => matchesAllTokens(l.display_name, tokens));
        if (landmark) {
            chooseOriginAddress(landmark);
            return true;
        }

        const exactStop = stopsRef.value.find(s => s.name && matchesAllTokens(s.name, tokens));
        if (exactStop) {
            chooseOriginStop(exactStop);
            return true;
        }

        const remote = lastOriginSearchedQuery === normalizeSearchStr(rawQuery) && plannerOriginAddressResults.value.length > 0
            ? plannerOriginAddressResults.value
            : await searchRomaniaWideAddress(rawQuery);

        if (remote && remote.length > 0) {
            chooseOriginAddress(remote[0]);
            return true;
        }

        if (matchingOriginCities.value.length > 0) {
            chooseOriginCity(matchingOriginCities.value[0]);
            return true;
        }

        return false;
    }

    async function resolveFreeTextDestination(rawQuery) {
        const tokens = tokenizeQuery(rawQuery);
        if (!tokens.length) return false;

        // Exact city match (e.g., "Cluj" or "Cluj-Napoca") -> city-only destination
        const exactCity = readyCitiesList.value.find(c =>
            normalizeSearchStr(c.name) === normalizeSearchStr(rawQuery) ||
            (tokens.length === 1 && normalizeSearchStr(c.id) === tokens[0])
        );
        if (exactCity) {
            plannerDestStopId.value = '';
            plannerDestCoords.value = [exactCity.center[0], exactCity.center[1]];
            plannerDestCityId.value = exactCity.id;
            plannerDestIsCityOnly.value = true;
            quickDestQuery.value = exactCity.name;
            plannerWalkMeters.value = 0;
            return true;
        }

        // Specific landmark/mall match (e.g., "Iulius mall in Cluj")
        const landmark = allLandmarks.value.find(l => matchesAllTokens(l.display_name, tokens));
        if (landmark) {
            plannerDestStopId.value = '';
            plannerDestCoords.value = [landmark.lat, landmark.lon];
            plannerDestCityId.value = landmark.cityId || detectCityForCoords([landmark.lat, landmark.lon])?.id || null;
            plannerDestIsCityOnly.value = false;
            quickDestQuery.value = landmark.display_name.split('—')[0].trim();
            const nearest = findNearestStop(landmark.lat, landmark.lon);
            if (nearest && nearest.distMeters <= 15000) {
                plannerDestStopId.value = String(nearest.stop.id);
                plannerWalkMeters.value = nearest.distMeters;
            }
            return true;
        }

        // Specific stop in current city
        const exactStop = stopsRef.value.find(s => s.name && matchesAllTokens(s.name, tokens));
        if (exactStop) {
            plannerDestStopId.value = String(exactStop.id);
            plannerDestCoords.value = [exactStop.lat, exactStop.lon];
            plannerDestCityId.value = currentCityRef?.value || detectCityForCoords([exactStop.lat, exactStop.lon])?.id || null;
            plannerDestIsCityOnly.value = false;
            quickDestQuery.value = exactStop.name;
            plannerWalkMeters.value = 0;
            return true;
        }

        // Address geocoding across Romania
        const remote = lastSearchedQuery === normalizeSearchStr(rawQuery) && plannerAddressResults.value.length > 0
            ? plannerAddressResults.value
            : await searchRomaniaWideAddress(rawQuery);

        if (remote && remote.length > 0) {
            const place = remote[0];
            const lat = parseFloat(place.lat);
            const lon = parseFloat(place.lon);
            plannerDestStopId.value = '';
            plannerDestCoords.value = [lat, lon];
            plannerDestCityId.value = detectCityForCoords([lat, lon])?.id || null;
            plannerDestIsCityOnly.value = false;
            quickDestQuery.value = place.display_name.split(',')[0];
            const nearest = findNearestStop(lat, lon);
            if (nearest && nearest.distMeters <= 15000) {
                plannerDestStopId.value = String(nearest.stop.id);
                plannerWalkMeters.value = nearest.distMeters;
            }
            return true;
        }

        if (matchingDestCities.value.length > 0) {
            const c = matchingDestCities.value[0];
            plannerDestStopId.value = '';
            plannerDestCoords.value = [c.center[0], c.center[1]];
            plannerDestCityId.value = c.id;
            plannerDestIsCityOnly.value = true;
            quickDestQuery.value = c.name;
            plannerWalkMeters.value = 0;
            return true;
        }

        return false;
    }

    async function _hydrateLegsForCity(rawLegs, feedCity, defaultColor = null) {
        const cleaned = filterRedundantWalkLegs(rawLegs || []);
        let busLegCounter = 0;
        for (const leg of cleaned) {
            if (leg.type === 'bus') {
                const meta = classifyRoute(leg.route_name, null, '', feedCity);
                leg.color = defaultColor || meta.color || LEG_COLORS[busLegCounter % LEG_COLORS.length];
                busLegCounter++;

                if ((!leg.shape || leg.shape.length < 2) && leg.stops && leg.stops.length >= 2) {
                    const slicedShape = await TransitAPI.getRouteGeometry(
                        leg.route_name,
                        leg.stops[0].id,
                        leg.stops[leg.stops.length - 1].id,
                        feedCity
                    );
                    if (slicedShape && slicedShape.length >= 2) {
                        leg.shape = slicedShape;
                    } else if (meta.type !== 'train' && leg.stops.length <= 12) {
                        // Snap road bus legs via OSRM if GTFS shape is absent
                        const snapped = [];
                        for (let i = 0; i < leg.stops.length - 1; i++) {
                            const a = leg.stops[i];
                            const b = leg.stops[i + 1];
                            if (a.lat && a.lon && b.lat && b.lon) {
                                const seg = await TransitAPI.getRoadPathOSRM(a.lat, a.lon, b.lat, b.lon);
                                snapped.push(...seg);
                            }
                        }
                        if (snapped.length >= 2) leg.shape = snapped;
                    }
                }
            } else {
                leg.color = '#475569';
                if (!leg.shape || leg.shape.length < 2) {
                    leg.shape = (leg.stops || []).map(s => [s.lat, s.lon]);
                }
            }
        }
        return cleaned;
    }

    async function _hydrateOptionLegs(rawOpt, feedCity, stopMap, walkMeters = 0) {
        const legs = await _hydrateLegsForCity(rawOpt.legs || [], feedCity);
        const pathRoutes = new Set();
        const allowedStopIds = new Set();
        if (plannerOriginStopId.value) allowedStopIds.add(String(plannerOriginStopId.value));
        if (plannerDestStopId.value) allowedStopIds.add(String(plannerDestStopId.value));

        for (const leg of legs) {
            (leg.stops || []).forEach(st => {
                if (st && st.id !== undefined && st.id !== null) allowedStopIds.add(String(st.id));
            });
            if (leg.type === 'bus') {
                if (leg.route_name) pathRoutes.add(String(leg.route_name).trim());
                (leg.alternative_lines || []).slice(0, 4).forEach(alt => {
                    if (alt) pathRoutes.add(String(alt).trim());
                });
            }
        }

        const resolvedStops = (rawOpt.route || []).map(id => stopMap.get(String(id))).filter(Boolean);
        const busLegs = legs.filter(l => l.type === 'bus');
        const transfersCount = rawOpt.transfers_count !== undefined
            ? Number(rawOpt.transfers_count)
            : Math.max(0, busLegs.length - 1);

        return {
            stops: resolvedStops.length > 0 ? resolvedStops : legs.flatMap(l => l.stops || []),
            legs,
            transfersCount,
            isDirect: transfersCount === 0,
            lineNames: busLegs.map(l => l.route_name),
            mlEtaMinutes: rawOpt.ml_eta_minutes,
            departureTime: rawOpt.departure_time || '',
            arrivalTime: rawOpt.arrival_time || '',
            isNextDay: Boolean(rawOpt.is_next_day),
            waitMinutes: Number(rawOpt.wait_minutes || 0),
            walkMeters,
            pathRoutes: Array.from(pathRoutes),
            allowedStopIds: Array.from(allowedStopIds)
        };
    }

    function selectPlannerOption(idx) {
        if (idx < 0 || idx >= plannerOptions.value.length) return;
        selectedOptionIndex.value = idx;
        const chosen = plannerOptions.value[idx];
        plannerResult.value = chosen;

        const engine = getMapEngine();
        if (engine) {
            engine.routeLinesLayer.clearLayers();
            engine.drawPlannerPath(
                chosen.legs,
                plannerDestCoords.value,
                plannerOriginCoords.value,
                chosen.allowedStopIds
            );
            engine.setAllowedRoutes(chosen.pathRoutes);
        }
    }

    async function _computeCombinedMultimodalRoute(originCoords, originStopObj, destCoords) {
        const intercityStops = await TransitAPI.getStops(INTERCITY_ID);
        if (!intercityStops.length) return [];

        const originCityCfg = plannerOriginCityId.value
            ? readyCitiesList.value.find(c => c.id === plannerOriginCityId.value)
            : detectCityForCoords(originCoords);
        const destCityCfg = plannerDestCityId.value
            ? readyCitiesList.value.find(c => c.id === plannerDestCityId.value)
            : detectCityForCoords(destCoords);

        const skipOriginLocal = Boolean(plannerOriginIsCityOnly.value);
        const skipDestLocal = Boolean(plannerDestIsCityOnly.value);

        const icOrigins = findNearestInList(intercityStops, originCoords[0], originCoords[1], 6)
            .filter(c => c.distMeters <= 35000);
        const icDests = findNearestInList(intercityStops, destCoords[0], destCoords[1], 6)
            .filter(c => c.distMeters <= 35000);

        if (!icOrigins.length || !icDests.length) return [];

        const loadStops = async cityCfg => (cityCfg.id === currentCityRef.value
            ? stopsRef.value
            : TransitAPI.getStops(cityCfg.id));
        const buildArea = async (cityCfg, chosenStop = null) => {
            if (!cityCfg) return null;
            const stops = await loadStops(cityCfg);
            if (!stops.length) return null;
            return {
                city: cityCfg.id,
                stopsNear: point => (chosenStop && point.isOrigin
                    ? [chosenStop]
                    : findNearestInList(stops, point.lat, point.lon, 3).map(c => c.stop))
            };
        };

        const originStop = originCityCfg?.id === currentCityRef.value ? originStopObj : null;
        const now = Date.now() / 1000;
        const trips = await planCrossCityTrips({
            getRoute: (...args) => TransitAPI.getFastestRoute(...args),
            intercityId: INTERCITY_ID,
            now,
            origin: { name: quickOriginQuery.value, lat: originCoords[0], lon: originCoords[1], isOrigin: true },
            destination: { name: quickDestQuery.value, lat: destCoords[0], lon: destCoords[1] },
            originStations: icOrigins.map(c => c.stop),
            destinationStations: icDests.map(c => c.stop),
            originArea: skipOriginLocal ? null : await buildArea(originCityCfg, originStop),
            destinationArea: skipDestLocal ? null : await buildArea(destCityCfg)
        });

        const options = [];
        for (const trip of trips) {
            const legs = [];
            for (const part of trip.parts) {
                legs.push(...await _hydrateLegsForCity(part.legs.map(l => ({ ...l })), part.city));
            }
            options.push(_buildCrossCityOption(filterRedundantWalkLegs(legs), trip, now));
        }
        return options;
    }

    function _buildCrossCityOption(legs, trip, now) {
        const stops = legs.flatMap(l => l.stops || []);
        const busLegs = legs.filter(l => l.type === 'bus');
        const transfersCount = Math.max(0, busLegs.length - 1);
        const pathRoutes = busLegs.flatMap(l => [l.route_name, ...(l.alternative_lines || []).slice(0, 3)]);
        return {
            stops,
            legs,
            transfersCount,
            isDirect: transfersCount === 0,
            lineNames: busLegs.map(l => l.route_name),
            mlEtaMinutes: Math.max(1, Math.round((trip.arrivalAt - trip.departureAt) / 60)),
            departureTime: formatClock(trip.departureAt),
            arrivalTime: formatClock(trip.arrivalAt),
            isNextDay: formatDay(trip.departureAt) !== formatDay(now),
            waitMinutes: Math.max(0, Math.round((trip.departureAt - now) / 60)),
            walkMeters: 0,
            pathRoutes: [...new Set(pathRoutes.filter(Boolean).map(r => String(r).trim()))],
            allowedStopIds: stops.filter(s => s.id !== undefined && s.id !== null).map(s => String(s.id))
        };
    }

    function showOptions(options) {
        plannerAddressResults.value = [];
        plannerOptions.value = options;
        selectPlannerOption(0);
    }

    async function calculateRoute() {
        const search = ++latestSearch;
        const isOutdated = () => search !== latestSearch;
        plannerError.value = '';
        plannerOptions.value = [];
        plannerResult.value = null;
        selectedOptionIndex.value = 0;
        originDropdownOpen.value = false;
        destDropdownOpen.value = false;
        plannerLoading.value = true;
        const engine = getMapEngine();
        const feedCity = activeFeedCity();

        try {
            // Resolve Origin if typed manually without clicking dropdown
            if (!plannerOriginStopId.value && !plannerOriginCoords.value && quickOriginQuery.value.trim()) {
                await resolveFreeTextOrigin(quickOriginQuery.value.trim());
            }

            if (!plannerOriginStopId.value && !plannerOriginCoords.value) {
                if (selectedStopRef.value) {
                    plannerOriginStopId.value = String(selectedStopRef.value.id);
                    plannerOriginCoords.value = [selectedStopRef.value.lat, selectedStopRef.value.lon];
                    quickOriginQuery.value = selectedStopRef.value.name;
                } else if (stopsRef.value.length > 0) {
                    plannerOriginStopId.value = String(stopsRef.value[0].id);
                    plannerOriginCoords.value = [stopsRef.value[0].lat, stopsRef.value[0].lon];
                    quickOriginQuery.value = stopsRef.value[0].name;
                }
            }

            // Resolve Destination if typed manually without clicking dropdown
            if (!plannerDestStopId.value && !plannerDestCoords.value && quickDestQuery.value.trim()) {
                await resolveFreeTextDestination(quickDestQuery.value.trim());
            }

            if (isOutdated()) return;

            const stopMap = new Map(stopsRef.value.map(s => [String(s.id), s]));
            const originStopObj = plannerOriginStopId.value ? stopMap.get(String(plannerOriginStopId.value)) : null;
            const destStopObj = plannerDestStopId.value ? stopMap.get(String(plannerDestStopId.value)) : null;

            const originCoords = plannerOriginCoords.value
                || (originStopObj ? [originStopObj.lat, originStopObj.lon] : null);
            const destCoords = plannerDestCoords.value
                || (destStopObj ? [destStopObj.lat, destStopObj.lon] : null);

            if (!originCoords || !destCoords) {
                plannerError.value = t('errLocationNotFound');
                return;
            }

            const straightDist = engine ? engine.map.distance(originCoords, destCoords) : 0;
            const originDetectedCity = plannerOriginCityId.value
                ? readyCitiesList.value.find(c => c.id === plannerOriginCityId.value)
                : detectCityForCoords(originCoords);
            const destDetectedCity = plannerDestCityId.value
                ? readyCitiesList.value.find(c => c.id === plannerDestCityId.value)
                : detectCityForCoords(destCoords);

            // Case 1: Both points are inside the same city (even if map is currently in Overview or another city)
            if (originDetectedCity && destDetectedCity && originDetectedCity.id === destDetectedCity.id && !plannerDestIsCityOnly.value) {
                const targetCityId = originDetectedCity.id;
                const cityStops = targetCityId === currentCityRef.value
                    ? stopsRef.value
                    : await TransitAPI.getStops(targetCityId);
                const cityStopMap = new Map(cityStops.map(s => [String(s.id), s]));

                const oCands = originStopObj && targetCityId === currentCityRef.value
                    ? [{ stop: originStopObj, distMeters: 0 }]
                    : findNearestInList(cityStops, originCoords[0], originCoords[1], 4);
                const dCands = destStopObj && targetCityId === currentCityRef.value
                    ? [{ stop: destStopObj, distMeters: 0 }]
                    : findNearestInList(cityStops, destCoords[0], destCoords[1], 4);

                let localRouteResp = null;
                let usedDest = dCands[0];

                sameCityLoop:
                for (const oC of oCands) {
                    for (const dC of dCands) {
                        if (String(oC.stop.id) === String(dC.stop.id)) continue;
                        try {
                            localRouteResp = await TransitAPI.getFastestRoute(oC.stop.id, dC.stop.id, targetCityId);
                            if (localRouteResp && localRouteResp.route && localRouteResp.route.length > 0) {
                                usedDest = dC;
                                break sameCityLoop;
                            }
                        } catch {
                            // Try next candidate pair
                        }
                    }
                }

                if (localRouteResp && Array.isArray(localRouteResp.legs) && localRouteResp.legs.length > 0) {
                    const walkM = usedDest ? usedDest.distMeters : 0;
                    const rawList = Array.isArray(localRouteResp.options) && localRouteResp.options.length > 0
                        ? localRouteResp.options
                        : [localRouteResp];
                    const hydratedList = [];
                    for (const rawOpt of rawList) {
                        hydratedList.push(await _hydrateOptionLegs(rawOpt, targetCityId, cityStopMap, walkM));
                    }
                    hydratedList.sort((a, b) => arrivalScore(a) - arrivalScore(b));
                    if (!isOutdated()) showOptions(hydratedList);
                    return;
                }
            }

            // Case 2: Cross-city, intercity, or city-only destination
            const isCrossCity = Boolean(
                plannerDestIsCityOnly.value ||
                plannerOriginIsCityOnly.value ||
                (originDetectedCity && destDetectedCity && originDetectedCity.id !== destDetectedCity.id) ||
                (originDetectedCity && !destDetectedCity && straightDist > 18000) ||
                (!originDetectedCity && destDetectedCity) ||
                isOverview() ||
                straightDist > 22000
            );

            if (isCrossCity) {
                const combinedOpts = await _computeCombinedMultimodalRoute(originCoords, originStopObj, destCoords);
                if (combinedOpts.length > 0) {
                    if (!isOutdated()) showOptions(combinedOpts);
                    return;
                }
            }

            // Case 3: Direct query against active feed city
            if (!originStopObj || !destStopObj) {
                if (!isOutdated()) plannerError.value = t('errNoRouteFound');
                return;
            }

            const candLimit = feedCity === INTERCITY_ID ? 12 : 4;
            const originCandidates = findNearestStopsList(originStopObj.lat, originStopObj.lon, candLimit);
            const destCandidates = findNearestStopsList(destCoords[0], destCoords[1], candLimit);

            let routeResponse = null;
            let usedDestCandidate = destCandidates[0];

            outerLoop:
            for (const oCand of originCandidates) {
                for (const dCand of destCandidates) {
                    if (String(oCand.stop.id) === String(dCand.stop.id)) continue;
                    try {
                        routeResponse = await TransitAPI.getFastestRoute(oCand.stop.id, dCand.stop.id, feedCity);
                        if (isOutdated()) return;
                        if (routeResponse && routeResponse.route && routeResponse.route.length > 0) {
                            plannerOriginStopId.value = String(oCand.stop.id);
                            plannerDestStopId.value = String(dCand.stop.id);
                            usedDestCandidate = dCand;
                            break outerLoop;
                        }
                    } catch {
                        // Ignore unreachable candidate pair
                    }
                }
            }

            if (!routeResponse || !routeResponse.legs || routeResponse.legs.length === 0) {
                const fallbackCombined = await _computeCombinedMultimodalRoute(originCoords, originStopObj, destCoords);
                if (fallbackCombined.length > 0) {
                    if (!isOutdated()) showOptions(fallbackCombined);
                    return;
                }
                if (!isOutdated()) plannerError.value = t('errNoRouteFound');
                return;
            }

            const walkMeters = plannerDestCoords.value ? usedDestCandidate.distMeters : 0;
            const rawOptionsList = Array.isArray(routeResponse.options) && routeResponse.options.length > 0
                ? routeResponse.options
                : [routeResponse];

            const hydratedList = [];
            for (const rawOpt of rawOptionsList) {
                const hydrated = await _hydrateOptionLegs(rawOpt, feedCity, stopMap, walkMeters);
                hydratedList.push(hydrated);
            }

            hydratedList.sort((a, b) => arrivalScore(a) - arrivalScore(b));

            if (!isOutdated()) showOptions(hydratedList);
        } catch (err) {
            if (!isOutdated()) plannerError.value = err.message || t('errComputeRoute');
        } finally {
            if (!isOutdated()) plannerLoading.value = false;
        }
    }

    function useMyGpsOrigin() {
        plannerError.value = '';
        originDropdownOpen.value = false;
        if (!navigator.geolocation) {
            plannerError.value = t('errGeoUnsupported');
            return;
        }

        plannerLoading.value = true;
        navigator.geolocation.getCurrentPosition(
            async (pos) => {
                plannerLoading.value = false;
                const userLat = pos.coords.latitude;
                const userLon = pos.coords.longitude;
                const engine = getMapEngine();

                plannerOriginCoords.value = [userLat, userLon];
                plannerOriginCityId.value = detectCityForCoords([userLat, userLon])?.id || null;
                plannerOriginIsCityOnly.value = false;
                quickOriginQuery.value = t('myGps');

                if (engine) {
                    engine.setUserGpsLocation(userLat, userLon);
                    engine.flyTo(userLat, userLon, isOverview() ? 9 : 16);
                }

                const nearest = findNearestStop(userLat, userLon);
                if (nearest && nearest.distMeters <= 15000) {
                    plannerOriginStopId.value = String(nearest.stop.id);
                    quickOriginQuery.value = nearest.stop.name;
                    if (engine) engine.highlightStop(nearest.stop.id);
                } else {
                    plannerOriginStopId.value = '';
                }

                if (plannerDestStopId.value || plannerDestCoords.value || quickDestQuery.value.trim()) {
                    await calculateRoute();
                }
            },
            (err) => {
                plannerLoading.value = false;
                plannerError.value = err.code === 1 ? t('errGeoDenied') : t('errGeoFailed');
            },
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
        );
    }

    function resetPlannerForCitySwitch() {
        cancelMapPinPick();
        quickDestExpanded.value = false;
        quickDestQuery.value = '';
        quickOriginQuery.value = '';
        originDropdownOpen.value = false;
        destDropdownOpen.value = false;
        plannerOriginStopId.value = '';
        plannerOriginCoords.value = null;
        plannerOriginCityId.value = null;
        plannerOriginIsCityOnly.value = false;
        plannerDestStopId.value = '';
        plannerDestCoords.value = null;
        plannerDestCityId.value = null;
        plannerDestIsCityOnly.value = false;
        plannerOriginAddressResults.value = [];
        plannerAddressResults.value = [];
        plannerWalkMeters.value = 0;
        plannerOptions.value = [];
        selectedOptionIndex.value = 0;
        plannerResult.value = null;
        plannerError.value = '';
    }

    function formatDuration(minutes) {
        const mins = Math.max(1, Math.round(Number(minutes) || 0));
        if (mins < 60) return `${mins} min`;
        const h = Math.floor(mins / 60);
        const m = mins % 60;
        return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }

    function formatWalkMins(meters) {
        return (!meters || meters <= 0) ? 1 : Math.max(1, Math.round(meters / 75));
    }

    function getLegWalkMins(leg) {
        if (leg.duration_minutes) return leg.duration_minutes;
        if (!leg.stops || leg.stops.length < 2) return 1;
        let totalMeters = 0;
        const engine = getMapEngine();
        if (engine) {
            for (let i = 0; i < leg.stops.length - 1; i++) {
                const a = leg.stops[i];
                const b = leg.stops[i + 1];
                if (a.lat && a.lon && b.lat && b.lon) {
                    totalMeters += engine.map.distance([a.lat, a.lon], [b.lat, b.lon]);
                }
            }
        }
        return Math.max(1, Math.round(totalMeters / 75));
    }

    return {
        quickDestExpanded, quickDestQuery, quickOriginQuery, originDropdownOpen, destDropdownOpen,
        plannerOriginStopId, plannerOriginCoords, plannerOriginCityId, plannerOriginIsCityOnly,
        plannerDestStopId, plannerDestCoords, plannerDestCityId, plannerDestIsCityOnly,
        plannerOriginAddressResults, plannerAddressResults, plannerOptions, selectedOptionIndex, plannerResult,
        plannerLoading, plannerError, pickMode,
        matchingOriginCities, matchingOriginStops, matchingDestCities, matchingDestStops,
        findNearestStopsList, resetPlannerForCitySwitch, clearPlannerRoute, selectPlannerOption,
        onQuickOriginInput, chooseOriginCity, chooseOriginStop, chooseOriginAddress,
        onQuickDestInput, chooseDestCity, chooseDestStop, chooseDestAddress,
        startMapPinPick, cancelMapPinPick, swapOriginDest,
        calculateRoute, useMyGpsOrigin, formatDuration, formatWalkMins, getLegWalkMins
    };
}