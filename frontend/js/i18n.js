const { ref } = Vue;

const LANG_STORAGE_KEY = 'transit_lang_v1';

function detectInitialLanguage() {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'ro' || saved === 'en') return saved;
    const browserLang = (navigator.language || navigator.userLanguage || 'en').toLowerCase();
    return browserLang.startsWith('ro') ? 'ro' : 'en';
}

export const currentLang = ref(detectInitialLanguage());
document.documentElement.lang = currentLang.value;

export function setLanguage(lang) {
    if (lang !== 'en' && lang !== 'ro') return;
    currentLang.value = lang;
    localStorage.setItem(LANG_STORAGE_KEY, lang);
    document.documentElement.lang = lang;
}

const TRANSLATIONS = {
    en: {
        // Navigation & Header
        allCitiesOverview: 'All Cities (Overview)',
        notBuilt: 'Not built',
        linesTab: 'Lines',
        intercityTab: 'Intercity',
        stationsTab: 'Stations',
        citiesTab: 'Cities',
        activeCountBadge: 'Active',
        intercityCountBadge: 'Intercity',
        serverDisconnected: 'Cannot connect to server',
        loadingNetwork: 'Loading network...',
        syncingLiveFeed: 'Syncing live feed...',
        loadingMapOverlayTitle: 'Loading Transit Network',
        loadingMapOverlaySub: 'Fetching map tiles, stations & live vehicles...',
        overviewHint: 'Click a city pin or zoom in for local transit',
        clearMapEsc: 'Clear Map (Esc)',

        // Legend & Directions
        legendBus: 'Bus',
        legendTrolley: 'Trolley',
        legendTram: 'Tram',
        legendMetro: 'Metro',
        legendIntercityBus: 'Intercity Bus',
        legendTrain: 'Train',
        dirAll: 'All',
        dirTur: 'Tur',
        dirRetur: 'Retur',
        dirBoth: 'Both',
        interRegioRidesBtn: 'Inter-Regio Rides',

        // Categories
        catUrbanBus: 'Urban Bus',
        catTrolleybus: 'Trolleybus',
        catTram: 'Tram',
        catMetro: 'Metro',
        catMetropolitan: 'Metro',
        catNightBus: 'Night Bus',
        catIntercityBus: 'Intercity Bus',
        catIntercityTrain: 'Intercity Train',

        // Filters & Lists
        filterAll: 'All',
        filterBus: 'Bus',
        filterTrolley: 'Trolley',
        filterTram: 'Tram',
        filterMetropolitan: 'Metro',
        filterIntercityBuses: 'Intercity Buses',
        filterTrains: 'Trains',
        sortLiveFirst: 'Live first',
        sortByCode: 'By code',
        filterLinesPlaceholder: 'Filter lines...',
        filterStationsPlaceholder: 'Filter stations list...',
        filterCitiesPlaceholder: 'Filter cities...',
        activeVehiclesPill: 'active',
        liveGpsTimetable: 'Live GPS + Timetable',
        scheduledTimetableSim: 'Scheduled Timetable Simulation',
        datasetNotBuilt: 'Dataset not built',
        exploreCity: 'Explore ›',
        linesAndEtas: 'Lines & ETAs ›',

        // Line Details & Timetable
        allLinesBack: '← All Lines',
        deselect: 'Deselect ✕',
        vehiclesOnRoute: 'vehicles on route',
        stationsOnLine: 'Stations on Line',
        timetableTab: 'Timetable',
        loadingStationsOn: 'Loading stations on',
        noStationsMapped: 'No stations mapped for this line shape.',
        scheduleBtn: 'Schedule',
        liveEtasBtn: 'Live ETAs ›',
        departuresFromStation: 'Departures from Station:',
        departureTerminal: 'Departure Terminal',
        selectedStationLabel: 'Selected Station',
        stationPrefix: 'Station:',
        weekdayBtn: 'Weekday',
        weekendBtn: 'Weekend',
        stopPrefix: 'Stop',

        // Station Details
        allStationsBack: '← All Stations',
        refreshBtn: 'Refresh',
        routeFromHere: 'Route from here',
        linesStoppingHere: 'Lines Stopping Here:',
        loadingLinesArrivals: 'Loading lines & live arrivals for',
        noVehiclesScheduled: 'No vehicles currently scheduled for this station.',
        clickForSchedule: 'Click for schedule',
        dueNow: 'Due now',
        scheduledLabel: 'Scheduled',

        // Route Planner
        whereToCityPlaceholder: 'Where to? Search place, station, or another city...',
        whereToOverviewPlaceholder: 'Where to? Search city or intercity station...',
        startFrom: 'START FROM:',
        myGps: '📍 My GPS',
        mapPin: '🗺️ Map Pin',
        clickMap: 'Click map...',
        swap: '⇅ Swap',
        loadingStationsOption: 'Loading stations...',
        pickDestOnMap: '🎯 Pick Destination on Map',
        clickDestOnMap: '🎯 Click destination on map...',
        getDirections: 'Get Directions',
        stationTag: 'Station',
        placeTag: 'Place',
        findingPaths: 'Finding fastest & direct paths...',
        suggestedRoutesTitle: 'Suggested Routes (Sorted by Time):',
        directTag: 'Direct',
        tomorrowTag: 'Tomorrow',
        departsLabel: 'Departs',
        arrivesLabel: 'Arrives',
        transferSingle: 'transfer',
        transferPlural: 'transfers',
        directNoTransfer: 'Direct Connection (No Transfer)',
        transferUpperSingle: 'Transfer',
        transferUpperPlural: 'Transfers',
        stopsCount: 'stops',
        stopSingle: 'stop',
        minWalk: 'min walk',
        walkTransfer: 'Walk / Transfer',
        orLabel: 'or',
        boardLabel: 'Board:',
        swapAtLabel: 'Get off / Swap at:',
        arriveLabel: 'Arrive:',
        pickOriginBanner: 'Click anywhere on the map to set Start Point',
        pickDestBanner: 'Click anywhere on the map to set Destination',
        pickBannerSub: 'We will automatically snap to the nearest station & calculate your route',
        cancelEsc: 'Cancel (Esc)',
        errNoStations: 'No transit stations loaded.',
        errLocationNotFound: 'Location not found on the map. Try another address or pick a pin on the map.',
        errOriginMatch: 'Could not match departure station.',
        errDestMatch: 'Could not match destination station.',
        errNoRouteFound: 'No transit route found between these locations.',
        errComputeRoute: 'Could not compute route.',
        errGeoUnsupported: 'Geolocation API is not supported.',
        errGeoDenied: 'Location permission denied.',
        errGeoFailed: 'Your device could not determine its position.',

        // Vehicle Inspector & Statuses
        linePrefix: 'Line',
        speedLabel: 'SPEED',
        statusLabel: 'STATUS',
        followVehicle: 'Follow Vehicle',
        unfollowVehicle: 'Unfollow',
        closeBtn: 'Close',
        yourGpsTooltip: '📍 Your Exact GPS Position',
        statusScheduledTimetable: 'Scheduled (Timetable)',
        statusScheduled: 'Scheduled',
        statusMoving: 'Moving',
        statusBoarding: 'Boarding',
        statusAtStation: 'At Station',
        statusInTraffic: 'In Traffic',
        statusSignalLost: 'Signal Lost',

        // Settings Menu
        settingsBtn: 'Settings',
        settingsTitle: 'Preferences',
        settingLanguage: 'Language',
        settingTheme: 'Appearance',
        themeLight: 'Light',
        themeDark: 'Dark',
        settingStops: 'Station Markers',
        stopsVisible: 'Visible',
        stopsHidden: 'Hidden',
        settingStartup: 'Default Startup View',
        startupLastCity: 'Last City',
        startupOverview: 'Country Overview',
        clearCacheBtn: 'Clear Local Cache & Reload'
    },
    ro: {
        // Navigation & Header
        allCitiesOverview: 'Toate orașele (Prezentare)',
        notBuilt: 'Indisponibil',
        linesTab: 'Linii',
        intercityTab: 'Interurban',
        stationsTab: 'Stații',
        citiesTab: 'Orașe',
        activeCountBadge: 'Active',
        intercityCountBadge: 'Interurbane',
        serverDisconnected: 'Nu se poate conecta la server',
        loadingNetwork: 'Se încarcă rețeaua...',
        syncingLiveFeed: 'Se sincronizează...',
        loadingMapOverlayTitle: 'Se încarcă rețeaua de transport',
        loadingMapOverlaySub: 'Se încarcă harta, stațiile și vehiculele live...',
        overviewHint: 'Apasă pe un oraș sau apropie harta pentru transport local',
        clearMapEsc: 'Curăță harta (Esc)',

        // Legend & Directions
        legendBus: 'Autobuz',
        legendTrolley: 'Troleibuz',
        legendTram: 'Tramvai',
        legendMetro: 'Metro',
        legendIntercityBus: 'Autobuz interurban',
        legendTrain: 'Tren',
        dirAll: 'Toate',
        dirTur: 'Tur',
        dirRetur: 'Retur',
        dirBoth: 'Ambele',
        interRegioRidesBtn: 'Curse Inter-Regio',

        // Categories
        catUrbanBus: 'Autobuz urban',
        catTrolleybus: 'Troleibuz',
        catTram: 'Tramvai',
        catMetro: 'Metro',
        catMetropolitan: 'Metro',
        catNightBus: 'Autobuz de noapte',
        catIntercityBus: 'Autobuz interurban',
        catIntercityTrain: 'Tren interurban',

        // Filters & Lists
        filterAll: 'Toate',
        filterBus: 'Autobuz',
        filterTrolley: 'Troleibuz',
        filterTram: 'Tramvai',
        filterMetropolitan: 'Metro',
        filterIntercityBuses: 'Autobuze interurbane',
        filterTrains: 'Trenuri',
        sortLiveFirst: 'Active primele',
        sortByCode: 'După cod',
        filterLinesPlaceholder: 'Filtrează liniile...',
        filterStationsPlaceholder: 'Filtrează stațiile...',
        filterCitiesPlaceholder: 'Filtrează orașele...',
        activeVehiclesPill: 'active',
        liveGpsTimetable: 'GPS Live + Orar',
        scheduledTimetableSim: 'Simulare după orar',
        datasetNotBuilt: 'Date neîncărcate',
        exploreCity: 'Explorează ›',
        linesAndEtas: 'Linii și sosiri ›',

        // Line Details & Timetable
        allLinesBack: '← Toate liniile',
        deselect: 'Deselectează ✕',
        vehiclesOnRoute: 'vehicule pe traseu',
        stationsOnLine: 'Stații pe traseu',
        timetableTab: 'Orar',
        loadingStationsOn: 'Se încarcă stațiile pentru',
        noStationsMapped: 'Nu există stații mapate pentru acest traseu.',
        scheduleBtn: 'Orar',
        liveEtasBtn: 'Sosiri live ›',
        departuresFromStation: 'Plecări din stația:',
        departureTerminal: 'Capăt de linie',
        selectedStationLabel: 'Stația selectată',
        stationPrefix: 'Stație:',
        weekdayBtn: 'Luni - Vineri',
        weekendBtn: 'Weekend',
        stopPrefix: 'Stația',

        // Station Details
        allStationsBack: '← Toate stațiile',
        refreshBtn: 'Actualizează',
        routeFromHere: 'Rută de aici',
        linesStoppingHere: 'Linii care opresc aici:',
        loadingLinesArrivals: 'Se încarcă liniile și sosirile pentru',
        noVehiclesScheduled: 'Niciun vehicul programat momentan în această stație.',
        clickForSchedule: 'Apasă pentru orar',
        dueNow: 'Acum',
        scheduledLabel: 'Programat',

        // Route Planner
        whereToCityPlaceholder: 'Încotro? Caută loc, stație sau alt oraș...',
        whereToOverviewPlaceholder: 'Încotro? Caută oraș sau stație interurbană...',
        startFrom: 'PLECARE DIN:',
        myGps: '📍 GPS-ul meu',
        mapPin: '🗺️ Pin pe hartă',
        clickMap: 'Apasă pe hartă...',
        swap: '⇅ Inversează',
        loadingStationsOption: 'Se încarcă stațiile...',
        pickDestOnMap: '🎯 Alege destinația pe hartă',
        clickDestOnMap: '🎯 Apasă destinația pe hartă...',
        getDirections: 'Calculează ruta',
        stationTag: 'Stație',
        placeTag: 'Locație',
        findingPaths: 'Se caută rutele rapide și directe...',
        suggestedRoutesTitle: 'Rute sugerate (sortate după timp):',
        directTag: 'Direct',
        tomorrowTag: 'Mâine',
        departsLabel: 'Plecare',
        arrivesLabel: 'Sosire',
        transferSingle: 'schimbare',
        transferPlural: 'schimbări',
        directNoTransfer: 'Conexiune directă (fără schimbare)',
        transferUpperSingle: 'Schimbare',
        transferUpperPlural: 'Schimbări',
        stopsCount: 'stații',
        stopSingle: 'stație',
        minWalk: 'min pe jos',
        walkTransfer: 'Mers pe jos / Transfer',
        orLabel: 'sau',
        boardLabel: 'Urcare:',
        swapAtLabel: 'Coborâre / Schimbare la:',
        arriveLabel: 'Sosire:',
        pickOriginBanner: 'Apasă oriunde pe hartă pentru punctul de plecare',
        pickDestBanner: 'Apasă oriunde pe hartă pentru destinație',
        pickBannerSub: 'Vom selecta automat cea mai apropiată stație și vom calcula ruta',
        cancelEsc: 'Anulează (Esc)',
        errNoStations: 'Nu există stații de transport încărcate.',
        errLocationNotFound: 'Locația nu a fost găsită pe hartă. Încearcă altă adresă sau alege un pin pe hartă.',
        errOriginMatch: 'Nu s-a putut identifica stația de plecare.',
        errDestMatch: 'Nu s-a putut identifica stația de destinație.',
        errNoRouteFound: 'Nu s-a găsit nicio rută între aceste locații.',
        errComputeRoute: 'Nu s-a putut calcula ruta.',
        errGeoUnsupported: 'Geolocalizarea nu este suportată de browser.',
        errGeoDenied: 'Permisiunea pentru locație a fost refuzată.',
        errGeoFailed: 'Dispozitivul nu a putut determina poziția.',

        // Vehicle Inspector & Statuses
        linePrefix: 'Linia',
        speedLabel: 'VITEZĂ',
        statusLabel: 'STARE',
        followVehicle: 'Urmărește vehiculul',
        unfollowVehicle: 'Oprește urmărirea',
        closeBtn: 'Închide',
        yourGpsTooltip: '📍 Poziția ta GPS exactă',
        statusScheduledTimetable: 'Programat (Orar)',
        statusScheduled: 'Programat',
        statusMoving: 'În mișcare',
        statusBoarding: 'În stație',
        statusAtStation: 'În stație',
        statusInTraffic: 'În trafic',
        statusSignalLost: 'Semnal pierdut',

        // Settings Menu
        settingsBtn: 'Setări',
        settingsTitle: 'Preferințe',
        settingLanguage: 'Limbă',
        settingTheme: 'Aspect',
        themeLight: 'Luminos',
        themeDark: 'Întunecat',
        settingStops: 'Stații pe hartă',
        stopsVisible: 'Vizibile',
        stopsHidden: 'Ascunse',
        settingStartup: 'Pornire implicită',
        startupLastCity: 'Ultimul oraș',
        startupOverview: 'Prezentare țară',
        clearCacheBtn: 'Șterge cache local și reîncarcă'
    }
};

export function t(key) {
    const lang = currentLang.value || 'en';
    return TRANSLATIONS[lang]?.[key] ?? TRANSLATIONS.en[key] ?? key;
}

const CATEGORY_MAP = {
    'Urban Bus': 'catUrbanBus',
    'Trolleybus': 'catTrolleybus',
    'Tram': 'catTram',
    'Metro': 'catMetro',
    'Metropolitan': 'catMetro',
    'Night Bus': 'catNightBus',
    'Intercity Bus': 'catIntercityBus',
    'Intercity Train': 'catIntercityTrain'
};

export function translateCategory(rawCategory) {
    const key = CATEGORY_MAP[rawCategory];
    return key ? t(key) : rawCategory;
}

const STATUS_MAP = {
    'Scheduled (Timetable)': 'statusScheduledTimetable',
    'Scheduled': 'statusScheduled',
    'Moving': 'statusMoving',
    'Boarding': 'statusBoarding',
    'At Station': 'statusAtStation',
    'In Traffic': 'statusInTraffic',
    'Signal Lost': 'statusSignalLost'
};

export function translateStatus(rawStatus) {
    const key = STATUS_MAP[rawStatus];
    return key ? t(key) : rawStatus;
}