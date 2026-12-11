// Version check - Auto-update quando env o versione cambia.
// Si ricarica solo DOPO aver cancellato tutte le cache e chiesto al service worker di aggiornarsi
// (prima la ricarica partiva mentre la cancellazione era ancora in corso)
let APP_FILE_VERSION = 'unknown';
fetch('./versione', { cache: 'no-store' })
    .then(r => r.text())
    .then(async text => {
        APP_FILE_VERSION = text.trim();
        const APP_VERSION = `${APP_CONFIG.ENV}-${APP_FILE_VERSION}`;
        const STORED_VERSION = localStorage.getItem('APP_VERSION');
        localStorage.setItem('APP_VERSION', APP_VERSION);
        if (STORED_VERSION && STORED_VERSION !== APP_VERSION) {
            console.log(`🔄 Versione app cambiata (${STORED_VERSION} → ${APP_VERSION}), ricarico...`);
            try {
                if ('caches' in window) {
                    const names = await caches.keys();
                    await Promise.all(names.map(name => caches.delete(name)));
                }
                if (navigator.serviceWorker) {
                    const registration = await navigator.serviceWorker.getRegistration();
                    if (registration) await registration.update();
                }
            } catch (e) {
                console.warn('⚠️ Pulizia cache non completa:', e);
            }
            location.reload();
        }
    })
    .catch(err => console.warn('⚠️ Non riesco a leggere la versione:', err));

// Firebase Config da config.js: senza un ambiente valido ('TEST' o 'PROD') l'app non parte
const currentConfig = APP_CONFIG.getConfig();
const firebaseConfig = APP_CONFIG.getFirebaseConfig();

let database = null;
let startupError = null;
if (!firebaseConfig) {
    startupError = `Configurazione non valida: ENV = '${APP_CONFIG.ENV}'. In config.js usa 'TEST' o 'PROD'.`;
} else {
    try {
        firebase.initializeApp(firebaseConfig);
        database = firebase.database();
        // L'accesso resta salvato sul dispositivo finché l'utente non esce
        firebase.auth().setPersistence(firebase.auth.Auth.Persistence.LOCAL);
        console.log(`🔧 Configurazione: ${currentConfig.name}`);
    } catch (error) {
        console.error('Errore avvio Firebase:', error);
        startupError = `Impossibile collegarsi al database (${currentConfig.name}). Ricarica la pagina.`;
    }
}

// Mostra l'errore al posto del caricamento: l'app non parte
function showStartupError(message) {
    console.error('❌ ' + message);
    const loadingScreen = document.getElementById('loadingScreen');
    if (!loadingScreen) return;
    loadingScreen.innerHTML = `
        <div style="text-align: center; color: white; padding: 24px; max-width: 420px;">
            <div style="font-size: 3rem; margin-bottom: 16px;">⚠️</div>
            <div id="startupErrorMessage" style="font-size: 1.1rem; font-weight: bold; line-height: 1.4;"></div>
        </div>`;
    document.getElementById('startupErrorMessage').textContent = message;
    loadingScreen.style.display = 'flex';
}

// Mostra badge per TEST
if (APP_CONFIG.ENV === 'TEST') {
    setTimeout(() => {
        const testBadge = document.getElementById('testBadge');
        if (testBadge) testBadge.style.display = 'block';
    }, 100);
}

class BacheaCalendar {

    constructor() {
        this.currentDate = new Date();
        this.selectedDate = null;
        this.selectedColor = 'color-yellow';
        this.events = {}; // events/{id} da Firebase: id -> evento (con il campo date)
        this.chatMessages = {}; // eventChats da Firebase: id evento/proposta -> {messages}
        this.readStatus = {}; // chatReadStatus/{uid}: id evento/proposta -> {lastReadTimestamp}
        this.notes = {}; // Indice derivato da this.events: data -> [eventi ordinati per orario]
        this.editingNote = null; // Evento aperto nel modal di modifica: {id, dateKey}
        this.isListView = false; // Toggle tra calendario e lista
        this.visibleColors = this.loadColorFilters(); // Colori visibili
        this.filters = this.loadFilters(); // Filtri rapidi della barra filtri (0.7.1)
        this.eventImageData = null;
        this.imageCache = {}; // Cache immagini: `${eventId}:${imageVersion}` -> dataURL
        this.currentEventLink = ''; // Link in aggiunta
        this.cropper = null;
        this.currentCropType = null; // 'event' o 'edit'
        this.userId = null; // uid dell'account Firebase (lo stesso su tutti i dispositivi)
        this.username = null; // Username di login
        this.userName = null; // Nome visualizzato
        this.userNames = {}; // Mappa di userId -> nome
        this.eventsListener = null; // Listener per cambiamenti Firebase
        this.proposals = {}; // Eventi da fissare (senza data): proposals/{id}
        this.openProposalId = null; // Proposta aperta nel modal
        this.PRESENCE_BEAT_MS = 60000; // battito della presenza: ogni minuto
        this.PRESENCE_STALE_MS = 3 * 60000; // in primo piano: senza battito da 3 minuti l'omino sparisce
        this.PRESENCE_STALE_IDLE_MS = 15 * 60000; // in background (dorme): fino a 15 minuti
        this.BUBBLE_MS = 8000; // la nuvoletta dell'omino resta 8 secondi
        this.AVATAR_ASLEEP_MSG = '😴 Il tuo omino sta dormendo: non può parlare. Si sveglia quando entra qualcun altro.';
        this.setupCustomPopup();
        this.initializeAuth().then(() => this.init());
    }

    setupCustomPopup() {
        document.getElementById('popupCloseBtn').addEventListener('click', () => {
            document.getElementById('customPopup').style.display = 'none';
        });
    }

    // ===== Avvisi non invasivi =====
    // Piccola barra in basso che sparisce da sola (o al tocco). Usata quando un limite viene superato o
    // Firebase rifiuta un salvataggio: l'utente capisce cosa è successo e può segnalarlo all'amministratore.
    showToast(message, type = 'warning') {
        let box = document.getElementById('toastBox');
        if (!box) {
            box = document.createElement('div');
            box.id = 'toastBox';
            document.body.appendChild(box);
        }
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.textContent = message;
        toast.addEventListener('click', () => toast.remove());
        box.appendChild(toast);
        while (box.children.length > 3) box.firstChild.remove(); // al massimo 3 avvisi insieme
        setTimeout(() => toast.remove(), 7000);
    }

    // Salvataggio rifiutato: avviso breve con cosa non è riuscito e, se è un limite o un permesso, l'invito a segnalarlo
    notifyWriteError(action, error) {
        console.error(`Errore: ${action}`, error);
        this.logError(`${action}: ${(error && (error.code || error.message)) || error}`, 'salvataggio');
        const code = String((error && (error.code || error.message)) || '').toUpperCase();
        if (code.includes('PERMISSION_DENIED')) {
            this.showToast(`⚠️ ${action}: non consentito (superato un limite o permesso mancante). Se ti sembra un errore, scrivi all'amministratore.`);
        } else {
            this.showToast(`⚠️ ${action}: non riuscito. Controlla la connessione e riprova.`);
        }
    }

    showSuccessPopup(message) {
        const popup = document.getElementById('customPopup');
        const icon = document.getElementById('popupIcon');
        const messageEl = document.getElementById('popupMessage');
        icon.textContent = '✅';
        messageEl.textContent = message;
        messageEl.style.whiteSpace = 'pre-line';
        messageEl.style.textAlign = message.includes('\n') ? 'left' : '';
        popup.style.display = 'flex';
    }

    showErrorPopup(message) {
        const popup = document.getElementById('customPopup');
        const icon = document.getElementById('popupIcon');
        const messageEl = document.getElementById('popupMessage');
        icon.textContent = '❌';
        messageEl.textContent = message;
        messageEl.style.whiteSpace = 'pre-line'; // elenchi su più righe
        messageEl.style.textAlign = message.includes('\n') ? 'left' : '';
        popup.style.display = 'flex';
    }

    showConfirmDialog(message, okLabel = 'Elimina', okColor = '#f44336', cancelLabel = 'Annulla') {
        return new Promise((resolve) => {
            const modal = document.getElementById('confirmModal');
            const messageEl = document.getElementById('confirmMessage');
            const cancelBtn = document.getElementById('confirmCancelBtn');
            const okBtn = document.getElementById('confirmOkBtn');

            messageEl.textContent = message;
            messageEl.style.whiteSpace = 'pre-line';
            messageEl.style.textAlign = message.includes('\n') ? 'left' : '';
            cancelBtn.textContent = cancelLabel;
            okBtn.textContent = okLabel;
            okBtn.style.background = okColor;
            modal.style.display = 'flex';

            const handleCancel = () => {
                modal.style.display = 'none';
                cancelBtn.removeEventListener('click', handleCancel);
                okBtn.removeEventListener('click', handleOk);
                resolve(false);
            };

            const handleOk = () => {
                modal.style.display = 'none';
                cancelBtn.removeEventListener('click', handleCancel);
                okBtn.removeEventListener('click', handleOk);
                resolve(true);
            };

            cancelBtn.addEventListener('click', handleCancel);
            okBtn.addEventListener('click', handleOk);

            // Chiudi premendo ESC
            const handleEsc = (e) => {
                if (e.key === 'Escape') {
                    handleCancel();
                    document.removeEventListener('keydown', handleEsc);
                }
            };
            document.addEventListener('keydown', handleEsc);
        });
    }

    showEventDeletedDialog() {
        const popup = document.getElementById('customPopup');
        const icon = document.getElementById('popupIcon');
        const messageEl = document.getElementById('popupMessage');
        const closeBtn = document.getElementById('popupCloseBtn');

        icon.textContent = '🗑️';
        messageEl.textContent = 'L\'evento a cui stavi partecipando è stato eliminato';
        popup.style.display = 'flex';

        // Rimuovi i vecchi listener dal bottone
        const newCloseBtn = closeBtn.cloneNode(true);
        closeBtn.parentNode.replaceChild(newCloseBtn, closeBtn);

        newCloseBtn.addEventListener('click', () => {
            popup.style.display = 'none';
            this.editingNote = null;
            const editModal = document.getElementById('editModal');
            if (editModal) {
                editModal.classList.remove('active');
                editModal.style.display = 'none';
            }
            this.render();
        });
    }

    // ===== Account: login con username e password =====
    // Firebase Auth (email/password): lo username diventa un'email fittizia "username@bacheca.local",
    // che serve solo a Firebase. Nessuna email viene mai inviata.
    // users/{uid}: {username, name, createdAt}

    getDeviceInfo() {
        // Rileva browser
        let browser = 'Unknown';
        const ua = navigator.userAgent.toLowerCase();

        if (ua.indexOf('edg/') > -1) browser = 'Edge';
        else if (ua.indexOf('opr/') > -1) browser = 'Opera';
        else if (ua.indexOf('chrome') > -1 && ua.indexOf('chromium') === -1) browser = 'Chrome';
        else if (ua.indexOf('firefox') > -1) browser = 'Firefox';
        else if (ua.indexOf('safari') > -1 && ua.indexOf('chrome') === -1) browser = 'Safari';
        else if (ua.indexOf('trident') > -1) browser = 'IE';

        // Rileva tipo di dispositivo
        let deviceType = 'Desktop';
        if (navigator.userAgentData && navigator.userAgentData.mobile) {
            deviceType = 'Mobile';
        } else if (ua.indexOf('mobile') > -1 || ua.indexOf('android') > -1 || ua.indexOf('iphone') > -1 || ua.indexOf('ipad') > -1) {
            deviceType = 'Mobile';
        } else if (ua.indexOf('tablet') > -1 || ua.indexOf('ipad') > -1) {
            deviceType = 'Tablet';
        }

        // Sistema operativo
        let os = 'Altro';
        if (/android/.test(ua)) os = 'Android';
        else if (/iphone|ipad|ipod/.test(ua) || (ua.indexOf('macintosh') > -1 && navigator.maxTouchPoints > 1)) os = 'iOS';
        else if (/windows/.test(ua)) os = 'Windows';
        else if (/mac os/.test(ua)) os = 'macOS';
        else if (/linux|cros/.test(ua)) os = 'Linux';

        // Aperta come app installata o nel browser
        const installed = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

        return { browser, deviceType, os, installed };
    }

    // Schermo: dimensioni della finestra e densità (es. "390×844 · 3x")
    describeScreen() {
        return `${window.innerWidth}×${window.innerHeight} · ${Math.round((window.devicePixelRatio || 1) * 10) / 10}x`.slice(0, 40);
    }

    // Lingua e fuso orario (es. "it-IT · Europe/Rome")
    describeLanguage() {
        let tz = '';
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* vecchi browser */ }
        return `${navigator.language || '?'}${tz ? ' · ' + tz : ''}`.slice(0, 60);
    }

    // ===== 🐞 Registro degli errori (0.6.1) =====
    // errors/{uid}/{id}: {msg, where, at, version, device, screen, lang, online}. Solo il testo dell'errore e il punto
    // del codice, mai contenuti (messaggi, eventi, password). Al massimo 20 per utente; li legge solo l'amministratore
    setupErrorLog() {
        this.errorLogCount = 0;
        this.errorLogRecent = {};
        window.addEventListener('error', (e) => {
            const where = e.filename ? `${String(e.filename).split('/').pop()}:${e.lineno || 0}:${e.colno || 0}` : '';
            this.logError((e.error && e.error.message) || e.message || 'Errore sconosciuto', where);
        });
        window.addEventListener('unhandledrejection', (e) => {
            const reason = e.reason || {};
            this.logError(`Promessa rifiutata: ${reason.message || reason.code || reason}`, (reason.stack || '').split('\n')[1] || '');
        });
    }

    logError(message, where = '') {
        if (!this.userId || typeof database === 'undefined' || !database) return;
        const msg = String(message || '').slice(0, 300);
        const now = Date.now();
        if (this.errorLogRecent[msg] && now - this.errorLogRecent[msg] < 60000) return; // stesso errore: una volta al minuto
        if (this.errorLogCount >= 10) return; // al massimo 10 per apertura dell'app
        this.errorLogRecent[msg] = now;
        this.errorLogCount++;
        const entry = {
            msg, where: String(where || '').trim().slice(0, 200), at: now,
            version: String(typeof APP_FILE_VERSION !== 'undefined' ? APP_FILE_VERSION : '').slice(0, 20),
            device: this.describeDevice(), screen: this.describeScreen(), lang: this.describeLanguage(),
            online: navigator.onLine !== false
        };
        const ref = database.ref(`errors/${this.userId}`);
        ref.push(entry).then(() => ref.once('value')).then(snapshot => {
            // Tengo solo gli ultimi 20
            const keys = Object.keys(snapshot.val() || {}).sort();
            if (keys.length > 20) {
                const updates = {};
                keys.slice(0, keys.length - 20).forEach(k => { updates[k] = null; });
                return ref.update(updates);
            }
        }).catch(() => { /* regole vecchie senza "errors": niente registro */ });
    }

    // Ultimo dispositivo usato, salvato nelle statistiche: lo vede l'amministratore (aiuta a capire i problemi)
    describeDevice() {
        const d = this.getDeviceInfo();
        const type = { Mobile: 'telefono', Tablet: 'tablet', Desktop: 'PC' }[d.deviceType] || d.deviceType;
        return `${d.browser} · ${d.os} · ${type}${d.installed ? ' · app installata' : ''}`.slice(0, 120);
    }

    normalizeUsername(raw) {
        return (raw || '').trim().toLowerCase();
    }

    isValidUsername(username) {
        return /^[a-z0-9._-]{3,20}$/.test(username);
    }

    usernameToEmail(username) {
        return `${username}@bacheca.local`;
    }

    // Nuovo iscritto: email all'amministratore tramite EmailJS (chiavi in config.js → emailjs).
    // Il destinatario e il testo stanno nel modello su emailjs.com, non qui. Se l'invio non riesce
    // la registrazione va avanti lo stesso: l'iscritto si vede comunque nella pagina Amministrazione.
    notifyAdminNewUser(username, name) {
        const cfg = (typeof APP_CONFIG !== 'undefined' && APP_CONFIG.emailjs) || {};
        if (!cfg.serviceId || !cfg.templateId || !cfg.publicKey) return; // non configurato
        const env = (APP_CONFIG.getConfig() || {}).name || APP_CONFIG.ENV;
        const device = this.getDeviceInfo ? this.getDeviceInfo() : {};
        fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: cfg.serviceId,
                template_id: cfg.templateId,
                user_id: cfg.publicKey,
                template_params: {
                    nome: name,
                    username: username,
                    data: new Date().toLocaleString('it-IT', { dateStyle: 'full', timeStyle: 'short' }),
                    ambiente: env,
                    dispositivo: device.browser ? `${device.browser} (${device.deviceType})` : navigator.userAgent,
                    indirizzo: location.origin + location.pathname
                }
            })
        }).then(response => {
            if (!response.ok) return response.text().then(t => console.warn('EmailJS: email non inviata', response.status, t));
        }).catch(error => console.warn('EmailJS: email non inviata', error));
    }

    authErrorMessage(error) {
        const messages = {
            'auth/invalid-credential': 'Username o password errati',
            'auth/invalid-login-credentials': 'Username o password errati',
            'auth/wrong-password': 'Username o password errati',
            'auth/user-not-found': 'Username o password errati',
            'auth/invalid-email': 'Username non valido',
            'auth/email-already-in-use': 'Questo username è già usato da qualcun altro',
            'auth/weak-password': 'Password troppo corta: almeno 6 caratteri',
            'auth/too-many-requests': 'Troppi tentativi. Riprova tra qualche minuto',
            'auth/network-request-failed': 'Connessione assente. Controlla la rete e riprova',
            'auth/operation-not-allowed': 'Login non abilitato su Firebase (Authentication → Email/Password)',
            'auth/configuration-not-found': 'Authentication non attivata su questo progetto Firebase (Authentication → Inizia → Email/Password)',
            'auth/requires-recent-login': 'Per sicurezza esci, rientra e riprova',
            'app/blocked': 'Questo account è stato bloccato dall\'amministratore.',
            'app/name-taken': 'Questo nome è già usato da un altro utente: scegline un altro'
        };
        return messages[error && error.code] || `Errore: ${(error && error.message) || error}`;
    }

    // Aspetta la sessione salvata; se non c'è, mostra login/registrazione
    async initializeAuth() {
        const auth = firebase.auth();
        const user = await new Promise(resolve => {
            const unsubscribe = auth.onAuthStateChanged(u => {
                unsubscribe();
                resolve(u);
            });
        });

        let blockedMessage = '';
        if (user) {
            try {
                await this.loadUserProfile(user);
            } catch (error) {
                if (!error || error.code !== 'app/blocked') throw error;
                blockedMessage = this.authErrorMessage(error);
                this.userId = null;
            }
        }
        if (!user || blockedMessage) {
            await this.promptForLogin(blockedMessage);
        }

        // Se la sessione finisce (logout da un'altra scheda) ricarico: torna la schermata di login.
        // Se in un'altra scheda dello stesso browser si entra con un ALTRO account, l'accesso cambia anche qui:
        // ricarico, altrimenti questa scheda continuerebbe come il vecchio utente senza poter scrivere (omino bloccato a letto)
        auth.onAuthStateChanged(u => {
            if (!this.userId) return;
            if (!u || u.uid !== this.userId) location.reload();
        });

        // Iscritto non ancora approvato: vede solo la schermata di attesa, il resto della Bacheca non parte
        if (this.showWelcomeVideo) {
            this.showWelcomeVideo = false;
            this.newsAlreadySeen = true; // appena registrato: niente segnale delle novità, c'è già la guida
            await this.playVideo('usage'); // appena registrato: la guida all'uso (finisce con "Salta" o "Fine")
        }
        if (!this.isApproved) await this.showPendingScreen(); // non finisce: all'approvazione la pagina si ricarica
    }

    // ===== 📘 Guida "come funziona" a schede (0.6.1) =====
    // Immagini in immagini/guida/01.jpg ... e scritte qui sotto (una per immagine, nello stesso ordine).
    // Per cambiare la guida: sostituire le immagini e/o modificare le scritte.
    // Due guide (0.7.1): 'registration' (prima di registrarsi, dal pulsante "❓ Guida") e 'usage' (l'uso dell'app:
    // dopo la registrazione e da ⚙️ → 📘 Manuale, a capitoli: getGuideChapters). Immagini in immagini/guida/, una scritta per immagine.
    getGuideSlides(part = 'usage') {
        const img = name => `immagini/guida/${name}.jpg`;
        if (part === 'registration') {
            return [
                { img: img('registrazione'), text: 'Prima di entrare: ecco come ci si registra' },
                { img: img('02'), text: 'Registrati con username, nome e password' },
                { img: img('03'), text: 'Aspetta di essere approvato: poi la Bacheca si apre da sola, con la guida all\'uso' }
            ];
        }
        return this.getGuideChapters().flatMap(chapter => chapter.slides);
    }

    // 📘 Manuale (0.9.1): le schede della guida all'uso divise in capitoli. Dal menu si apre l'indice
    // (i "segnalibri"): un tocco su un capitolo mostra solo le sue schede, "Guarda tutto" le mostra tutte.
    // Ogni scheda: n = numero dell'immagine in immagini/guida/ (01.jpg …), text = la scritta sotto.
    getGuideChapters() {
        const slide = (n, text) => ({ img: `immagini/guida/${String(n).padStart(2, '0')}.jpg`, text });
        return [
            { icon: '👋', title: 'Benvenuto', slides: [
                slide(1, 'Benvenuto! Ecco come funziona la Bacheca'),
                slide(4, 'In alto vedi chi è collegato: ogni omino ha il suo nome')
            ] },
            { icon: '📋', title: 'Lista, calendario e filtri', slides: [
                slide(5, 'Nella Lista trovi gli eventi in ordine di data, con i dettagli più utili. In alto le proposte da fissare, in basso a destra il ➕'),
                slide(6, 'Oppure nel Calendario: passi dall\'uno all\'altro con l\'interruttore in alto. I viaggi sono strisce'),
                slide(7, 'Con 🔍 Filtri scegli cosa vedere: Partecipo, Creati da me e le categorie')
            ] },
            { icon: '➕', title: 'Creare un evento', slides: [
                slide(8, 'Crea un evento: nome, data, ora, luogo, categoria… oppure, in alto, scegli ✈️ Viaggio'),
                slide(23, 'Scelta la categoria compaiono i suoi 🏷️ Dettagli, tutti facoltativi: se non ti servono chiudili toccando il titolo')
            ] },
            { icon: '📌', title: 'Aprire un evento e partecipare', slides: [
                slide(12, 'Tocca un evento per vedere tutti i dettagli'),
                slide(13, 'In Partecipanti ti iscrivi e chatti con gli altri'),
                slide(25, 'Con 📅 Aggiungi al mio calendario lo metti nel calendario del telefono: Google o un altro')
            ] },
            { icon: '🗳️', title: 'Eventi da fissare', slides: [
                slide(15, 'Non sapete ancora il giorno? Proponete le date e votate quelle in cui ci siete con 👍 Ci sono')
            ] },
            { icon: '✈️', title: 'Viaggi e itinerario', slides: [
                slide(9, 'Il viaggio ha i suoi campi: da dove a dove, partenza e ritorno, budget a persona e posti'),
                slide(10, 'Nell\'Itinerario scrivete giorno per giorno programma, spostamenti, notti e tappe con i costi'),
                slide(11, 'Non sapete ancora quando partire? Con "Viaggio senza data" proponete e votate i periodi')
            ] },
            { icon: '🔔', title: 'Notifiche', slides: [
                slide(16, 'La campanella ti avvisa delle novità')
            ] },
            { icon: '🧍', title: 'Gli omini', slides: [
                slide(17, 'Gli omini si salutano e possono parlare'),
                slide(18, 'Dal menu, Omino: fai dire qualcosa al tuo omino'),
                slide(19, 'Chi esce va via da una porta. Se sei solo, il tuo omino dorme')
            ] },
            { icon: '⚙️', title: 'Menu e novità', slides: [
                slide(20, "Nel menu trovi Utente, Omino, 🎨 Personalizza, Modo d'uso, Manuale e News"),
                slide(24, 'In 🎨 Personalizza scegli testo grande, tema scuro, colore e il calendario del telefono'),
                slide(21, 'In 📰 News le novità di ogni versione: quando ce ne sono, sulla rotellina ⚙️ compare un pallino rosso'),
                slide(22, 'Tutto qui! Rivedi il manuale quando vuoi da ⚙️ → 📘 Manuale')
            ] }
        ];
    }

    // Apre la guida. Promessa risolta quando si chiude (Chiudi, Salta o Fine).
    // part 'registration': le 3 schede della registrazione. part 'usage': tutte le schede della guida all'uso
    // di fila (dopo la registrazione). manual = true (⚙️ → 📘 Manuale): prima l'indice dei capitoli; scelto un
    // capitolo si parte dalla sua prima scheda e si va avanti fino alla fine (finito un capitolo inizia il
    // successivo). A sinistra le linguette dei capitoli (#guideTabs): un tocco salta all'inizio di quel capitolo
    playVideo(part = 'usage', { manual = false } = {}) {
        this.trackFeature(part === 'registration' ? 'guide_registration' : 'guide_open');
        return new Promise(resolve => {
            const modal = document.getElementById('videoModal');
            const img = document.getElementById('guideImg');
            const text = document.getElementById('guideText');
            const count = document.getElementById('guideCount');
            const prev = document.getElementById('guidePrevBtn');
            const next = document.getElementById('guideNextBtn');
            const nav = document.getElementById('guideNav');
            const chapterLabel = document.getElementById('guideChapter');
            const index = document.getElementById('guideIndex');
            const tabs = document.getElementById('guideTabs');
            const skip = document.getElementById('videoSkipBtn');
            const loading = document.getElementById('loadingScreen');
            if (loading) loading.style.display = 'none';
            const chapters = part === 'registration' ? [] : this.getGuideChapters();
            const slides = this.getGuideSlides(part);
            // Prima scheda di ogni capitolo nell'elenco di tutte le schede
            const firstOf = chapters.map(c => slides.findIndex(s => s.img === c.slides[0].img));
            const chapterAt = (pos) => {
                let found = -1;
                firstOf.forEach((first, i) => { if (first >= 0 && first <= pos) found = i; });
                return found;
            };
            let position = 0;
            const esc = (t) => this.escapeHtml(t);
            tabs.innerHTML = manual ? chapters.map((c, i) =>
                `<button type="button" class="guide-tab" data-chapter="${i}" title="${esc(c.title)}" aria-label="${esc(c.title)}">${c.icon}</button>`).join('') : '';
            tabs.querySelectorAll('button').forEach(button => {
                button.onclick = () => {
                    this.trackFeature('manual_chapter');
                    goTo(firstOf[Number(button.dataset.chapter)]);
                };
            });
            const setSlideView = (visible) => {
                [img, text].forEach(el => { el.style.display = visible ? '' : 'none'; });
                nav.style.display = visible ? 'flex' : 'none';
                if (!visible) chapterLabel.style.display = 'none';
                index.style.display = visible ? 'none' : 'flex';
                tabs.style.display = manual && visible ? 'flex' : 'none';
                modal.classList.toggle('with-tabs', manual && visible);
                skip.textContent = manual ? 'Chiudi ✕' : 'Salta ⏭';
            };
            const show = () => {
                const slide = slides[position];
                img.src = slide.img;
                img.alt = slide.text;
                text.textContent = slide.text;
                const current = chapterAt(position);
                const chapter = chapters[current];
                chapterLabel.textContent = chapter ? `${chapter.icon} ${chapter.title}` : '';
                chapterLabel.style.display = chapter ? '' : 'none';
                tabs.querySelectorAll('button').forEach(button => button.classList.toggle('active', Number(button.dataset.chapter) === current));
                const activeTab = tabs.querySelector('button.active');
                if (activeTab && activeTab.scrollIntoView) activeTab.scrollIntoView({ block: 'nearest' });
                count.textContent = `${position + 1} / ${slides.length}`;
                prev.style.visibility = position === 0 ? 'hidden' : 'visible';
                next.textContent = position === slides.length - 1 ? 'Fine ✓' : 'Avanti ▶';
                if (slides[position + 1]) new Image().src = slides[position + 1].img; // la prossima è già pronta
            };
            const goTo = (pos) => {
                position = Math.max(0, Math.min(slides.length - 1, pos));
                setSlideView(true);
                show();
            };
            const showIndex = () => {
                index.innerHTML = `<div class="guide-index-title">📘 Manuale</div>
                    <div class="guide-index-sub">Tocca un capitolo per vedere come si fa</div>
                    <button type="button" class="guide-index-all" data-chapter="all">▶ Guarda tutto dall'inizio</button>
                    ${chapters.map((c, i) => `<button type="button" class="guide-index-item" data-chapter="${i}">
                        <span class="guide-index-icon">${c.icon}</span><span class="guide-index-name">${esc(c.title)}</span>
                        <span class="guide-index-count">${c.slides.length} ${c.slides.length === 1 ? 'scheda' : 'schede'} ›</span></button>`).join('')}`;
                index.querySelectorAll('button[data-chapter]').forEach(button => {
                    button.onclick = () => {
                        const which = button.dataset.chapter;
                        if (which === 'all') return goTo(0);
                        this.trackFeature('manual_chapter');
                        goTo(firstOf[Number(which)]);
                    };
                });
                setSlideView(false);
            };
            const go = (step) => {
                if (position + step >= slides.length) return close(true);
                position = Math.max(0, position + step);
                show();
            };
            const close = (finished = false) => {
                if (part !== 'registration') this.trackFeature(finished === true ? 'guide_done' : 'guide_skip');
                modal.style.display = 'none';
                modal.classList.remove('with-tabs');
                document.removeEventListener('keydown', onKey);
                modal.ontouchstart = modal.ontouchend = null;
                resolve();
            };
            const onKey = (e) => {
                if (e.key === 'Escape') close(false);
                else if (index.style.display !== 'none') return;
                else if (e.key === 'ArrowRight') go(1);
                else if (e.key === 'ArrowLeft') go(-1);
            };
            // Sul telefono: scorrere col dito verso sinistra = avanti, verso destra = indietro (non sull'indice)
            let touchX = null;
            modal.ontouchstart = (e) => { touchX = e.touches[0].clientX; };
            modal.ontouchend = (e) => {
                if (touchX === null || index.style.display !== 'none') return;
                const dx = e.changedTouches[0].clientX - touchX;
                touchX = null;
                if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1);
            };
            skip.onclick = () => close(false);
            prev.onclick = () => go(-1);
            next.onclick = () => go(1);
            document.addEventListener('keydown', onKey);
            if (manual) showIndex();
            else goTo(0);
            modal.style.display = 'flex';
        });
    }

    // ===== Approvazione dei nuovi iscritti (0.6.0) =====
    // approved/{uid} = true lo scrive l'amministratore. Con le regole vecchie (senza "approved") la lettura
    // viene rifiutata: in quel caso si considera approvato, così l'app nuova funziona anche prima delle regole nuove
    async loadApproval() {
        if (this.isAdmin) return true;
        try {
            const snapshot = await database.ref(`approved/${this.userId}`).once('value');
            return snapshot.val() === true;
        } catch (e) {
            return true;
        }
    }

    showPendingScreen() {
        return new Promise(() => {
            document.getElementById('loadingScreen') && (document.getElementById('loadingScreen').style.display = 'none');
            document.getElementById('pendingName').textContent = this.userName || this.username || '';
            document.getElementById('pendingModal').style.display = 'flex';
            document.getElementById('pendingLogoutBtn').onclick = async () => {
                this.userId = null; // evita il doppio reload
                await firebase.auth().signOut();
                location.reload();
            };
            // Appena l'amministratore approva (o blocca) si ricarica e si entra (o compare il messaggio di blocco)
            database.ref(`approved/${this.userId}`).on('value', snapshot => {
                if (snapshot.val() === true) location.reload();
            }, () => {});
            database.ref(`blocked/${this.userId}`).on('value', snapshot => {
                if (snapshot.exists()) location.reload();
            }, () => {});
        });
    }

    async loadUserProfile(user) {
        // Account bloccato dall'amministratore: si esce subito (le regole gli negano comunque tutto)
        const blocked = await database.ref(`blocked/${user.uid}`).once('value').then(s => s.exists()).catch(() => false);
        if (blocked) {
            await firebase.auth().signOut();
            const error = new Error('Account bloccato');
            error.code = 'app/blocked';
            throw error;
        }
        this.userId = user.uid;
        const snapshot = await database.ref(`users/${user.uid}`).once('value');
        const profile = snapshot.val();

        if (profile && profile.username) {
            this.username = profile.username;
            this.userName = profile.name || profile.username;
        } else {
            // Account senza profilo (registrazione interrotta): lo ricreo dallo username
            this.username = (user.email || '').split('@')[0];
            this.userName = this.username.slice(0, 10);
            const check = await this.readNameOwner(this.userName);
            const profileWrite = { [`users/${user.uid}`]: { username: this.username, name: this.userName, createdAt: Date.now() } };
            if (check.ok && !check.owner) profileWrite[`names/${this.nameKey(this.userName)}`] = user.uid;
            await database.ref().update(profileWrite);
        }
        this.userNames[this.userId] = this.userName;
        await this.loadRole();
        this.isApproved = await this.loadApproval();
        this.ensureMyNameReserved(); // chi era registrato prima dei nomi unici: prenota il suo nome
    }

    // ===== Nomi unici (0.6.1) =====
    // names/{chiave} = uid. La chiave ignora maiuscole, spazi e apostrofo tipografico: "To'Nino", "to nino" e
    // "To’Nino" sono lo stesso nome. DEVE coincidere con la funzione delle regole (firebase/database.rules.json)
    nameKey(name) {
        return String(name || '').toLowerCase()
            .split(' ').join('').split(' ').join('').split('​').join('')
            .split('’').join('\'')
            .replace(/[.$#\[\]\/]/g, '_');
    }

    // Cambia il nome di un utente (sé stesso, o un altro se admin) prenotando il nuovo e liberando il vecchio.
    // { taken: true } se il nome è già di un altro
    // Chi possiede un nome: { ok: true, owner } oppure { ok: false } se l'elenco non si può leggere (regole vecchie)
    async readNameOwner(name) {
        return database.ref(`names/${this.nameKey(name)}`).once('value')
            .then(s => ({ ok: true, owner: s.val() }))
            .catch(() => ({ ok: false }));
    }

    async claimName(uid, newName, oldName) {
        const key = this.nameKey(newName);
        const check = await this.readNameOwner(newName);
        if (!check.ok) { // regole vecchie: come prima, solo il nome
            await database.ref(`users/${uid}/name`).set(newName);
            return { ok: true };
        }
        if (check.owner && check.owner !== uid) return { taken: true };
        const updates = { [`users/${uid}/name`]: newName, [`names/${key}`]: uid };
        const oldKey = oldName ? this.nameKey(oldName) : null;
        if (oldKey && oldKey !== key) {
            const oldOwner = (await database.ref(`names/${oldKey}`).once('value').catch(() => null));
            if (oldOwner && oldOwner.val() === uid) updates[`names/${oldKey}`] = null;
        }
        await database.ref().update(updates);
        return { ok: true };
    }

    // All'accesso: se il mio nome non è ancora nell'elenco lo prenoto; se è già di un altro avviso (nome doppio)
    async ensureMyNameReserved() {
        if (!this.userId || !this.userName) return;
        try {
            const ref = database.ref(`names/${this.nameKey(this.userName)}`);
            const owner = (await ref.once('value')).val();
            if (!owner) await ref.set(this.userId);
            else if (owner !== this.userId) {
                setTimeout(() => this.showToast('⚠️ Il tuo nome è usato anche da un altro utente: cambialo da ⚙️ → 👤 Utente → ✏️ Cambia nome', 'warning'), 4000);
            }
        } catch (e) { /* regole vecchie senza "names": niente da fare */ }
    }

    promptForLogin(initialError = '') {
        return new Promise(resolve => {
            const modal = document.getElementById('authModal');
            const loginForm = document.getElementById('loginForm');
            const registerForm = document.getElementById('registerForm');
            const errorEl = document.getElementById('authError');
            const tabs = modal.querySelectorAll('.auth-tab');

            const showError = (message) => {
                errorEl.textContent = message;
                errorEl.style.display = message ? 'block' : 'none';
            };
            // Campo da correggere cerchiato di rosso (sparisce appena ci si scrive dentro)
            const markField = (id) => {
                const input = document.getElementById(id);
                if (!input) return;
                input.classList.add('field-error');
                input.addEventListener('input', () => input.classList.remove('field-error'), { once: true });
            };
            const clearMarks = (form) => form.querySelectorAll('.field-error').forEach(el => el.classList.remove('field-error'));

            const setBusy = (form, busy) => {
                form.querySelectorAll('button, input').forEach(el => el.disabled = busy);
            };

            const showTab = (tabName) => {
                tabs.forEach(tab => tab.classList.toggle('active', tab.dataset.tab === tabName));
                loginForm.style.display = tabName === 'login' ? 'block' : 'none';
                registerForm.style.display = tabName === 'register' ? 'block' : 'none';
                showError('');
                clearMarks(loginForm);
                clearMarks(registerForm);
                const firstInput = (tabName === 'login' ? loginForm : registerForm).querySelector('input');
                if (firstInput) firstInput.focus();
            };

            tabs.forEach(tab => tab.onclick = () => showTab(tab.dataset.tab));
            if (initialError) setTimeout(() => showError(initialError), 0);

            const finish = async (user) => {
                await this.loadUserProfile(user);
                modal.classList.remove('active');
                loginForm.reset();
                registerForm.reset();
                resolve();
            };

            loginForm.onsubmit = async (e) => {
                e.preventDefault();
                const username = this.normalizeUsername(document.getElementById('loginUsername').value);
                const password = document.getElementById('loginPassword').value;
                clearMarks(loginForm);
                if (!username || !password) {
                    if (!username) markField('loginUsername');
                    if (!password) markField('loginPassword');
                    showError('Inserisci username e password');
                    return;
                }

                showError('');
                setBusy(loginForm, true);
                try {
                    const cred = await firebase.auth().signInWithEmailAndPassword(this.usernameToEmail(username), password);
                    await finish(cred.user);
                } catch (error) {
                    // Credenziali sbagliate: non si sa quale dei due campi, quindi si segnano entrambi
                    if (/credential|password|user-not-found|invalid-email/.test(String(error && error.code))) {
                        markField('loginUsername');
                        markField('loginPassword');
                    }
                    showError(this.authErrorMessage(error));
                } finally {
                    setBusy(loginForm, false);
                }
            };

            // Registrazione: suggerimenti che si aggiornano mentre si scrive (verde = ok, rosso = da correggere)
            const setHint = (id, state, text) => {
                const hint = document.getElementById(id);
                hint.textContent = text;
                hint.classList.toggle('hint-ok', state === 'ok');
                hint.classList.toggle('hint-error', state === 'error');
            };
            const usernameInput = document.getElementById('registerUsername');
            const nameInput = document.getElementById('registerName');
            const passwordInput = document.getElementById('registerPassword');
            const confirmInput = document.getElementById('registerPasswordConfirm');
            // Username mentre si scrive: le maiuscole diventano subito minuscole e i caratteri non ammessi
            // non vengono scritti (con un avviso rosso che dice quale carattere è stato tolto)
            let rejectedChars = '';
            const cleanUsernameInput = () => {
                const value = usernameInput.value;
                const cursor = usernameInput.selectionStart;
                const lower = value.toLowerCase();
                const rejected = [...new Set(lower.replace(/[a-z0-9._-]/g, ''))];
                const cleaned = lower.replace(/[^a-z0-9._-]/g, '');
                rejectedChars = rejected.map(c => c === ' ' ? 'lo spazio' : `"${c}"`).join(', ');
                if (cleaned !== value) {
                    const removedBeforeCursor = lower.slice(0, cursor).replace(/[a-z0-9._-]/g, '').length;
                    usernameInput.value = cleaned;
                    const position = Math.max(0, cursor - removedBeforeCursor);
                    usernameInput.setSelectionRange(position, position);
                }
            };
            const checkRegisterFields = () => {
                const username = usernameInput.value;
                if (rejectedChars) {
                    setHint('registerUsernameHint', 'error', `Non puoi usare ${rejectedChars}: solo lettere senza accenti, numeri, punto (.), trattino (-) e _.`);
                } else if (!username) {
                    setHint('registerUsernameHint', '', 'Da 3 a 20 caratteri: lettere, numeri, punto (.), trattino (-) e _. Serve per entrare.');
                } else if (username.length < 3) {
                    setHint('registerUsernameHint', 'error', `Troppo corto: ancora ${3 - username.length} ${3 - username.length === 1 ? 'carattere' : 'caratteri'}.`);
                } else {
                    setHint('registerUsernameHint', 'ok', `✓ Entrerai come "${username}".`);
                }

                const name = nameInput.value.trim();
                setHint('registerNameHint', name ? 'ok' : '', name
                    ? `✓ Gli altri ti vedranno come "${name}" (${name.length}/10).`
                    : "Obbligatorio: un nome breve, fino a 10 caratteri (es. Ely, Maria, Ugo).");

                const password = passwordInput.value;
                if (!password) setHint('registerPasswordHint', '', 'Almeno 6 caratteri.');
                else if (password.length < 6) setHint('registerPasswordHint', 'error', `Troppo corta: ancora ${6 - password.length} ${6 - password.length === 1 ? 'carattere' : 'caratteri'}.`);
                else setHint('registerPasswordHint', 'ok', '✓ Password valida.');

                const confirm = confirmInput.value;
                if (!confirm) setHint('registerPasswordConfirmHint', '', 'Scrivi di nuovo la stessa password.');
                else if (confirm !== password) setHint('registerPasswordConfirmHint', 'error', 'Le due password non coincidono.');
                else setHint('registerPasswordConfirmHint', 'ok', '✓ Le password coincidono.');
            };
            document.getElementById('registerGuideBtn').onclick = () => this.playVideo('registration'); // la guida alla registrazione, prima di registrarsi
            usernameInput.oninput = () => { cleanUsernameInput(); checkRegisterFields(); };
            [nameInput, passwordInput, confirmInput].forEach(input => { input.oninput = checkRegisterFields; });
            checkRegisterFields();

            registerForm.onsubmit = async (e) => {
                e.preventDefault();
                const username = this.normalizeUsername(document.getElementById('registerUsername').value);
                const name = document.getElementById('registerName').value.trim();
                const password = document.getElementById('registerPassword').value;
                const confirm = document.getElementById('registerPasswordConfirm').value;

                clearMarks(registerForm);
                // Ogni campo sbagliato viene cerchiato di rosso; il messaggio in alto dice il primo da sistemare
                const problems = [];
                if (!this.isValidUsername(username)) problems.push(['registerUsername', 'Username: da 3 a 20 caratteri tra lettere, numeri, punto, trattino e _']);
                if (!name) problems.push(['registerName', 'Scrivi il nome con cui ti vedranno gli altri (fino a 10 caratteri)']);
                if (password.length < 6) problems.push(['registerPassword', 'Password troppo corta: almeno 6 caratteri']);
                if (password !== confirm) problems.push(['registerPasswordConfirm', 'Le due password non coincidono']);
                if (problems.length) {
                    problems.forEach(([id]) => markField(id));
                    showError(problems[0][1]);
                    document.getElementById(problems[0][0]).focus();
                    return;
                }

                showError('');
                setBusy(registerForm, true);
                let createdUser = null;
                try {
                    const cred = await firebase.auth().createUserWithEmailAndPassword(this.usernameToEmail(username), password);
                    createdUser = cred.user;
                    // Il nome deve essere libero (nomi unici, controllati anche dalle regole): se è già di un altro,
                    // l'account appena creato si annulla e si chiede un altro nome
                    const check = await this.readNameOwner(name);
                    if (check.ok && check.owner && check.owner !== cred.user.uid) {
                        const taken = new Error('Nome già usato');
                        taken.code = 'app/name-taken';
                        throw taken;
                    }
                    // Profilo e prenotazione del nome nella stessa scrittura (le regole li vogliono insieme);
                    // con le regole vecchie (elenco non leggibile) solo il profilo, come prima
                    const profileWrite = { [`users/${cred.user.uid}`]: { username: username, name: name, createdAt: Date.now() } };
                    if (check.ok) profileWrite[`names/${this.nameKey(name)}`] = cred.user.uid;
                    await database.ref().update(profileWrite);
                    createdUser = null; // profilo salvato: l'account è completo
                    this.notifyAdminNewUser(username, name); // email all'amministratore (non blocca la registrazione)
                    this.showWelcomeVideo = true; // appena registrato: il video "come funziona" (si può saltare)
                    await finish(cred.user);
                } catch (error) {
                    // Account creato ma profilo non salvato (es. regole Firebase): lo annullo,
                    // altrimenti lo username resta occupato e non si può riprovare
                    if (createdUser) {
                        await createdUser.delete().catch(e => console.error('Errore annullamento account:', e));
                    }
                    console.error('Errore registrazione:', error);
                    // Il campo che ha causato l'errore viene cerchiato di rosso
                    const code = String(error && error.code);
                    const field = code === 'app/name-taken' ? 'registerName'
                        : (code === 'auth/email-already-in-use' || code === 'auth/invalid-email') ? 'registerUsername'
                        : code === 'auth/weak-password' ? 'registerPassword' : null;
                    if (field) {
                        markField(field);
                        document.getElementById(field).focus();
                        // Anche il suggerimento sotto il campo diventa rosso (non deve restare il "✓" verde)
                        if (code === 'app/name-taken') setHint('registerNameHint', 'error', 'Questo nome è già usato da un altro utente: scegline un altro.');
                        if (code === 'auth/email-already-in-use') setHint('registerUsernameHint', 'error', 'Questo username è già usato: scegline un altro.');
                    }
                    showError(this.authErrorMessage(error));
                } finally {
                    setBusy(registerForm, false);
                }
            };

            showTab('login');
            modal.classList.add('active');
        });
    }

    displayWelcomeMessage() {
        const welcomeEl = document.getElementById('welcomeMessage');
        if (welcomeEl && this.userName) {
            welcomeEl.textContent = `👋 Benvenuto, ${this.userName}!`;
        }
    }

    // Nomi di tutti gli utenti, per partecipanti e creatori
    async loadUserNames() {
        try {
            const usersSnap = await database.ref('users').once('value');
            const names = {};
            const users = Object.entries(usersSnap.val() || {}).filter(([, user]) => user);
            users.forEach(([id, user]) => {
                names[id] = user.name || user.username || 'Sconosciuto';
            });
            this.userNames = names;

            // Colore di ogni utente: in ordine di registrazione, così chi si registra dopo
            // non cambia il colore degli altri e i primi 12 hanno tutti colori diversi
            this.userColorIndex = {};
            users
                .sort(([idA, a], [idB, b]) => (a.createdAt || 0) - (b.createdAt || 0) || idA.localeCompare(idB))
                .forEach(([id], index) => { this.userColorIndex[id] = index; });
            if (this.userId) this.userNames[this.userId] = this.userName;
        } catch (error) {
            console.error('Errore caricamento nomi utenti:', error);
        }
    }

    // Colore fisso di un utente (nuvolette della chat, pallino nei partecipanti)
    getUserColor(userId) {
        const palette = [
            { bg: '#1e88e5', text: '#fff' }, { bg: '#e53935', text: '#fff' }, { bg: '#43a047', text: '#fff' },
            { bg: '#8e24aa', text: '#fff' }, { bg: '#fb8c00', text: '#fff' }, { bg: '#00897b', text: '#fff' },
            { bg: '#d81b60', text: '#fff' }, { bg: '#3949ab', text: '#fff' }, { bg: '#6d4c41', text: '#fff' },
            { bg: '#c0ca33', text: '#333' }, { bg: '#00acc1', text: '#fff' }, { bg: '#f4511e', text: '#fff' }
        ];
        let index = this.userColorIndex ? this.userColorIndex[userId] : undefined;
        if (index === undefined) {
            // Utente non in elenco (registrato dopo l'apertura o vecchio dispositivo): colore dal suo id
            index = 0;
            for (const char of String(userId || '')) index = (index * 31 + char.charCodeAt(0)) >>> 0;
        }
        return palette[index % palette.length];
    }

    // Nome di un utente: dalla cache, altrimenti da users/
    async resolveUserName(id) {
        if (!id) return 'Sconosciuto';
        if (this.userNames[id]) return this.userNames[id];
        try {
            const user = (await database.ref(`users/${id}`).once('value')).val();
            const name = user ? (user.name || user.username) : null;
            if (name) this.userNames[id] = name;
            return name || 'Sconosciuto';
        } catch (error) {
            console.error('Errore caricamento nome utente:', id, error);
            return 'Sconosciuto';
        }
    }

    // Nomi non ancora in cache (utente registrato dopo l'apertura dell'app): li carico e ridisegno
    ensureUserNames(ids) {
        if (!this.requestedNames) this.requestedNames = new Set();
        const missing = ids.filter(id => id && !this.userNames[id] && !this.requestedNames.has(id));
        if (missing.length === 0) return;
        missing.forEach(id => this.requestedNames.add(id));
        Promise.all(missing.map(id => this.resolveUserName(id))).then(() => this.render());
    }

    getParticipantName(participantId) {
        return (participantId && this.userNames[participantId]) || 'Sconosciuto';
    }

    updateEditNameButtonText() {
        // Il nome si cambia da 👤 Utente: aggiorno il nome mostrato nel profilo
        const nameEl = document.getElementById('userProfileName');
        if (nameEl) nameEl.textContent = this.userName || 'Non impostato';
    }

    showEditNameModal() {
        const menuDropdown = document.getElementById('menuDropdown');
        if (menuDropdown) menuDropdown.style.display = 'none';

        const modal = document.getElementById('namePromptModal');
        const form = document.getElementById('namePromptForm');
        const input = document.getElementById('nameInput');
        const cancelBtn = document.getElementById('namePromptCancelBtn');

        input.value = this.userName || '';
        modal.classList.add('active');
        input.focus();

        // onsubmit/onclick sostituiscono i gestori precedenti: niente listener accumulati
        form.onsubmit = async (e) => {
            e.preventDefault();
            const newName = input.value.trim();
            if (!newName) {
                this.showErrorPopup('Il nome non può essere vuoto');
                return;
            }
            this.clearFieldErrors();
            if (newName.length > 10) {
                this.markFieldError({ id: 'nameInput', label: 'Nome', message: 'al massimo 10 caratteri' });
                return;
            }
            try {
                const result = await this.claimName(this.userId, newName, this.userName);
                if (result.taken) {
                    this.markFieldError({ id: 'nameInput', label: 'Nome', message: 'questo nome è già usato da un altro utente: scegline un altro' });
                    return;
                }
                this.userName = newName;
                this.userNames[this.userId] = newName;
                this.displayWelcomeMessage();
                modal.classList.remove('active');
                this.showSuccessPopup('Nome aggiornato');
            } catch (error) {
                this.notifyWriteError('Cambio del nome', error);
            }
        };

        cancelBtn.onclick = (e) => {
            e.preventDefault();
            modal.classList.remove('active');
        };
    }

    openChangePassword() {
        this.closeUserProfile();
        const modal = document.getElementById('passwordModal');
        const form = document.getElementById('passwordForm');
        const errorEl = document.getElementById('passwordError');
        form.reset();
        errorEl.style.display = 'none';
        modal.classList.add('active');
        document.getElementById('currentPassword').focus();

        const showError = (message) => {
            errorEl.textContent = message;
            errorEl.style.display = 'block';
        };

        form.onsubmit = async (e) => {
            e.preventDefault();
            const current = document.getElementById('currentPassword').value;
            const next = document.getElementById('newPassword').value;
            const confirm = document.getElementById('newPasswordConfirm').value;
            if (next.length < 6) {
                showError('La nuova password deve avere almeno 6 caratteri');
                return;
            }
            if (next !== confirm) {
                showError('Le due password nuove non coincidono');
                return;
            }

            const user = firebase.auth().currentUser;
            try {
                const credential = firebase.auth.EmailAuthProvider.credential(user.email, current);
                await user.reauthenticateWithCredential(credential);
                await user.updatePassword(next);
                modal.classList.remove('active');
                this.showSuccessPopup('Password cambiata');
            } catch (error) {
                showError(this.authErrorMessage(error));
            }
        };

        document.getElementById('passwordCancelBtn').onclick = (e) => {
            e.preventDefault();
            modal.classList.remove('active');
        };
    }

    async logout() {
        this.closeUserProfile();
        const confirmed = await this.showConfirmDialog('Vuoi uscire dal tuo account su questo dispositivo?', 'Esci', 'var(--accent)');
        if (!confirmed) return;
        await this.stopPresence(); // l'omino sparisce subito per gli altri
        this.userId = null; // evita il doppio reload dal listener di onAuthStateChanged
        await firebase.auth().signOut();
        location.reload();
    }

    init() {
        try {
            this.setupEventListeners();
        } catch (e) {
            console.warn('Errore setup listener:', e.message);
        }
        this.setupNotificationListeners();
        this.setupLimitWarnings();
        this.setupAdminListeners();
        this.setupAvatarListeners();
        this.setupPersonalize();
        this.setupCalendarChoice();
        this.setupScrollLock();
        this.setupErrorLog();
        this.setupTripListeners();
        this.setupFilterBar();
        this.setupFeatureTracking();
        this.listenSettings();
        this.recordAppOpen();
        this.detectDevice();
        this.loadVersion();
        this.loadTitle();
        this.displayWelcomeMessage();
        this.updateEditNameButtonText();
        // Eventi e nomi degli utenti PRIMA di renderizzare
        Promise.all([this.loadEvents(), this.loadUserNames(), this.loadReadStatus()]).then(() => {
            this.render(); // la pulizia giornaliera parte quando arrivano anche le proposte (startDailyCleanup)
            this.startPresence(); // dopo i nomi degli utenti: servono per gli omini
            this.listenProposals();
            // Nascondi il loading quando tutto è pronto
            const loadingScreen = document.getElementById('loadingScreen');
            if (loadingScreen) {
                loadingScreen.style.display = 'none';
            }
            this.showNewsIfUpdated(); // 🔴 è uscita una versione nuova: segnale su ⚙️ e su 📰 News (0.9.1)
        });
    }

    loadVersion() {
        let response = null;
        fetch('./versione', { cache: 'no-cache' })
            .then(r => { response = r; return r.text(); })
            .then(version => {
                const versionText = version.trim();
                // Valida il formato x.x.x
                if (/^\d+\.\d+\.\d+$/.test(versionText)) {
                    const footerVersion = document.getElementById('footerVersion');
                    if (footerVersion) footerVersion.textContent = `Versione ${versionText}`;
                    // Ultimo aggiornamento: la data in cui è stato pubblicato il file "versione" (la dà il server)
                    const modified = new Date(response.headers.get('Last-Modified') || '');
                    const footerUpdated = document.getElementById('footerUpdated');
                    if (footerUpdated && !isNaN(modified)) {
                        footerUpdated.textContent = `Aggiornata il ${modified.toLocaleDateString('it-IT')} · `;
                        footerUpdated.style.display = '';
                    }
                } else {
                    // Versione non valida - nascondi il sito
                    this.showError();
                }
            })
            .catch(error => {
                // Errore nel caricamento del file - nascondi il sito
                this.showError();
            });
    }

    loadTitle() {
        fetch('./testi/titolo')
            .then(response => response.text())
            .then(content => {
                if (this.settingsTitleOverridden) return; // c'è il titolo impostato dall'amministratore
                const lines = content.trim().split('\n');
                if (lines[0]) {
                    document.getElementById('titleLine1').textContent = lines[0];
                }
                if (lines[1]) {
                    document.getElementById('titleLine2').textContent = lines[1];
                }
                if (lines[2]) {
                    document.getElementById('titleLine3').textContent = lines[2];
                }
            })
            .catch(error => {
                // Se il file non esiste, usa i titoli di default (già presenti in HTML)
            });
    }

    showError() {
        document.getElementById('mainContainer').style.display = 'none';
        document.getElementById('errorContainer').style.display = 'flex';
    }

    detectDevice() {
        // Rileva se è mobile o desktop
        // Controlla sia la larghezza che l'user-agent per affidabilità
        const screenWidth = window.innerWidth;
        const isMobileByWidth = screenWidth < 768;
        const isMobileByAgent = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

        const isMobile = isMobileByWidth || isMobileByAgent;

        // Carica la preferenza dal localStorage se esiste
        const savedView = localStorage.getItem('preferredView');
        if (savedView !== null) {
            this.isListView = savedView === 'list';
        } else if (isMobile) {
            // Di default: lista su mobile, calendario su desktop
            this.isListView = true;
        }

        // Rotazione dello schermo: la vista (lista o calendario) NON cambia mai da sola;
        // si cambia solo dal menu. Nell'app installata si prova anche a bloccare lo schermo in
        // verticale (Android lo fa già dal manifest; iPhone e i browser non lo permettono)
        const runningAsApp = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
        if (runningAsApp && screen.orientation && screen.orientation.lock) {
            screen.orientation.lock('portrait').catch(() => { /* non supportato: si ignora */ });
        }
    }

    setupEventListeners() {
        // Helper per aggiungere listener in modo sicuro
        const addListener = (selector, event, callback) => {
            const el = selector.startsWith('.')
                ? document.querySelector(selector)
                : document.getElementById(selector);
            if (el) {
                el.addEventListener(event, callback);
            }
        };

        // Menu dropdown
        const menuBtn = document.getElementById('menuBtn');
        const menuDropdown = document.getElementById('menuDropdown');

        if (menuBtn && menuDropdown) {
            menuBtn.addEventListener('click', () => {
                menuDropdown.style.display = menuDropdown.style.display === 'none' ? 'block' : 'none';
            });

            // Chiudi menu quando clicca fuori
            document.addEventListener('click', (e) => {
                if (e.target !== menuBtn && !menuDropdown.contains(e.target)) {
                    menuDropdown.style.display = 'none';
                }
            });
        }

        // Utente: il cambio del nome ora è dentro il profilo
        const userProfileNameBtn = document.getElementById('userProfileNameBtn');
        if (userProfileNameBtn) {
            userProfileNameBtn.addEventListener('click', () => {
                this.closeUserProfile();
                this.showEditNameModal();
            });
        }

        // Visualizzazione: Calendario o Lista (prima era "Cambia Modalità" nel menu)
        document.querySelectorAll('.view-choice-btn').forEach(btn => {
            btn.addEventListener('click', () => this.setView(btn.dataset.view === 'list'));
        });

        addListener('prevBtn', 'click', () => { this.trackFeature('month_nav'); this.previousMonth(); });
        addListener('nextBtn', 'click', () => { this.trackFeature('month_nav'); this.nextMonth(); });
        addListener('.btn-today', 'click', () => this.today());

        const closeBtn = document.getElementById('closeBtn');
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.preventDefault();
                this.closeModal();
            });
        }

        const modal = document.getElementById('modal');
        if (modal) {
            modal.addEventListener('click', (e) => {
                if (e.target === modal) this.closeModal();
            });
        }

        const noteForm = document.getElementById('noteForm');
        if (noteForm) {
            noteForm.addEventListener('submit', (e) => this.addNote(e));
        }

        // Seleziona colore form aggiunta evento
        document.querySelectorAll('.color-select').forEach(option => {
            option.addEventListener('change', (e) => {
                this.selectedColor = e.target.dataset.color;
                this.updateCategoryDisplay('addCategorySelect');
                this.closeCategorySelects();
            });
        });

        // Seleziona colore form modifica evento
        document.querySelectorAll('input[name="editEventColor"]').forEach(option => {
            option.addEventListener('change', (e) => {
                this.selectedColor = e.target.dataset.color;
                // Auto-save della categoria
                this.updateCategoryDisplay('editCategorySelect');
                this.closeCategorySelects();
                if (this.editingNote) {
                    this.updateEvent(this.editingNote.id, { color: this.selectedColor });
                }
            });
        });

        // Categoria (crea e modifica): apre/chiude la lista; si chiude cliccando fuori
        document.querySelectorAll('.category-select-current').forEach(button => {
            button.addEventListener('click', (e) => {
                e.preventDefault();
                const select = button.closest('.category-select');
                const wasOpen = select.classList.contains('open');
                this.closeCategorySelects();
                if (wasOpen) return;
                select.classList.add('open');
                // La categoria scelta al centro: si vedono anche quella sopra e quella sotto
                const list = select.querySelector('.category-select-options');
                const checked = select.querySelector('input:checked');
                const row = checked ? checked.closest('.category-option') : null;
                list.scrollTop = row ? row.offsetTop - (list.clientHeight - row.offsetHeight) / 2 : 0;
            });
        });
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.category-select')) this.closeCategorySelects();
        });

        // Matita sulla copertina (crea e modifica): mostra/nasconde i pulsanti dell'immagine
        [['editImageToggleBtn', 'editImagePanel'], ['addImageToggleBtn', 'addImagePanel'], ['proposalImageToggleBtn', 'proposalImagePanel']].forEach(([buttonId, panelId]) => {
            document.getElementById(buttonId).addEventListener('click', (e) => {
                e.preventDefault();
                const panel = document.getElementById(panelId);
                panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
            });
        });

        // Tab navigation
        document.querySelectorAll('.modal-tab').forEach(tab => {
            tab.addEventListener('click', (e) => {
                const tabName = e.target.dataset.tab;
                if (tabName === 'edit-participants-tab') this.trackFeature('participants_tab');
                if (tabName === 'edit-itinerary-tab') this.trackFeature('itinerary_tab');
                const modal = e.target.closest('.modal-content');

                // Rimuovi active da tutti i tab e contenuti
                modal.querySelectorAll('.modal-tab').forEach(t => t.classList.remove('active'));
                modal.querySelectorAll('.modal-tab-content').forEach(c => c.classList.remove('active'));

                // Aggiungi active al tab cliccato e al suo contenuto
                e.target.classList.add('active');
                modal.querySelector(`#${tabName}`).classList.add('active');

                // La chat è nella scheda Partecipanti: aprendola si va all'ultimo messaggio
                // (finché la scheda è nascosta lo scroll non ha effetto)
                if (tabName === 'edit-participants-tab') {
                    const messages = document.getElementById('chatMessagesContainer');
                    if (messages) messages.scrollTop = messages.scrollHeight;
                }

                // Mostra/nascondi il button Salva solo nella tab Evento
                const saveEditBtn = document.getElementById('saveEditBtn');
                if (saveEditBtn) {
                    if (tabName === 'edit-evento-tab' && this.canEditCurrentEvent) {
                        saveEditBtn.style.display = 'inline-block';
                    } else {
                        saveEditBtn.style.display = 'none';
                    }
                }
            });
        });

        // Partecipanti del modal di modifica
        this.editParticipantsList = [];

        // Form "Evento senza data": immagine (si chiude dopo ogni azione)
        document.getElementById('proposalImageUploadBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('proposalImage').click();
        });
        document.getElementById('proposalImage').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            this.closeProposalImagePanel();
            const reader = new FileReader();
            reader.onload = (event) => {
                this.currentCropType = 'proposal';
                this.openCropperModal(event.target.result);
            };
            reader.readAsDataURL(file);
        });
        document.getElementById('proposalImageDeleteBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.proposalImageData = null;
            this.proposalImageRemoved = true; // In modifica: l'immagine attuale si cancella con "Salva"
            document.getElementById('proposalImage').value = '';
            this.setProposalCover(null);
            this.closeProposalImagePanel();
            this.showSuccessPopup('Immagine rimossa');
        });
        document.getElementById('proposalImageUrlBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('proposalImageUrlInputContainer').style.display = 'flex';
        });
        document.getElementById('proposalImageUrlSaveBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const url = document.getElementById('proposalImageUrl').value.trim();
            if (!url) {
                this.showErrorPopup('Scrivi l\'indirizzo dell\'immagine oppure chiudi');
                return;
            }
            this.loadImageFromUrl(url, 'proposal');
            document.getElementById('proposalImageUrl').value = '';
            this.closeProposalImagePanel();
        });

        // Form "Evento senza data": categoria e link
        document.querySelectorAll('input[name="proposalColor"]').forEach(option => {
            option.addEventListener('change', () => {
                this.updateCategoryDisplay('proposalCategorySelect');
                this.closeCategorySelects();
            });
        });
        document.getElementById('proposalLinkOpenBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const url = this.safeLink(this.currentProposalLink);
            if (url) window.open(url, '_blank', 'noopener');
        });
        document.getElementById('proposalLinkModifyBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('proposalLinkContainer').style.display = 'none';
            document.getElementById('proposalLinkInputContainer').style.display = 'flex';
            document.getElementById('proposalLink').focus();
        });
        document.getElementById('proposalLinkSaveBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const check = this.checkLink(document.getElementById('proposalLink').value);
            this.clearFieldErrors();
            if (check.error || !check.value) {
                this.markFieldError({ id: 'proposalLink', anchor: 'proposalLinkInputContainer', label: 'Link',
                    message: check.error || 'è vuoto: scrivi l\'indirizzo del sito oppure premi ✖' });
                return;
            }
            this.renderProposalLink(check.value);
        });
        document.getElementById('proposalLinkDeleteBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.renderProposalLink('');
        });
        document.getElementById('proposalLinkCancelBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.renderProposalLink(this.currentProposalLink);
        });

        // Elenco partecipanti: si apre e si chiude toccando l'intestazione
        document.getElementById('participantsToggleBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const list = document.getElementById('editParticipantsList');
            this.setParticipantsListOpen(list.style.display === 'none');
        });

        // Settings
        const settingsBtn = document.getElementById('settingsBtn');
        if (settingsBtn) settingsBtn.addEventListener('click', () => { this.closeMenu(); this.openSettings(); });
        const closeSettingsBtn = document.getElementById('closeSettingsBtn');
        if (closeSettingsBtn) closeSettingsBtn.addEventListener('click', () => this.closeSettings());

        // Info
        const infoBtn = document.getElementById('infoBtn');
        if (infoBtn) infoBtn.addEventListener('click', () => { this.closeMenu(); this.playVideo('usage', { manual: true }); }); // 📘 Manuale
        const newsBtn = document.getElementById('newsBtn');
        if (newsBtn) newsBtn.addEventListener('click', () => { this.closeMenu(); this.openInfo(); });
        const guideBtn = document.getElementById('guideBtn');
        if (guideBtn) guideBtn.addEventListener('click', () => { this.closeMenu(); this.openGuide(); });
        const closeInfoBtn = document.getElementById('closeInfoBtn');
        if (closeInfoBtn) closeInfoBtn.addEventListener('click', () => this.closeInfo());
        const infoModal = document.getElementById('infoModal');
        if (infoModal) {
            infoModal.addEventListener('click', (e) => {
                if (e.target === infoModal) this.closeInfo();
            });
        }

        // User Profile
        const userProfileBtn = document.getElementById('userProfileBtn');
        if (userProfileBtn) {
            userProfileBtn.addEventListener('click', () => this.openUserProfile());
        }

        const userProfileCloseBtn = document.getElementById('userProfileCloseBtn');
        if (userProfileCloseBtn) {
            userProfileCloseBtn.addEventListener('click', () => this.closeUserProfile());
        }

        const userProfileLogoutBtn = document.getElementById('userProfileLogoutBtn');
        if (userProfileLogoutBtn) {
            userProfileLogoutBtn.addEventListener('click', () => this.logout());
        }

        const userProfilePasswordBtn = document.getElementById('userProfilePasswordBtn');
        if (userProfilePasswordBtn) {
            userProfilePasswordBtn.addEventListener('click', () => this.openChangePassword());
        }

        // Color filters
        document.querySelectorAll('.color-filter').forEach(checkbox => {
            checkbox.addEventListener('change', () => this.handleColorFilterChange());
        });

        // Interruttore Calendario / Lista: un tocco passa all'altra vista (anche con Invio o spazio)
        const viewSwitch = document.getElementById('viewSwitch');
        viewSwitch.addEventListener('click', () => {
            this.trackFeature(this.isListView ? 'view_calendar' : 'view_list');
            this.toggleView();
        });
        viewSwitch.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.toggleView(); }
        });

        // Edit Modal
        document.getElementById('closeEditBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.closeEditModal();
        });
        document.getElementById('deleteNoteBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.deleteCurrentNote();
        });
        document.getElementById('saveEditBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.saveEditedNote();
        });
        document.getElementById('editModal').addEventListener('click', (e) => {
            if (e.target === document.getElementById('editModal')) this.closeEditModal();
        });

        const participateBtn = document.getElementById('editWantToParticipateBtn');
        if (participateBtn) {
            participateBtn.addEventListener('click', (e) => {
                e.preventDefault();
                this.addCurrentUserToParticipants();
            });
        } else {
            console.warn('Button "editWantToParticipateBtn" non trovato');
        }

        // Chat send button
        const chatSendBtn = document.getElementById('chatSendBtn');
        if (chatSendBtn) {
            chatSendBtn.addEventListener('click', (e) => {
                e.preventDefault();
                this.sendChatMessage();
            });
        }

        // Chat input: invia con Enter
        const chatInput = document.getElementById('chatMessageInput');
        if (chatInput) {
            chatInput.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.sendChatMessage();
                }
            });
        }

        // Event Image buttons
        document.getElementById('eventImageUploadBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('eventImage').click();
        });

        document.getElementById('eventImage').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) {
                this.closeAddImagePanel();
                const reader = new FileReader();
                reader.onload = (event) => {
                    this.currentCropType = 'event';
                    this.openCropperModal(event.target.result);
                };
                reader.readAsDataURL(file);
            }
        });

        document.getElementById('eventImageDeleteBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.eventImageData = null;
            document.getElementById('eventImage').value = '';
            document.getElementById('eventCoverContainerAdd').style.backgroundImage = 'none';
            this.closeAddImagePanel();
            this.showSuccessPopup('Immagine rimossa');
        });

        document.getElementById('eventImageUrlBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('eventImageUrlInputContainer').style.display = 'flex';
        });

        document.getElementById('eventImageUrlSaveBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const url = document.getElementById('eventImageUrl').value.trim();
            if (!url) {
                this.showErrorPopup('Scrivi l\'indirizzo dell\'immagine oppure chiudi');
                return;
            }
            this.loadImageFromUrl(url, 'event');
            document.getElementById('eventImageUrl').value = '';
            this.closeAddImagePanel();
        });

        // Edit Image buttons
        document.getElementById('editImageUploadBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('editImage').click();
        });

        document.getElementById('editImage').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) {
                this.closeEditImagePanel();
                const reader = new FileReader();
                reader.onload = (event) => {
                    this.currentCropType = 'edit';
                    this.openCropperModal(event.target.result);
                };
                reader.readAsDataURL(file);
            }
        });

        document.getElementById('editImageDeleteBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('editImage').value = '';
            document.getElementById('eventCoverContainer').style.backgroundImage = 'none';
            if (this.editingNote) {
                const eventId = this.editingNote.id;
                this.saveEventImage(eventId, null);
                this.updateEvent(eventId, { imageVersion: null });
            }
            this.closeEditImagePanel();
            this.showSuccessPopup('Immagine rimossa');
        });

        document.getElementById('editImageUrlBtn').addEventListener('click', (e) => {
            e.preventDefault();
            // Mostra il container con input URL
            document.getElementById('editImageUrlInputContainer').style.display = 'flex';
        });

        document.getElementById('editImageUrlSaveBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const url = document.getElementById('editImageUrl').value.trim();
            if (!url) {
                this.showErrorPopup('Scrivi l\'indirizzo dell\'immagine oppure chiudi');
                return;
            }
            this.loadImageFromUrl(url, 'edit');
            document.getElementById('editImageUrl').value = '';
            this.closeEditImagePanel();
        });

        // Cropper buttons
        document.getElementById('cropSaveBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.saveCrop();
        });

        document.getElementById('cropCancelBtn').addEventListener('click', (e) => {
            e.preventDefault();
            this.closeCropperModal();
            document.getElementById('eventImage').value = '';
            document.getElementById('editImage').value = '';
        });

        // Edit Link buttons
        document.getElementById('editLinkOpenBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const url = this.safeLink(this.currentEditingLink); // solo http/https, aggiunge https:// se manca
            if (url) window.open(url, '_blank', 'noopener');
        });

        document.getElementById('editLinkModifyBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('editLinkContainer').style.display = 'none';
            document.getElementById('editLinkInputContainer').style.display = 'flex';
        });

        document.getElementById('editLinkSaveBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const check = this.checkLink(document.getElementById('editLink').value);
            this.clearFieldErrors();
            if (check.error || !check.value) {
                this.markFieldError({ id: 'editLink', anchor: 'editLinkInputContainer', label: 'Link',
                    message: check.error || 'è vuoto: scrivi l\'indirizzo del sito oppure premi ✖' });
                return;
            }
            if (this.editingNote) {
                this.updateEvent(this.editingNote.id, { link: check.value });
                this.renderEditLink(check.value);
                this.showSuccessPopup('Link salvato');
            }
        });

        document.getElementById('editLinkDeleteBtn').addEventListener('click', (e) => {
            e.preventDefault();
            if (this.editingNote) {
                this.updateEvent(this.editingNote.id, { link: '' });
                this.renderEditLink('');
                this.showSuccessPopup('Link eliminato');
            }
        });

        document.getElementById('editLinkCancelBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const editingEvent = this.getEditingEvent();
            const currentLink = editingEvent ? editingEvent.link : '';
            this.renderEditLink(currentLink);
        });

        // Event Link buttons (per aggiungere nuovo evento)
        document.getElementById('eventLinkOpenBtn').addEventListener('click', (e) => {
            e.preventDefault();
            const url = this.safeLink(this.currentEventLink); // solo http/https, aggiunge https:// se manca
            if (url) window.open(url, '_blank', 'noopener');
        });

        document.getElementById('eventLinkModifyBtn').addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('eventLinkContainer').style.display = 'none';
            document.getElementById('eventLinkInputContainer').style.display = 'flex';
        });

        const eventLinkSaveBtn = document.getElementById('eventLinkSaveBtn');
        if (eventLinkSaveBtn) {
            eventLinkSaveBtn.addEventListener('click', (e) => {
                e.preventDefault();
                const check = this.checkLink(document.getElementById('eventLink').value);
                this.clearFieldErrors();
                if (check.error || !check.value) {
                    this.markFieldError({ id: 'eventLink', anchor: 'eventLinkInputContainer', label: 'Link',
                        message: check.error || 'è vuoto: scrivi l\'indirizzo del sito oppure premi ✖' });
                    return;
                }
                this.currentEventLink = check.value;
                this.renderEventLink(check.value);
                this.showSuccessPopup('Link salvato');
            });
        }

        const eventLinkDeleteBtn = document.getElementById('eventLinkDeleteBtn');
        if (eventLinkDeleteBtn) {
            eventLinkDeleteBtn.addEventListener('click', (e) => {
                e.preventDefault();
                this.currentEventLink = '';
                const linkInput = document.getElementById('eventLink');
                if (linkInput) linkInput.value = '';
                this.renderEventLink('');
                this.showSuccessPopup('Link eliminato');
            });
        }

        const eventLinkCancelBtn = document.getElementById('eventLinkCancelBtn');
        if (eventLinkCancelBtn) {
            eventLinkCancelBtn.addEventListener('click', (e) => {
                e.preventDefault();
                const currentLink = this.currentEventLink || '';
                this.renderEventLink(currentLink);
            });
        }

        // GIF Modal
        const titleLine2 = document.getElementById('titleLine2');
        if (titleLine2) {
            titleLine2.addEventListener('click', () => {
                const text = titleLine2.textContent;
                if (text === 'Ma io che cazzo ne so, scusi?') {
                    this.toggleGifModal();
                }
            });
        }
        const gifModal = document.getElementById('gifModal');
        if (gifModal) {
            gifModal.addEventListener('click', (e) => {
                if (e.target === gifModal) this.toggleGifModal();
            });
        }

        this.setupProposalListeners();
    }

    showLoading() {
        const loadingScreen = document.getElementById('loadingScreen');
        if (loadingScreen) {
            loadingScreen.style.display = 'flex';
        }
    }

    hideLoading() {
        const loadingScreen = document.getElementById('loadingScreen');
        if (loadingScreen) {
            loadingScreen.style.display = 'none';
        }
    }

    updateViewUI() {
        const listView = document.getElementById('listView');
        const calendarView = document.getElementById('calendarView');
        listView.style.display = this.isListView ? 'block' : 'none';
        calendarView.style.display = this.isListView ? 'none' : 'block';

        // Interruttore: la levetta va verso la vista attiva, che è scritta più chiara
        const viewSwitch = document.getElementById('viewSwitch');
        if (viewSwitch) {
            viewSwitch.classList.toggle('list', !!this.isListView);
            viewSwitch.setAttribute('aria-checked', this.isListView ? 'true' : 'false');
            viewSwitch.querySelectorAll('.view-switch-label').forEach(label => {
                label.classList.toggle('active', (label.dataset.view === 'list') === !!this.isListView);
            });
        }
    }

    render() {
        this.showLoading();
        setTimeout(() => {
            this.updateViewUI();
            this.updateHeader();
            if (this.isListView) {
                this.renderList();
            } else {
                this.renderCalendar();
            }
            this.hideLoading();
        }, 50);
    }

    renderCalendar() {
        const year = this.currentDate.getFullYear();
        const month = this.currentDate.getMonth();

        const firstDay = new Date(year, month, 1);
        const lastDay = new Date(year, month + 1, 0);
        const prevLastDay = new Date(year, month, 0);

        const daysInMonth = lastDay.getDate();
        const daysInPrevMonth = prevLastDay.getDate();
        const firstDayOfWeek = firstDay.getDay() === 0 ? 6 : firstDay.getDay() - 1;

        let daysArray = [];

        // Giorni mese precedente
        for (let i = firstDayOfWeek - 1; i >= 0; i--) {
            daysArray.push({
                day: daysInPrevMonth - i,
                isCurrentMonth: false,
                date: new Date(year, month - 1, daysInPrevMonth - i)
            });
        }

        // Giorni mese corrente
        for (let i = 1; i <= daysInMonth; i++) {
            daysArray.push({
                day: i,
                isCurrentMonth: true,
                date: new Date(year, month, i)
            });
        }

        // Giorni mese successivo - solo per completare l'ultima riga (fino a 7 giorni per riga)
        const remainingDays = (7 - (daysArray.length % 7)) % 7;
        for (let i = 1; i <= remainingDays; i++) {
            daysArray.push({
                day: i,
                isCurrentMonth: false,
                date: new Date(year, month + 1, i)
            });
        }

        const daysGrid = document.getElementById('daysGrid');
        daysGrid.innerHTML = '';
        // Strisce dei viaggi: per ogni riga della settimana, i pezzi di viaggio e la loro corsia (una sotto l'altra)
        const tripRows = this.buildTripStrips(daysArray.map(d => this.getDateKey(d.date)));

        daysArray.forEach((dayObj, dayIndex) => {
            const dayEl = document.createElement('div');
            // Posto fisso nella griglia: le strisce dei viaggi occupano le stesse caselle, sopra ai giorni
            const gridRow = Math.floor(dayIndex / 7);
            dayEl.style.gridRow = String(gridRow + 1);
            dayEl.style.gridColumn = String((dayIndex % 7) + 1);
            dayEl.style.setProperty('--trip-lanes', String(tripRows[gridRow].lanes));

            // Controlla se il giorno è oggi o nel passato
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const isDisabledDay = dayObj.isCurrentMonth && dayObj.date <= today;

            let className = 'day';
            if (!dayObj.isCurrentMonth) {
                className += ' other-month'; // Giorni mese precedente/successivo
            } else if (isDisabledDay && dayObj.date < today) {
                className += ' past-event'; // Giorni passati (non oggi)
            }
            dayEl.className = className;

            const dateKey = this.getDateKey(dayObj.date);
            const dayNotes = this.notes[dateKey] || [];
            const visibleNotes = dayNotes.filter(note => this.isEventVisible(note));

            // Aggiungi classe has-events se il giorno ha eventi visibili
            if (visibleNotes.length > 0) {
                className += ' has-events';
            }
            dayEl.className = className;

            dayEl.innerHTML = `
                <div class="day-number">${dayObj.day}</div>
                ${visibleNotes.length > 0 ? `<div class="day-count">${visibleNotes.length}</div>` : ''}
                <div class="notes-container" id="notes-${dateKey}">
                    ${visibleNotes.length === 0 ? '<div class="empty-state">✨</div>' : ''}
                </div>
                <button class="add-note-btn" type="button">+</button>
            `;

            // Aggiungi le note al giorno (solo se il colore è visibile)
            const notesContainer = dayEl.querySelector(`#notes-${CSS.escape(dateKey)}`);

            if (visibleNotes.length > 0) {
                notesContainer.innerHTML = '';
                // Ordina gli eventi per orario
                const sortedNotes = this.sortByTime(dayNotes);

                // Determina se il giorno è nel passato
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const isPastDay = dayObj.date < today;

                sortedNotes.forEach((note) => {
                    // Mostra solo se il colore è visibile
                    if (!this.isEventVisible(note)) return;
                    if (this.isTrip(note)) return; // i viaggi sono la striscia sopra ai giorni

                    const noteEl = document.createElement('div');
                    noteEl.className = `note ${note.color}`;

                    // Se è un evento passato, rendilo grigio e non cliccabile
                    // Se è oggi, mantieni il colore (acceso)
                    if (isPastDay) {
                        noteEl.classList.add('past-event');
                        noteEl.style.opacity = '0.5';
                        noteEl.style.cursor = 'default';
                    } else {
                        noteEl.style.cursor = 'pointer';
                    }

                    noteEl.setAttribute('data-event-id', note.id);
                    noteEl.innerHTML = `
                        <span class="note-text">${this.isTrip(note) ? '✈️ ' : ''}${this.escapeHtml(note.title)}</span>
                        <span class="note-badge" style="position: absolute; top: 2px; right: 2px; background: #f44336; color: white; border-radius: 50%; width: 20px; height: 20px; display: none; align-items: center; justify-content: center; font-size: 0.7rem; font-weight: bold;"></span>
                    `;

                    // Click per aprire il dettaglio (solo se non è passato)
                    if (!isPastDay) {
                        noteEl.querySelector('.note-text').addEventListener('click', (e) => {
                            e.stopPropagation();
                            if (this.suppressNextClick) return; // Click generato dalla fine di un trascinamento touch
                            this.openEditModal(note.id);
                        });
                        // Abilita drag and drop solo se il giorno non è passato
                        if (this.canEditEvent(note)) this.setupDragAndDrop(noteEl, dateKey, note.id, dayObj);
                    }

                    notesContainer.appendChild(noteEl);

                    // Aggiorna il badge dei messaggi non letti per questo evento
                    this.updateNoteBadge(noteEl, note.id);
                });
            }

            // Aggiungi listener di click solo se il giorno non è passato e è del mese corrente
            const canAddEvents = !isDisabledDay && dayObj.isCurrentMonth;
            // Sul telefono le caselle mostrano solo il numero di eventi: il tocco apre la finestra del giorno
            if (visibleNotes.length > 0) {
                dayEl.addEventListener('click', () => {
                    if (this.suppressNextClick || !this.isPhoneLayout()) return;
                    this.openDayModal(dayObj.date, dateKey, canAddEvents);
                });
            }
            if (canAddEvents) {
                dayEl.addEventListener('click', () => {
                    if (this.suppressNextClick) return;
                    if (visibleNotes.length > 0 && this.isPhoneLayout()) return; // ci pensa la finestra del giorno
                    this.openModal(dayObj.date);
                });
                dayEl.style.cursor = 'pointer';
            } else if (visibleNotes.length > 0) {
                dayEl.style.cursor = 'pointer';
                dayEl.querySelector('.add-note-btn').style.display = 'none';
            } else {
                dayEl.style.cursor = 'default';
                // Nascondi il pulsante + per giorni disabilitati o giorni di altri mesi
                dayEl.querySelector('.add-note-btn').style.display = 'none';
            }

            daysGrid.appendChild(dayEl);
        });

        tripRows.forEach((row, rowIndex) => row.segments.forEach(segment => daysGrid.appendChild(this.createTripStrip(segment, rowIndex))));

        this.renderProposals();
    }

    // Pezzi di viaggio per ogni riga (settimana) del calendario: {segments: [{trip, from, to, keys, lane, starts, ends}], lanes}
    buildTripStrips(dayKeys) {
        const trips = Object.values(this.events)
            .filter(event => this.isTrip(event) && this.isEventVisible(event))
            .sort((a, b) => a.date.localeCompare(b.date) || b.endDate.localeCompare(a.endDate) || (a.title || '').localeCompare(b.title || ''));
        const rows = [];
        for (let start = 0; start < dayKeys.length; start += 7) {
            const keys = dayKeys.slice(start, start + 7);
            const laneEnds = []; // ultima colonna occupata in ogni corsia
            const segments = [];
            trips.forEach(trip => {
                const cols = keys.map((key, col) => (key >= trip.date && key <= trip.endDate ? col : -1)).filter(col => col >= 0);
                if (!cols.length) return;
                const from = cols[0], to = cols[cols.length - 1];
                let lane = laneEnds.findIndex(end => end < from);
                if (lane === -1) { lane = laneEnds.length; laneEnds.push(to); } else laneEnds[lane] = to;
                segments.push({ trip, from, to, keys: keys.slice(from, to + 1), lane, starts: keys[from] === trip.date, ends: keys[to] === trip.endDate });
            });
            rows.push({ segments, lanes: Math.min(laneEnds.length, this.isPhoneLayout() ? 2 : 4) });
        }
        return rows;
    }

    // La striscia: dal primo all'ultimo giorno del viaggio nella riga, il nome al centro.
    // Tocco = apre il viaggio; dal PC chi l'ha creato la trascina (il viaggio si sposta di quanti giorni si è trascinato)
    createTripStrip(segment, rowIndex) {
        const { trip } = segment;
        const strip = document.createElement('div');
        strip.className = `trip-strip ${trip.color || 'color-trip'}`;
        if (segment.starts) strip.classList.add('starts');
        if (segment.ends) strip.classList.add('ends');
        const todayKey = this.getDateKey(new Date());
        if (trip.endDate < todayKey) strip.classList.add('past');
        strip.dataset.lane = String(segment.lane);
        strip.style.setProperty('--lane', String(segment.lane));
        strip.style.gridRow = String(rowIndex + 1);
        strip.style.gridColumn = `${segment.from + 1} / ${segment.to + 2}`;
        strip.title = `${trip.title} · ${this.formatTripRange(trip)}${this.formatTripPlaces(trip) ? ' · ' + this.formatTripPlaces(trip) : ''}`;
        strip.innerHTML = `<span>✈️ ${this.escapeHtml(trip.title)}</span>`;
        strip.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.suppressNextClick) return;
            this.openEditModal(trip.id);
        });
        // Giorno sotto il puntatore quando si comincia a trascinare
        let grabKey = segment.keys[0];
        const remember = (x) => {
            const rect = strip.getBoundingClientRect();
            const index = Math.floor(((x - rect.left) / Math.max(rect.width, 1)) * segment.keys.length);
            grabKey = segment.keys[Math.max(0, Math.min(segment.keys.length - 1, index))];
        };
        strip.addEventListener('mousedown', (e) => remember(e.clientX));
        strip.addEventListener('touchstart', (e) => { if (e.touches.length === 1) remember(e.touches[0].clientX); }, { passive: true });
        if (this.canEditEvent(trip) && this.isFutureDateKey(trip.date)) {
            this.setupDragAndDrop(strip, () => grabKey, trip.id, null);
        }
        return strip;
    }

    // ===== ✈️ Viaggi (0.7.0) =====
    // Un viaggio è un evento con type: 'trip' e endDate (ritorno, YYYY-MM-DD): compare in tutti i giorni
    // dalla partenza al ritorno. Itinerario in itineraries/{eventId}/{tappa} = {day, time, place, note, by, at}
    // (day = 0 il giorno della partenza: spostando il viaggio le tappe seguono). Lo scrivono partecipanti e creatore.
    isTrip(event) {
        return !!event && event.type === 'trip' && typeof event.endDate === 'string' && event.endDate >= (event.date || '');
    }

    // Ultimo giorno dell'evento (il ritorno per i viaggi)
    getEventEndKey(event) {
        return this.isTrip(event) ? event.endDate : event.date;
    }

    // Tutti i giorni in cui compare l'evento (al massimo MAX_TRIP_DAYS per i viaggi)
    getEventDayKeys(event) {
        if (!this.isTrip(event)) return [event.date];
        const days = Math.min(this.daysBetweenKeys(event.date, event.endDate), BacheaCalendar.MAX_TRIP_DAYS - 1);
        const keys = [];
        for (let i = 0; i <= days; i++) keys.push(this.addDaysToKey(event.date, i));
        return keys;
    }

    addDaysToKey(dateKey, days) {
        const [year, month, day] = dateKey.split('-').map(Number);
        return this.getDateKey(new Date(year, month - 1, day + days));
    }

    daysBetweenKeys(fromKey, toKey) {
        const utc = key => { const [y, m, d] = key.split('-').map(Number); return Date.UTC(y, m - 1, d); };
        return Math.round((utc(toKey) - utc(fromKey)) / 86400000);
    }

    // "Dal sab 5 dic al dom 7 dic · 3 giorni"
    formatTripRange(event) {
        const days = this.daysBetweenKeys(event.date, event.endDate) + 1;
        return `Dal ${this.formatDateKey(event.date, true).toLowerCase()} al ${this.formatDateKey(event.endDate, true).toLowerCase()} · ${days} ${days === 1 ? 'giorno' : 'giorni'}`;
    }

    // Modulo "Nuovo evento": scelta 📌 Evento / ✈️ Viaggio (il riquadro bianco scivola sotto la scelta).
    // Evento e viaggio hanno campi diversi: #eventFieldsBlock (quelli di sempre) e #tripFieldsBlock
    setEventType(type) {
        const trip = type === 'trip';
        this.addEventType = type;
        const choice = document.getElementById('eventTypeChoice');
        choice.classList.toggle('trip', trip);
        choice.querySelectorAll('.event-type-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.type === type));
        document.getElementById('eventFieldsBlock').style.display = trip ? 'none' : '';
        document.getElementById('tripFieldsBlock').style.display = trip ? '' : 'none';
        const cover = document.getElementById('eventCoverContainerAdd');
        const toggle = document.getElementById('addImageToggleBtn');
        if (trip) {
            // Copertina fissa dell'aereo; quella dell'evento (se scelta) torna tornando su 📌 Evento
            if (cover.dataset.eventImage === undefined) cover.dataset.eventImage = cover.style.backgroundImage || 'none';
            cover.style.backgroundImage = `url("${BacheaCalendar.TRIP_IMAGE}")`;
            this.closeAddImagePanel();
            toggle.textContent = '✈️ Nuovo viaggio';
            toggle.disabled = true;
            this.applyCategoryTheme('modal', 'color-trip');
            this.syncEndDate('trip');
        } else {
            if (cover.dataset.eventImage !== undefined) {
                cover.style.backgroundImage = cover.dataset.eventImage;
                delete cover.dataset.eventImage;
            }
            toggle.textContent = '✏️ Nuovo evento';
            toggle.disabled = false;
            this.updateCategoryDisplay('addCategorySelect');
        }
    }

    // Partenza e ritorno (prefix 'trip' nel nuovo, 'editTrip' nella modifica).
    // Cambiando la partenza (shift) il ritorno si sposta degli stessi giorni, così la durata resta.
    // Il ritorno non può essere prima della partenza: se lo è (o è vuoto) diventa il giorno dopo la partenza
    // fixedDays (viaggio senza data con il numero di giorni): il ritorno è sempre partenza + giorni - 1
    syncEndDate(prefix, shift = false, fixedDays = 0) {
        const startInput = document.getElementById(`${prefix}Date`);
        const start = startInput.value;
        const end = document.getElementById(`${prefix}EndDate`);
        const previous = startInput.dataset.previous;
        if (fixedDays > 0 && start) {
            end.value = this.addDaysToKey(start, fixedDays - 1);
        } else if (shift && previous && start && end.value && end.value >= previous) {
            end.value = this.addDaysToKey(end.value, this.daysBetweenKeys(previous, start));
        }
        startInput.dataset.previous = start;
        end.min = start || this.getTomorrowKey();
        if (start && (!end.value || end.value < start)) end.value = this.addDaysToKey(start, 1);
        this.updateTripDaysHint(prefix);
    }

    // "· 3 giorni" accanto a 🛬 Ritorno
    updateTripDaysHint(prefix) {
        const hint = document.getElementById(`${prefix}DaysHint`);
        if (!hint) return;
        const start = document.getElementById(`${prefix}Date`).value;
        const end = document.getElementById(`${prefix}EndDate`).value;
        const days = start && end && end >= start ? this.daysBetweenKeys(start, end) + 1 : 0;
        hint.textContent = days ? `· ${days} ${days === 1 ? 'giorno' : 'giorni'}` : '';
    }

    // Giorni decisi per il viaggio senza data (0 = da decidere): i periodi proposti partono già lunghi così
    getTripDaysFor(prefix) {
        if (prefix === 'proposalTripFirst') return this.checkTripDays(document.getElementById('proposalTripDays').value).value || 0;
        if (prefix === 'proposalNewTrip') return ((this.proposals || {})[this.openProposalId] || {}).days || 0;
        return 0;
    }

    // Numero di giorni: intero da 1 a 60 (vuoto = da decidere)
    checkTripDays(raw) {
        const text = String(raw === undefined || raw === null ? '' : raw).trim();
        if (!text) return { value: 0 };
        if (!/^\d{1,2}$/.test(text) || Number(text) < 1 || Number(text) > BacheaCalendar.MAX_TRIP_DAYS) {
            return { error: `scrivi un numero di giorni da 1 a ${BacheaCalendar.MAX_TRIP_DAYS} (vuoto = da decidere)` };
        }
        return { value: Number(text) };
    }

    // "📍 Roma → 🏁 Sardegna" (o solo una delle due)
    formatTripPlaces(item) {
        const origin = (item.origin || '').trim();
        const destination = (item.destination || '').trim();
        if (origin && destination) return `${origin} → ${destination}`;
        if (destination) return `Destinazione: ${destination}`;
        if (origin) return `Partenza da ${origin}`;
        return '';
    }

    // Budget a persona del viaggio: come la quota degli eventi ma fino a 99.999 € (vuoto = da definire)
    checkCost(raw) {
        let text = String(raw || '').replace('€', '').trim();
        if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(text)) text = text.replace(/\./g, ''); // 1.500 = millecinquecento
        text = text.replace(',', '.');
        if (!text) return { value: 0 };
        const value = Number(text);
        if (!/^\d+(\.\d{1,2})?$/.test(text) || !isFinite(value)) {
            return { error: 'scrivi solo un importo, es. 350 oppure 120,50 (vuoto = da definire)' };
        }
        if (value > 99999) return { error: 'al massimo 99.999 €' };
        return { value: Math.round(value * 100) / 100 };
    }

    formatCost(cost) {
        return cost ? this.formatFee(cost) : 'da definire';
    }

    // Massimo dei partecipanti: numero intero da 0 (vuoto o 0 = chiunque, nessun limite) a 999
    checkMaxParticipants(raw) {
        const text = String(raw === undefined || raw === null ? '' : raw).trim();
        if (!text) return { value: 0 };
        if (!/^\d{1,3}$/.test(text)) return { error: 'scrivi un numero intero fino a 999 (vuoto = chiunque)' };
        return { value: Number(text) };
    }

    // Controllo dei campi del viaggio (nuovo: original = null; modifica: l'evento com'era)
    checkTripFields(prefix, original) {
        const value = id => document.getElementById(`${prefix}${id}`).value;
        const required = [];
        const optional = [];
        const title = value('Title').trim();
        const date = value('Date');
        const endDate = value('EndDate');
        if (!title) required.push({ id: `${prefix}Title`, label: 'Nome del viaggio', message: 'è vuoto: scrivi come si chiama il viaggio' });
        if (!date) required.push({ id: `${prefix}Date`, label: 'Partenza', message: 'scegli il giorno della partenza' });
        else if ((!original || date !== original.date) && !this.isFutureDateKey(date)) {
            required.push({ id: `${prefix}Date`, label: 'Partenza', message: 'la partenza deve essere da domani in poi' });
        }
        const endId = `${prefix}EndDate`;
        if (!endDate) required.push({ id: endId, label: 'Ritorno', message: 'scegli il giorno del ritorno' });
        else if (date && endDate < date) required.push({ id: endId, label: 'Ritorno', message: 'il ritorno non può essere prima della partenza' });
        else if (date && this.daysBetweenKeys(date, endDate) >= BacheaCalendar.MAX_TRIP_DAYS) {
            required.push({ id: endId, label: 'Ritorno', message: `un viaggio può durare al massimo ${BacheaCalendar.MAX_TRIP_DAYS} giorni` });
        }
        const cost = this.checkCost(value('Cost'));
        if (cost.error) optional.push({ id: `${prefix}Cost`, label: 'Budget a persona', message: cost.error, without: original ? 'cambiare il budget (resta quello di prima)' : 'budget (sarà da definire)' });
        const max = this.checkMaxParticipants(value('Max'));
        if (max.error) optional.push({ id: `${prefix}Max`, label: 'Max. partecipanti', message: max.error, without: original ? 'cambiare il massimo (resta quello di prima)' : 'massimo (potrà partecipare chiunque)' });
        const fields = {
            title, date, endDate,
            origin: value('Origin').trim(),
            destination: value('Destination').trim(),
            cost: cost.error ? ((original && original.cost) || 0) : cost.value,
            maxParticipants: max.error ? ((original && original.maxParticipants) || 0) : max.value,
            notes: value('Needs').trim() // Esigenze specifiche
        };
        return { required, optional, fields };
    }

    async addTrip() {
        const { required, optional, fields } = this.checkTripFields('trip', null);
        if (!await this.checkFormFields(required, optional, 'creare il viaggio')) return;
        const id = 'evt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const trip = Object.assign({ id, type: 'trip', color: 'color-trip' }, fields, {
            participants: { [this.userId]: true }, // chi crea il viaggio partecipa (può togliersi con "Non posso più")
            creatorId: this.userId,
            createdAt: Date.now(),
            endAt: this.endAtFor(fields.date, fields.endDate) // da quando è passato (pulizia giornaliera, 0.7.2)
        });
        database.ref(`events/${id}`).set(trip)
            .then(() => { this.recordStat('tripsCreated'); if (!this.calendarAdd(trip, false, '✅ Viaggio aggiunto!')) this.showSuccessPopup('Viaggio aggiunto con successo!'); })
            .catch(error => this.notifyWriteError('Creazione del viaggio', error));
        this.closeModal();
    }

    // Modulo di modifica: campi del viaggio al posto di quelli dell'evento
    fillEditTripFields(note) {
        const trip = this.isTrip(note);
        document.getElementById('editEventFieldsBlock').style.display = trip ? 'none' : '';
        document.getElementById('editTripFieldsBlock').style.display = trip ? '' : 'none';
        document.querySelector('#editModal .modal-tab[data-tab="edit-evento-tab"]').textContent = trip ? '✈️ Viaggio' : '📌 Evento';
        if (!trip) return;
        document.getElementById('editTripTitle').value = note.title || '';
        document.getElementById('editTripOrigin').value = note.origin || '';
        document.getElementById('editTripDestination').value = note.destination || '';
        const dateInput = document.getElementById('editTripDate');
        dateInput.value = note.date;
        dateInput.min = this.getTomorrowKey();
        document.getElementById('editTripEndDate').value = note.endDate;
        document.getElementById('editTripCost').value = note.cost ? (Number.isInteger(note.cost) ? String(note.cost) : note.cost.toFixed(2).replace('.', ',')) : '';
        document.getElementById('editTripMax').value = note.maxParticipants ? note.maxParticipants : '';
        document.getElementById('editTripNeeds').value = note.notes || '';
        this.syncEndDate('editTrip');
    }

    // Aspetto del viaggio nel modulo di modifica: colori del viaggio, niente immagine né link da cambiare
    applyTripLook(note) {
        if (!this.isTrip(note)) return;
        this.applyCategoryTheme('editModal', 'color-trip');
        document.getElementById('editImageToggleBtn').style.display = 'none';
        this.closeEditImagePanel();
    }

    async saveEditedTrip(current) {
        const { required, optional, fields } = this.checkTripFields('editTrip', current);
        if (!await this.checkFormFields(required, optional, 'salvare')) return;
        const changed = this.keepChangedFields(fields, this.editOriginal, { cost: 0, maxParticipants: 0 });
        if (!Object.keys(changed).length) {
            this.closeEditModal();
            setTimeout(() => this.showSuccessPopup('Nessuna modifica da salvare'), 100);
            return;
        }
        this.updateEvent(current.id, changed);
        this.closeEditModal();
        const message = changed.date ? `Viaggio spostato a ${this.formatDateKey(changed.date)}` : 'Viaggio modificato con successo!';
        setTimeout(() => this.showSuccessPopup(message), 100);
    }

    // Posti del viaggio: 0 = chiunque (nessun limite)
    isTripFull(event, participants) {
        const max = this.isTrip(event) ? (event.maxParticipants || 0) : 0;
        return max > 0 && participants.length >= max;
    }

    setupTripListeners() {
        document.querySelectorAll('#eventTypeChoice .event-type-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                if (btn.dataset.type === 'trip' && this.addEventType !== 'trip') this.trackFeature('new_trip_choice');
                this.setEventType(btn.dataset.type);
            });
        });
        ['trip', 'editTrip', 'proposalTripFirst', 'proposalNewTrip'].forEach(prefix => {
            document.getElementById(`${prefix}Date`).addEventListener('change', () => this.syncEndDate(prefix, true, this.getTripDaysFor(prefix)));
            document.getElementById(`${prefix}EndDate`).addEventListener('change', () => this.updateTripDaysHint(prefix));
        });
        // Cambiando il numero di giorni, il primo periodo (se c'è la partenza) si adegua
        document.getElementById('proposalTripDays').addEventListener('input', () => {
            if (document.getElementById('proposalTripFirstDate').value) this.syncEndDate('proposalTripFirst', false, this.getTripDaysFor('proposalTripFirst'));
        });
        // Max. partecipanti: 0 (scritto o con la freccetta sotto l'1) = nessun limite, il campo si svuota e mostra "Chiunque"
        ['tripMax', 'editTripMax', 'proposalTripMax'].forEach(id => {
            const input = document.getElementById(id);
            input.addEventListener('input', () => {
                if (input.value !== '' && Number(input.value) <= 0) input.value = '';
            });
        });
        // Modifiche e cancellazioni dell'itinerario (pulsanti creati da renderItinerary)
        document.getElementById('itineraryDays').addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-action]');
            if (!btn) return;
            const action = btn.dataset.action;
            if (action === 'add') this.openItineraryForm(Number(btn.dataset.day));
            else if (action === 'edit') this.openItineraryForm(Number(btn.dataset.day), btn.dataset.id);
            else if (action === 'delete') this.deleteItineraryStop(btn.dataset.id);
            else if (action === 'save') this.saveItineraryStop();
            else if (action === 'cancel') { this.itineraryForm = null; this.renderItinerary(); }
            else if (action === 'day-edit') this.openItineraryDayForm(Number(btn.dataset.day));
            else if (action === 'page-prev' || action === 'page-next') {
                this.trackFeature('itinerary_pages');
                this.captureItineraryForm(); // quello che si stava scrivendo resta
                this.itineraryPage = (this.itineraryPage || 0) + (action === 'page-next' ? 1 : -1);
                this.renderItinerary();
                document.getElementById('itineraryHint').scrollIntoView({ block: 'nearest' });
            }
            else if (action === 'day-save') this.saveItineraryDay();
            else if (action === 'day-cancel') { this.itineraryDayForm = null; this.renderItinerary(); }
        });
        document.getElementById('itineraryDays').addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            if (e.target.closest('.itinerary-day-form')) {
                if (e.target.tagName === 'TEXTAREA') return; // nella nota Invio va a capo
                e.preventDefault(); this.saveItineraryDay();
            }
            else if (e.target.closest('.itinerary-stop-form')) { e.preventDefault(); this.saveItineraryStop(); }
        });
    }

    // Scheda 🗺️ Itinerario nel modulo di modifica: visibile solo per i viaggi
    updateItineraryTab(event) {
        const trip = this.isTrip(event);
        const tabBtn = document.getElementById('editItineraryTabBtn');
        tabBtn.style.display = trip ? '' : 'none';
        if (trip) {
            if (!this.itineraryRef || this.itineraryEventId !== event.id) this.listenItinerary(event.id);
            else this.renderItinerary();
        } else {
            this.stopItinerary();
            // Se la scheda Itinerario era aperta (il viaggio è tornato evento) torna su 📌 Evento
            if (tabBtn.classList.contains('active')) document.querySelector('#editModal .modal-tab[data-tab="edit-evento-tab"]').click();
        }
    }

    // Itinerario: tappe in itineraries/{eventId}/{tappa}, notte e spostamento di ogni giorno in itineraryDays/{eventId}/{giorno}
    listenItinerary(eventId) {
        this.stopItinerary();
        this.itineraryEventId = eventId;
        this.itineraryPage = 0; // si parte dai primi giorni
        this.itineraryRef = database.ref(`itineraries/${eventId}`);
        this.itineraryListener = this.itineraryRef.on('value', (snapshot) => {
            this.itinerary = snapshot.val() || {};
            this.renderItinerary();
        }, (error) => {
            console.error('Errore lettura itinerario:', error);
            this.itinerary = {};
            this.renderItinerary();
        });
        this.itineraryDaysRef = database.ref(`itineraryDays/${eventId}`);
        this.itineraryDaysListener = this.itineraryDaysRef.on('value', (snapshot) => {
            this.itineraryDays = snapshot.val() || {};
            this.renderItinerary();
        }, (error) => {
            console.error('Errore lettura notti e spostamenti:', error);
            this.itineraryDays = {};
            this.renderItinerary();
        });
    }

    stopItinerary() {
        if (this.itineraryRef && this.itineraryListener) this.itineraryRef.off('value', this.itineraryListener);
        if (this.itineraryDaysRef && this.itineraryDaysListener) this.itineraryDaysRef.off('value', this.itineraryDaysListener);
        this.itineraryRef = null;
        this.itineraryListener = null;
        this.itineraryDaysRef = null;
        this.itineraryDaysListener = null;
        this.itineraryEventId = null;
        this.itinerary = {};
        this.itineraryDays = {};
        this.itineraryForm = null;
        this.itineraryDayForm = null;
        this.itineraryPage = 0;
        const box = document.getElementById('itineraryDays');
        if (box) box.innerHTML = '';
    }

    canEditItinerary(event) {
        return !!event && (this.canEditEvent(event) || this.getParticipantIds(event).includes(this.userId));
    }

    // Tappe in ordine di orario (quelle senza ora in fondo)
    getItineraryStops() {
        return Object.entries(this.itinerary || {})
            .filter(([, stop]) => stop && Number.isInteger(stop.day) && stop.place)
            .map(([id, stop]) => Object.assign({ id }, stop))
            .sort((a, b) => a.day - b.day || (a.time || '99:99').localeCompare(b.time || '99:99') || (a.at || 0) - (b.at || 0));
    }

    // Quello che si sta scrivendo nei moduli (tappa o notte/spostamento) resta anche se l'itinerario si ridisegna
    captureItineraryForm() {
        const form = document.querySelector('#itineraryDays .itinerary-stop-form');
        if (form && this.itineraryForm) {
            this.itineraryForm.time = form.querySelector('.itinerary-time-input').value;
            this.itineraryForm.place = form.querySelector('.itinerary-place-input').value;
            this.itineraryForm.note = form.querySelector('.itinerary-note-input').value;
            this.itineraryForm.cost = form.querySelector('.itinerary-cost-input').value;
        }
        const dayForm = document.querySelector('#itineraryDays .itinerary-day-form');
        if (dayForm && this.itineraryDayForm) {
            this.itineraryDayForm.plan = dayForm.querySelector('.itinerary-plan-input').value;
            this.itineraryDayForm.sleep = dayForm.querySelector('.itinerary-sleep-input').value;
            this.itineraryDayForm.travel = dayForm.querySelector('.itinerary-travel-input').value;
        }
    }

    // "20 €" / "12,50 €"
    formatStopCost(cost) {
        return cost ? this.formatFee(cost) : '';
    }

    renderItinerary() {
        const box = document.getElementById('itineraryDays');
        const event = this.getEditingEvent();
        if (!box || !event || !this.isTrip(event)) return;
        this.captureItineraryForm();
        const canEdit = this.canEditItinerary(event);
        const esc = text => this.escapeHtml(text || '');
        const stops = this.getItineraryStops();
        const dayInfo = this.itineraryDays || {};
        this.ensureUserNames([...new Set(stops.map(stop => stop.by).filter(Boolean))]);
        const tripDays = this.daysBetweenKeys(event.date, event.endDate) + 1;
        const totalDays = Math.max(tripDays, ...stops.map(stop => stop.day + 1));
        // A pagine: 2 giorni alla volta, con ◀ ▶ (sul telefono tutti insieme non ci stanno)
        const PAGE = 2;
        const maxPage = Math.max(0, Math.ceil(totalDays / PAGE) - 1);
        this.itineraryPage = Math.min(Math.max(0, this.itineraryPage || 0), maxPage);
        const firstDay = this.itineraryPage * PAGE;
        const lastDay = Math.min(totalDays, firstDay + PAGE) - 1;
        const pagerHtml = totalDays > PAGE ? `
            <div class="itinerary-pager">
                <button type="button" data-action="page-prev" title="Giorni precedenti" ${this.itineraryPage === 0 ? 'disabled' : ''}>◀</button>
                <span>Giorni ${firstDay + 1}${lastDay > firstDay ? `–${lastDay + 1}` : ''} di ${totalDays}</span>
                <button type="button" data-action="page-next" title="Giorni successivi" ${this.itineraryPage === maxPage ? 'disabled' : ''}>▶</button>
            </div>` : '';

        document.getElementById('itineraryHint').textContent = canEdit
            ? '🗺️ Il viaggio giorno per giorno: cosa si fa, gli spostamenti, dove si dorme e le tappe (con il costo a persona, se c\'è).'
            : '🗺️ Il viaggio giorno per giorno. Per scriverci partecipa al viaggio (scheda 👥 Partecipanti).';

        const form = this.itineraryForm;
        const formHtml = () => `
            <div class="itinerary-form itinerary-stop-form">
                <div class="itinerary-form-row">
                    <input type="time" class="itinerary-time-input" value="${esc(form.time)}" aria-label="Ora">
                    <input type="text" class="itinerary-place-input" maxlength="100" placeholder="📍 Dove (es. Museo, Hotel…)" value="${esc(form.place)}">
                </div>
                <input type="text" class="itinerary-note-input" maxlength="200" placeholder="📝 Nota (facoltativa)" value="${esc(form.note)}">
                <input type="text" class="itinerary-cost-input" maxlength="9" inputmode="decimal" placeholder="💶 Costo a persona in € (facoltativo)" value="${esc(form.cost)}">
                <div class="itinerary-form-msg">${esc(form.error)}</div>
                <div class="itinerary-form-buttons">
                    <button type="button" data-action="save" style="background: #4CAF50; color: white;">✅ ${form.id ? 'Salva' : 'Aggiungi'}</button>
                    <button type="button" data-action="cancel" style="background: #ddd; color: #333;">Annulla</button>
                </div>
            </div>`;
        const dayForm = this.itineraryDayForm;
        const dayFormHtml = () => `
            <div class="itinerary-form itinerary-day-form">
                <textarea class="itinerary-plan-input" maxlength="500" rows="3" placeholder="📝 Cosa si fa (es. giro del centro, pomeriggio al mare, cena tipica)">${esc(dayForm.plan)}</textarea>
                <input type="text" class="itinerary-travel-input" maxlength="100" placeholder="🚗 Spostamento (es. Treno Roma → Napoli, 1h10)" value="${esc(dayForm.travel)}">
                <input type="text" class="itinerary-sleep-input" maxlength="100" placeholder="🛏️ Dove si dorme (es. Hotel Mare, Olbia)" value="${esc(dayForm.sleep)}">
                <div class="itinerary-form-buttons">
                    <button type="button" data-action="day-save" style="background: #4CAF50; color: white;">✅ Salva</button>
                    <button type="button" data-action="day-cancel" style="background: #ddd; color: #333;">Annulla</button>
                </div>
            </div>`;

        // Totale delle tappe (a persona) rispetto al budget
        const totalCost = stops.reduce((sum, stop) => sum + (Number(stop.cost) || 0), 0);
        let html = '';
        if (totalCost > 0 || event.cost) {
            const budget = Number(event.cost) || 0;
            let line = `💶 Tappe: <strong>${esc(this.formatFee(totalCost) === 'Gratis' ? '0 €' : this.formatFee(totalCost))}</strong> a persona`;
            let cls = '';
            if (budget) {
                const left = Math.round((budget - totalCost) * 100) / 100;
                line += ` su <strong>${esc(this.formatFee(budget))}</strong> di budget`;
                if (left >= 0) line += ` · restano ${esc(left ? this.formatFee(left) : '0 €')}`;
                else { line += ` · <strong>superato di ${esc(this.formatFee(-left))}</strong>`; cls = ' over'; }
            }
            html += `<div class="itinerary-total${cls}">${line}</div>`;
        }

        for (let day = firstDay; day <= lastDay; day++) {
            const dayStops = stops.filter(stop => stop.day === day);
            const afterReturn = day >= tripDays;
            const info = dayInfo[day] || {};
            const dayCost = dayStops.reduce((sum, stop) => sum + (Number(stop.cost) || 0), 0);
            html += `<div class="itinerary-day${afterReturn ? ' after-return' : ''}">
                <div class="itinerary-day-title">
                    <span>Giorno ${day + 1} · ${esc(this.formatDateKey(this.addDaysToKey(event.date, day), true))}${afterReturn ? ' (dopo il ritorno)' : ''}</span>
                    ${dayCost ? `<span class="itinerary-day-cost">💶 ${esc(this.formatFee(dayCost))}</span>` : ''}
                </div>`;
            // Notte e spostamento del giorno
            if (dayForm && dayForm.day === day) {
                html += dayFormHtml();
            } else if (info.plan || info.sleep || info.travel) {
                html += `<div class="itinerary-day-info">
                    <div class="itinerary-body">
                        ${info.plan ? `<div class="itinerary-plan">📝 ${esc(info.plan)}</div>` : ''}
                        ${info.travel ? `<div>🚗 ${esc(info.travel)}</div>` : ''}
                        ${info.sleep ? `<div>🛏️ ${esc(info.sleep)}</div>` : ''}
                    </div>
                    ${canEdit ? `<div class="itinerary-actions"><button type="button" data-action="day-edit" data-day="${day}" title="Modifica il programma del giorno">✏️</button></div>` : ''}
                </div>`;
            } else if (canEdit && !afterReturn) {
                html += `<button type="button" class="itinerary-day-add" data-action="day-edit" data-day="${day}">📝 Programma del giorno</button>`;
            }
            dayStops.forEach(stop => {
                if (form && form.id === stop.id) { html += formHtml(); return; }
                html += `<div class="itinerary-stop">
                    <span class="itinerary-time">${esc(stop.time) || '—'}</span>
                    <div class="itinerary-body">
                        <div class="itinerary-place">📍 ${esc(stop.place)}${stop.cost ? ` <span class="itinerary-stop-cost">💶 ${esc(this.formatStopCost(stop.cost))}</span>` : ''}</div>
                        ${stop.note ? `<div class="itinerary-note">${esc(stop.note)}</div>` : ''}
                        <div class="itinerary-by">aggiunta da ${esc(this.getParticipantName(stop.by))}</div>
                    </div>
                    ${canEdit ? `<div class="itinerary-actions">
                        <button type="button" data-action="edit" data-day="${day}" data-id="${esc(stop.id)}" title="Modifica tappa">✏️</button>
                        <button type="button" data-action="delete" data-id="${esc(stop.id)}" title="Togli tappa">🗑️</button>
                    </div>` : ''}
                </div>`;
            });
            if (!dayStops.length && !(form && !form.id && form.day === day)) html += '<div class="itinerary-empty">Nessuna tappa</div>';
            if (form && !form.id && form.day === day) html += formHtml();
            else if (canEdit && !afterReturn) html += `<button type="button" class="itinerary-add" data-action="add" data-day="${day}">➕ Tappa</button>`;
            html += '</div>';
        }
        html += pagerHtml; // ◀ ▶ solo sotto i giorni
        box.innerHTML = html;
    }

    openItineraryForm(day, stopId = null) {
        const stop = stopId ? (this.itinerary || {})[stopId] : null;
        if (stopId && !stop) return;
        this.itineraryDayForm = null; // un modulo alla volta
        this.itineraryForm = {
            day, id: stopId, time: stop ? stop.time || '' : '', place: stop ? stop.place || '' : '', note: stop ? stop.note || '' : '',
            cost: stop && stop.cost ? (Number.isInteger(stop.cost) ? String(stop.cost) : stop.cost.toFixed(2).replace('.', ',')) : '', error: ''
        };
        document.querySelectorAll('#itineraryDays .itinerary-form').forEach(el => el.remove()); // non ricopiare i moduli vecchi
        this.renderItinerary();
        const place = document.querySelector('#itineraryDays .itinerary-place-input');
        if (place) place.focus();
    }

    async saveItineraryStop() {
        this.trackFeature('itinerary_stop');
        const event = this.getEditingEvent();
        const form = this.itineraryForm;
        if (!event || !form || !this.canEditItinerary(event)) return;
        this.captureItineraryForm();
        const place = form.place.trim();
        const cost = this.checkCost(form.cost);
        if (!place || cost.error) {
            form.error = !place ? 'Scrivi dove: è l\'unico campo obbligatorio' : `Costo: ${cost.error.replace('vuoto = da definire', 'vuoto = nessun costo')}`;
            this.renderItinerary();
            const input = document.querySelector(`#itineraryDays ${!place ? '.itinerary-place-input' : '.itinerary-cost-input'}`);
            if (input) { input.classList.add('field-error'); input.focus(); }
            return;
        }
        const old = form.id ? (this.itinerary || {})[form.id] : null;
        const stop = {
            day: form.day, time: (form.time || '').slice(0, 5), place: place.slice(0, 100), note: (form.note || '').trim().slice(0, 200),
            by: old && old.by ? old.by : this.userId, at: Date.now()
        };
        if (cost.value) stop.cost = cost.value;
        const ref = form.id ? database.ref(`itineraries/${event.id}/${form.id}`) : database.ref(`itineraries/${event.id}`).push();
        this.itineraryForm = null;
        this.renderItinerary();
        await ref.set(stop).catch(error => this.notifyWriteError('Salvataggio della tappa', error));
    }

    // Programma del giorno: cosa si fa, spostamento e notte (li scrive chi può scrivere l'itinerario; tutto vuoto = si cancella)
    openItineraryDayForm(day) {
        const info = (this.itineraryDays || {})[day] || {};
        this.itineraryForm = null; // un modulo alla volta
        this.itineraryDayForm = { day, plan: info.plan || '', sleep: info.sleep || '', travel: info.travel || '' };
        document.querySelectorAll('#itineraryDays .itinerary-form').forEach(el => el.remove());
        this.renderItinerary();
        const input = document.querySelector('#itineraryDays .itinerary-plan-input');
        if (input) input.focus();
    }

    async saveItineraryDay() {
        this.trackFeature('itinerary_day');
        const event = this.getEditingEvent();
        const form = this.itineraryDayForm;
        if (!event || !form || !this.canEditItinerary(event)) return;
        this.captureItineraryForm();
        const plan = (form.plan || '').trim().slice(0, 500);
        const sleep = (form.sleep || '').trim().slice(0, 100);
        const travel = (form.travel || '').trim().slice(0, 100);
        const ref = database.ref(`itineraryDays/${event.id}/${form.day}`);
        this.itineraryDayForm = null;
        this.renderItinerary();
        const write = plan || sleep || travel ? ref.set({ plan, sleep, travel, by: this.userId, at: Date.now() }) : ref.remove();
        await write.catch(error => this.notifyWriteError('Salvataggio del programma del giorno', error));
    }

    async deleteItineraryStop(stopId) {
        const event = this.getEditingEvent();
        if (!event || !this.canEditItinerary(event)) return;
        const ok = await this.showConfirmDialog('Togliere questa tappa dall\'itinerario?', '🗑️ Togli');
        if (!ok) return;
        database.ref(`itineraries/${event.id}/${stopId}`).remove()
            .catch(error => this.notifyWriteError('Eliminazione della tappa', error));
    }

    // Telefono: stesso limite del foglio di stile (style-mobile.css fino a 768px)
    isPhoneLayout() {
        return window.matchMedia('(max-width: 768px)').matches;
    }

    // ===== 📅 Finestra del giorno (telefono, 0.6.1) =====
    // Elenco degli eventi del giorno in ordine di orario: un tocco apre l'evento (non nei giorni passati),
    // "➕ Aggiungi evento" se nel giorno si possono ancora creare eventi
    openDayModal(date, dateKey, canAddEvents) {
        this.trackFeature('day_open');
        const modal = document.getElementById('dayModal');
        const list = document.getElementById('dayModalList');
        const addBtn = document.getElementById('dayModalAddBtn');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const isPastDay = date < today;

        const title = date.toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
        document.getElementById('dayModalTitle').textContent = `📅 ${title.charAt(0).toUpperCase()}${title.slice(1)}`;

        const notes = this.sortByTime((this.notes[dateKey] || []).filter(note => this.isEventVisible(note)));
        list.innerHTML = '';
        const hasTrips = notes.some(note => this.isTrip(note));
        const hasEvents = notes.some(note => !this.isTrip(note));
        notes.forEach((note, index) => {
            // Titoli "✈️ Viaggi" ed "📌 Eventi" quando nel giorno ci sono tutti e due
            if (hasTrips && hasEvents && (index === 0 || this.isTrip(notes[index - 1]) !== this.isTrip(note))) {
                const heading = document.createElement('p');
                heading.className = 'day-modal-section';
                heading.textContent = this.isTrip(note) ? '✈️ Viaggi' : '📌 Eventi';
                list.appendChild(heading);
            }
            const item = document.createElement('div');
            item.className = `day-modal-item note ${note.color}`;
            if (isPastDay) item.classList.add('past-event');
            item.innerHTML = `
                <span class="day-modal-time">${this.isTrip(note) ? '✈️' : this.escapeHtml(note.time || '—')}</span>
                <span class="day-modal-title">${this.escapeHtml(note.title)}</span>
                <span class="note-badge" style="background: #f44336; color: white; border-radius: 50%; min-width: 20px; height: 20px; display: none; align-items: center; justify-content: center; font-size: 0.7rem; font-weight: bold;"></span>`;
            if (!isPastDay) {
                item.addEventListener('click', () => {
                    this.closeDayModal();
                    this.openEditModal(note.id);
                });
            }
            list.appendChild(item);
            this.updateNoteBadge(item, note.id);
        });
        if (isPastDay) {
            const hint = document.createElement('p');
            hint.className = 'day-modal-hint';
            hint.textContent = 'Giorno passato: gli eventi non si aprono più';
            list.appendChild(hint);
        }

        addBtn.style.display = canAddEvents ? '' : 'none';
        addBtn.onclick = () => {
            this.closeDayModal();
            this.openModal(date);
        };
        document.getElementById('dayModalCloseBtn').onclick = () => this.closeDayModal();
        modal.onclick = (e) => { if (e.target === modal) this.closeDayModal(); };
        modal.style.display = 'flex';
    }

    closeDayModal() {
        document.getElementById('dayModal').style.display = 'none';
    }

    openModal(date) {
        this.trackFeature('new_open');
        // Controlla se la data è oggi o nel passato
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (date <= today) {
            this.showErrorPopup('Puoi aggiungere eventi solo da domani in poi');
            return;
        }

        this.selectedDate = date;
        // Pulisci tutti i campi del form
        document.getElementById('eventTitle').value = '';
        document.getElementById('eventTime').value = '';
        document.getElementById('eventLocation').value = '';
        this.setFeeInput('event', 0);
        document.getElementById('eventNotes').value = '';
        document.getElementById('eventLink').value = '';
        document.getElementById('eventImage').value = '';
        this.eventImageData = null;

        // Reset immagine nel container (mantieni il gradiente viola)
        const coverContainerAdd = document.getElementById('eventCoverContainerAdd');
        coverContainerAdd.style.backgroundImage = 'none';
        coverContainerAdd.style.backgroundAttachment = 'scroll';
        coverContainerAdd.style.minHeight = '120px';
        this.closeAddImagePanel();

        // Data: quella del giorno scelto, modificabile (da domani in poi)
        const dateInput = document.getElementById('eventDate');
        dateInput.value = this.getDateKey(date);
        dateInput.min = this.getTomorrowKey();
        // Campi del viaggio vuoti, partenza = giorno scelto; si parte sempre da 📌 Evento
        ['tripTitle', 'tripOrigin', 'tripDestination', 'tripEndDate', 'tripCost', 'tripMax', 'tripNeeds'].forEach(id => { document.getElementById(id).value = ''; });
        const tripDateInput = document.getElementById('tripDate');
        tripDateInput.value = this.getDateKey(date);
        tripDateInput.min = this.getTomorrowKey();
        delete document.getElementById('eventCoverContainerAdd').dataset.eventImage;
        this.setEventType('event');

        // Seleziona il colore neutro di default
        document.querySelector('input[name="eventColor"][data-color="color-neutral"]').checked = true;
        this.selectedColor = 'color-neutral';
        this.resetExtraFields('event'); // campi della categoria vuoti (0.9.0)
        this.updateCategoryDisplay('addCategorySelect');
        this.closeCategorySelects();

        // Reset del link
        this.currentEventLink = '';
        this.renderEventLink('');

        document.getElementById('modal').classList.add('active');
        document.getElementById('modal').style.display = 'flex';
        document.querySelector('#modal .modal-content').scrollTop = 0; // finestra a misura fissa: si riparte dall'inizio
        document.getElementById('eventTitle').focus();
    }

    closeModal() {
        this.clearFieldErrors(); // gli avvisi sui campi non restano per la prossima apertura
        // Pulisci i campi del form
        document.getElementById('eventTitle').value = '';
        document.getElementById('eventTime').value = '';
        document.getElementById('eventLocation').value = '';
        document.getElementById('eventNotes').value = '';
        document.getElementById('eventLink').value = '';
        this.currentEventLink = '';

        document.getElementById('modal').classList.remove('active');
        document.getElementById('modal').style.display = 'none';
        this.selectedDate = null;
    }

    async renderEditParticipants() {
        const listEl = document.getElementById('editParticipantsList');
        if (!listEl) return;

        // Aggiorna il numero di partecipanti e i pallini colorati (visibili anche con l'elenco chiuso)
        const countEl = document.getElementById('participantCountDisplay');
        if (countEl) {
            countEl.textContent = this.editParticipantsList.length;
        }
        const dotsEl = document.getElementById('participantDots');
        if (dotsEl) {
            dotsEl.innerHTML = this.editParticipantsList.map(id =>
                `<span style="flex: 0 0 auto; width: 12px; height: 12px; border-radius: 50%; background: ${this.getUserColor(id).bg}; border: 1px solid rgba(255,255,255,0.7);"></span>`
            ).join('');
        }

        // Carica i nomi di tutti i partecipanti (dalla cache o da users/)
        const participants = [...this.editParticipantsList];
        const names = await Promise.all(participants.map(id => this.resolveUserName(id)));
        listEl.innerHTML = '';

        participants.forEach((participantId, index) => {
            const isCurrentUser = participantId === this.userId;

            const itemEl = document.createElement('div');
            itemEl.className = 'participant-item';

            if (isCurrentUser) {
                itemEl.innerHTML = `
                    <span><span style="display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; background: ${this.getUserColor(participantId).bg};"></span>${this.escapeHtml(names[index])} (tu)</span>
                    <button type="button" class="btn-remove-participant" style="background: #f44336;">Non posso più</button>
                `;
            } else {
                itemEl.innerHTML = `
                    <span><span style="display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; background: ${this.getUserColor(participantId).bg};"></span>${this.escapeHtml(names[index])}</span>
                    ${this.isAdmin ? '<button type="button" class="btn-admin-remove-participant" style="background: #ff9800;">Togli</button>' : ''}
                `;
                const adminRemoveBtn = itemEl.querySelector('.btn-admin-remove-participant');
                if (adminRemoveBtn) {
                    adminRemoveBtn.addEventListener('click', (e) => {
                        e.preventDefault();
                        this.adminRemoveParticipant(participantId);
                    });
                }
            }

            const removeBtn = itemEl.querySelector('.btn-remove-participant');
            if (removeBtn) {
                removeBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    this.trackFeature('leave');
                    this.editParticipantsList = this.editParticipantsList.filter(p => p !== this.userId);
                    this.renderEditParticipants();
                    this.updateChatInputVisibility(this.editParticipantsList);

                    // Scrive solo la propria iscrizione: non tocca quelle degli altri
                    if (this.editingNote) {
                        const left = this.getEditingEvent();
                        database.ref(`events/${this.editingNote.id}/participants/${this.userId}`).remove()
                            .then(() => this.calendarRemove(left))
                            .catch(error => this.notifyWriteError('Ritiro dall\'evento', error));
                    }
                });
            }

            listEl.appendChild(itemEl);
        });

        // Aggiorna il button "Voglio partecipare"
        this.updateParticipateButton();

        // Chi non partecipa più: i suoi messaggi diventano grigi
        if (this.currentChat && this.editingNote && this.currentChat.eventId === this.editingNote.id) {
            const messagesContainer = document.getElementById('chatMessagesContainer');
            const scrollTop = messagesContainer.scrollTop;
            messagesContainer.innerHTML = '';
            this.renderChatInto(messagesContainer, this.currentChat.messages, this.currentChat.lastReadTimestamp, this.editParticipantsList, false, this.currentChat.eventId);
            messagesContainer.scrollTop = scrollTop;
        }
    }

    setParticipantsListOpen(open) {
        document.getElementById('editParticipantsList').style.display = open ? 'block' : 'none';
        document.getElementById('participantsToggleArrow').textContent = open ? '▴' : '▾';
        document.getElementById('participantsToggleBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    updateParticipateButton() {
        const btn = document.getElementById('editWantToParticipateBtn');
        if (!btn) {
            console.warn('Button editWantToParticipateBtn non trovato in updateParticipateButton');
            return;
        }
        const isParticipant = this.editParticipantsList.includes(this.userId);
        btn.style.display = isParticipant ? 'none' : 'block';
        // Viaggi con posti limitati: "3/6" e niente iscrizioni quando sono finiti
        const event = this.getEditingEvent();
        const full = this.isTripFull(event, this.editParticipantsList);
        btn.disabled = full;
        btn.textContent = full ? '🚫 Posti esauriti' : 'Voglio partecipare';
        btn.style.opacity = full ? '0.6' : '';
        btn.style.cursor = full ? 'default' : 'pointer';
        const countEl = document.getElementById('participantCountDisplay');
        if (countEl && this.isTrip(event) && event.maxParticipants) countEl.textContent = `${this.editParticipantsList.length}/${event.maxParticipants}`;
        this.updateCalendarButton();
    }

    addCurrentUserToParticipants() {
        if (!this.editParticipantsList.includes(this.userId) && this.isTripFull(this.getEditingEvent(), this.editParticipantsList)) {
            this.showErrorPopup('Posti esauriti: il viaggio ha già raggiunto il numero massimo di partecipanti');
            return;
        }
        if (!this.editParticipantsList.includes(this.userId)) {
            this.editParticipantsList.push(this.userId);

            // Assicura che il dispositivo corrente sia nella cache dei nomi
            if (!this.userNames[this.userId]) {
                this.userNames[this.userId] = this.userName;
            }

            this.renderEditParticipants();

            // Aggiorna la visibilità dell'input chat
            this.updateChatInputVisibility(this.editParticipantsList);

            // Scrive solo la propria iscrizione: non tocca quelle degli altri
            if (this.editingNote) {
                const joined = this.getEditingEvent();
                database.ref(`events/${this.editingNote.id}/participants/${this.userId}`).set(true)
                    .then(() => { this.recordStat('joins'); if (!this.calendarAdd(joined, false, '✅ Adesso sei un partecipante!')) this.showSuccessPopup('Adesso sei un partecipante!'); })
                    .catch(error => {
                        this.notifyWriteError('Iscrizione all\'evento', error);
                    });
            }
        }
    }

    openCropperModal(imageSrc) {
        const modal = document.getElementById('cropperModal');
        const img = document.getElementById('cropperImage');
        modal.style.display = 'flex';

        // Distruggi il cropper precedente se esiste
        if (this.cropper) {
            this.cropper.destroy();
        }

        // Aspetta che l'immagine sia caricata prima di inizializzare il Cropper
        img.onload = () => {
            this.cropper = new Cropper(img, {
                aspectRatio: 3 / 1, // 3:1 (molto largo, occupa meno spazio)
                responsive: true,
                restore: true,
                guides: true,
                center: true,
                highlight: true,
                cropBoxMovable: true,
                cropBoxResizable: true,
                toggleDragModeOnDblclick: true,
                autoCropArea: 0.8, // Occupa l'80% dello spazio
            });
        };
        img.src = imageSrc;
    }

    saveCrop() {
        this.trackFeature('image_add');
        if (!this.cropper) return;

        // Limita la risoluzione (3:1) e comprimi per occupare meno spazio
        const canvas = this.cropper.getCroppedCanvas({
            maxWidth: 1200,
            maxHeight: 400,
            fillColor: '#fff',
            imageSmoothingQuality: 'high'
        });
        // Sotto il limite delle regole (100.000 caratteri, ~73 KB): si punta a 80.000.
        // Prima si abbassa la qualità, poi, se non basta, si rimpicciolisce l'immagine
        const TARGET = 80000;
        let source = canvas;
        let quality = 0.65;
        let croppedImage = source.toDataURL('image/jpeg', quality);
        while (croppedImage.length > TARGET && quality > 0.4) {
            quality -= 0.1;
            croppedImage = source.toDataURL('image/jpeg', quality);
        }
        while (croppedImage.length > TARGET && source.width > 300) {
            const smaller = document.createElement('canvas');
            smaller.width = Math.round(source.width * 0.8);
            smaller.height = Math.round(source.height * 0.8);
            const ctx = smaller.getContext('2d');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, smaller.width, smaller.height);
            ctx.drawImage(source, 0, 0, smaller.width, smaller.height);
            source = smaller;
            croppedImage = source.toDataURL('image/jpeg', quality);
        }

        if (this.currentCropType === 'event') {
            this.eventImageData = croppedImage;
            // Visualizza l'immagine come copertina
            const coverDiv = document.getElementById('eventCoverContainerAdd');
            coverDiv.style.backgroundImage = `url(${croppedImage})`;
            coverDiv.style.backgroundAttachment = 'scroll';
            coverDiv.style.minHeight = '120px';
        } else if (this.currentCropType === 'proposal') {
            this.proposalImageData = croppedImage;
            this.setProposalCover(croppedImage);
        } else if (this.currentCropType === 'edit') {
            // Visualizza l'immagine come copertina
            const coverDiv = document.getElementById('eventCoverContainer');
            coverDiv.style.backgroundImage = `url(${croppedImage})`;
            coverDiv.style.backgroundAttachment = 'scroll';
            coverDiv.style.minHeight = '120px';

            // Auto-save dell'immagine: prima l'immagine, poi l'evento che la referenzia
            if (this.editingNote) {
                const eventId = this.editingNote.id;
                const imageVersion = Date.now();
                this.saveEventImage(eventId, croppedImage, imageVersion)
                    .then(() => this.updateEvent(eventId, { imageVersion }));
            }
        }

        this.closeCropperModal();
        this.showSuccessPopup('Immagine ritagliata con successo!');
    }

    closeCropperModal() {
        const modal = document.getElementById('cropperModal');
        modal.style.display = 'none';
        if (this.cropper) {
            this.cropper.destroy();
            this.cropper = null;
        }
    }

    // Immagine da un indirizzo (0.6.0).
    // Il browser permette di leggere un'immagine di un altro sito solo se quel sito lo consente (CORS):
    // quasi nessuno lo fa. Quindi: 1) prova diretta; 2) se il sito blocca, passa da wsrv.nl, un servizio
    // gratuito che scarica l'immagine e la restituisce con il permesso (e già rimpicciolita).
    // Poi ritaglio e salvataggio su Firebase come per "Carica Img": l'immagine originale non resta da nessuna parte.
    imageProxyUrl(url) {
        return `https://wsrv.nl/?url=${encodeURIComponent(url)}&w=1600&h=1600&fit=inside&we`;
    }

    async fetchImageBlob(url) {
        let response;
        try {
            response = await fetch(url, { mode: 'cors', credentials: 'omit' });
        } catch (e) {
            throw { kind: 'blocked' }; // sito che non dà il permesso, oppure rete assente
        }
        if (!response.ok) {
            // wsrv.nl spiega il motivo in JSON ("Invalid or unsupported image format", "unresolvable (DNS)"...)
            const detail = await response.json().then(j => String((j && j.message) || '')).catch(() => '');
            throw { kind: 'http', status: response.status, detail };
        }
        const blob = await response.blob();
        if (!blob.type.startsWith('image/')) throw { kind: 'notImage', contentType: blob.type };
        return blob;
    }

    async loadImageFromUrl(url, type) {
        // Stesso controllo dei link: spazi in mezzo, punto nel nome del sito, https:// aggiunto se manca
        const check = this.checkLink(url);
        const target = check.value;
        const pageMessage = 'Questo indirizzo è di una pagina, non di un\'immagine.\n' +
            'Apri l\'immagine, tienila premuta (o tasto destro) e scegli "Copia indirizzo immagine", poi incollalo qui.';
        if (check.error || !target) {
            this.showErrorPopup(`Indirizzo dell'immagine non valido: ${check.error || 'è vuoto'}.`);
            return;
        }
        if (!navigator.onLine) {
            this.showErrorPopup('Sei senza connessione: riprova quando torna la rete.');
            return;
        }
        this.showToast('🖼️ Carico l\'immagine…', 'info');
        let blob = null;
        try {
            blob = await this.fetchImageBlob(target);
        } catch (direct) {
            if (direct.kind === 'notImage') {
                this.showErrorPopup(pageMessage);
                return;
            }
            try {
                blob = await this.fetchImageBlob(this.imageProxyUrl(target)); // il sito blocca: si passa da wsrv.nl
            } catch (proxied) {
                console.warn('Immagine da indirizzo non caricata', { direct, proxied });
                const detail = (proxied.detail || '').toLowerCase();
                if (proxied.kind === 'notImage' || detail.includes('image format')) {
                    this.showErrorPopup(pageMessage);
                } else if (detail.includes('unresolvable') || detail.includes('dns')) {
                    this.showErrorPopup('Questo sito non esiste: controlla di aver copiato bene l\'indirizzo.');
                } else if (detail.includes('returned error') || (proxied.kind === 'http' && proxied.status >= 400 && proxied.status < 500)) {
                    this.showErrorPopup('L\'immagine non si trova più a questo indirizzo, oppure il sito non la lascia scaricare.\nSalvala sul telefono o sul PC e caricala con "Carica Img".');
                } else {
                    this.showErrorPopup('Non riesco a scaricare l\'immagine in questo momento. Riprova tra poco, oppure salvala sul telefono o sul PC e caricala con "Carica Img".');
                }
                return;
            }
        }
        const reader = new FileReader();
        reader.onload = (event) => {
            this.currentCropType = type;
            this.openCropperModal(event.target.result);
        };
        reader.readAsDataURL(blob);
        document.getElementById({ event: 'eventImageUrl', edit: 'editImageUrl', proposal: 'proposalImageUrl' }[type]).value = '';
    }

    renderEventLink(link) {
        const linkContainer = document.getElementById('eventLinkContainer');
        const linkInputContainer = document.getElementById('eventLinkInputContainer');
        const linkInput = document.getElementById('eventLink');
        const openBtn = document.getElementById('eventLinkOpenBtn');
        this.currentEventLink = link;

        // Mostra sempre il container con i button
        linkContainer.style.display = 'flex';
        linkInputContainer.style.display = 'none';
        linkInput.value = link || '';

        // "Vai sul sito" attivo solo se c'è un link; accanto si aggiunge o si modifica il link
        const modifyBtn = document.getElementById('eventLinkModifyBtn');
        const hasLink = !!(link && link.trim());
        openBtn.disabled = !hasLink;
        openBtn.style.opacity = hasLink ? '1' : '0.45';
        openBtn.style.cursor = hasLink ? 'pointer' : 'not-allowed';
        // Con il link: "Vai sul sito" prende quasi tutta la riga, accanto solo la matita
        modifyBtn.textContent = hasLink ? '✏️' : '🔗 Aggiungi link';
        modifyBtn.title = hasLink ? 'Modifica link' : '';
        modifyBtn.style.flex = hasLink ? '0 0 44px' : '1';
        modifyBtn.style.padding = hasLink ? '0' : '';
    }

    renderEditLink(link) {
        const linkContainer = document.getElementById('editLinkContainer');
        const linkInputContainer = document.getElementById('editLinkInputContainer');
        const linkInput = document.getElementById('editLink');
        const openBtn = document.getElementById('editLinkOpenBtn');
        this.currentEditingLink = link;

        // Mostra sempre il container con i button
        linkContainer.style.display = 'flex';
        linkInputContainer.style.display = 'none';
        linkInput.value = link || '';

        // "Vai sul sito" attivo solo se c'è un link; accanto si aggiunge o si modifica il link
        const modifyBtn = document.getElementById('editLinkModifyBtn');
        const hasLink = !!(link && link.trim());
        openBtn.disabled = !hasLink;
        openBtn.style.opacity = hasLink ? '1' : '0.45';
        openBtn.style.cursor = hasLink ? 'pointer' : 'not-allowed';
        // Con il link: "Vai sul sito" prende quasi tutta la riga, accanto solo la matita
        modifyBtn.textContent = hasLink ? '✏️' : '🔗 Aggiungi link';
        modifyBtn.title = hasLink ? 'Modifica link' : '';
        modifyBtn.style.flex = hasLink ? '0 0 44px' : '1';
        modifyBtn.style.padding = hasLink ? '0' : '';
        modifyBtn.style.display = this.canEditCurrentEvent === false ? 'none' : 'block';
    }

    // ===== Quota: vuota o 0 = Gratis, altrimenti l'importo in euro scritto dall'organizzatore =====
    formatFee(fee) {
        if (!fee) return 'Gratis';
        const decimals = Number.isInteger(Number(fee)) ? 0 : 2; // 12,50 € e non 12,5 €
        return `${Number(fee).toLocaleString('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: 2 })} €`;
    }

    setFeeInput(prefix, fee) {
        document.getElementById(`${prefix}Fee`).value = fee ? String(fee).replace('.', ',') : '';
    }

    // ===== Controllo dei campi prima di salvare (0.5.0) =====
    // Obbligatori sbagliati (nome, data): non si salva e si spiega cosa sistemare.
    // Facoltativi scritti ma sbagliati (link, quota, immagine, prima data): si chiede se salvare senza.
    // Ogni campo sbagliato diventa rosso e sotto compare cosa non va; sparisce appena lo si corregge.

    // Link: spazi all'inizio e alla fine tolti da soli; https:// aggiunto se manca. {value} oppure {error}
    checkLink(raw) {
        const text = String(raw || '').trim();
        if (!text) return { value: '' };
        if (/\s/.test(text)) return { error: 'c\'è uno spazio in mezzo. Un indirizzo si scrive tutto attaccato (es. https://www.sito.it)' };
        if (text.length > 500) return { error: 'è troppo lungo (al massimo 500 caratteri)' };
        const url = this.safeLink(text);
        if (!url) return { error: 'non è l\'indirizzo di un sito. Scrivilo così: https://www.sito.it' };
        const host = new URL(url).hostname;
        if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) {
            return { error: 'manca il nome del sito con il punto (es. www.sito.it)' };
        }
        if (url.length > 500) return { error: 'è troppo lungo (al massimo 500 caratteri)' };
        return { value: url };
    }

    // Quota: vuota = Gratis. Accetta "15", "15,50", "15.5", "15 €". {value} oppure {error}
    checkFee(raw) {
        const text = String(raw || '').replace('€', '').replace(',', '.').trim();
        if (!text) return { value: 0 };
        const value = Number(text);
        if (!/^\d+(\.\d{1,2})?$/.test(text) || !isFinite(value)) {
            return { error: 'scrivi solo un importo, es. 15 oppure 12,50 (vuota = Gratis)' };
        }
        if (value > 999) return { error: 'al massimo 999 €' };
        return { value: Math.round(value * 100) / 100 };
    }

    // problem: {id, anchor?, label, message, without?, show?}
    markFieldError(problem) {
        const input = document.getElementById(problem.id);
        if (!input) return;
        input.classList.add('field-error');
        const anchor = (problem.anchor && document.getElementById(problem.anchor)) || input;
        const msg = document.createElement('div');
        msg.className = 'field-error-msg';
        msg.dataset.for = problem.id;
        msg.textContent = `⚠️ ${problem.label}: ${problem.message}`;
        anchor.insertAdjacentElement('afterend', msg);
        const clear = () => {
            input.classList.remove('field-error');
            document.querySelectorAll(`.field-error-msg[data-for="${problem.id}"]`).forEach(el => el.remove());
            input.removeEventListener('input', clear);
        };
        input.addEventListener('input', clear);
    }

    clearFieldErrors() {
        document.querySelectorAll('.field-error-msg').forEach(el => el.remove());
        document.querySelectorAll('.field-error').forEach(el => el.classList.remove('field-error'));
    }

    // true = si può salvare (senza i campi facoltativi sbagliati); false = l'utente deve correggere
    async checkFormFields(required, optional, action) {
        this.clearFieldErrors();
        [...required, ...optional].forEach(problem => {
            if (problem.show) problem.show();
            this.markFieldError(problem);
        });
        const line = (problem) => `• ${problem.label}: ${problem.message}`;
        if (required.length) {
            let message = `⚠️ Prima di salvare sistema:\n${required.map(line).join('\n')}`;
            if (optional.length) message += `\n\nControlla anche:\n${optional.map(line).join('\n')}`;
            this.showErrorPopup(message);
            return false;
        }
        if (!optional.length) return true;
        const parts = optional.map(problem => `senza ${problem.without}`);
        const withoutText = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} e ${parts[parts.length - 1]}` : parts[0];
        const ok = await this.showConfirmDialog(
            `❓ ${optional.length > 1 ? 'Alcuni campi non vanno bene' : 'Un campo non va bene'}:\n${optional.map(line).join('\n')}\n\nVuoi ${action} ${withoutText}?`,
            optional.length > 1 ? 'Salva senza questi campi' : 'Salva senza questo campo', '#ff9800', '✏️ Correggo');
        if (ok) this.clearFieldErrors();
        return ok;
    }

    // Indirizzo di un'immagine scritto ma non caricato con ✅
    pendingImageUrlProblem(inputId, containerId, panelId, keepText) {
        const value = document.getElementById(inputId).value.trim();
        if (!value) return null;
        return {
            id: inputId, anchor: containerId, label: 'Immagine',
            message: 'hai scritto un indirizzo ma non hai premuto ✅ per caricarla',
            without: keepText,
            show: () => {
                document.getElementById(panelId).style.display = 'block';
                document.getElementById(containerId).style.display = 'flex';
            }
        };
    }

    setProposalCover(image) {
        const cover = document.getElementById('proposalCoverContainer');
        cover.style.backgroundImage = image ? `url("${image}")` : 'none';
        cover.style.minHeight = image ? '120px' : '';
    }

    closeProposalImagePanel() {
        document.getElementById('proposalImagePanel').style.display = 'none';
        document.getElementById('proposalImageUrlInputContainer').style.display = 'none';
    }

    // Link nel form "Evento senza data": come nel crea evento
    renderProposalLink(link) {
        this.currentProposalLink = link || '';
        const hasLink = !!this.currentProposalLink.trim();
        document.getElementById('proposalLinkContainer').style.display = 'flex';
        document.getElementById('proposalLinkInputContainer').style.display = 'none';
        document.getElementById('proposalLink').value = this.currentProposalLink;
        const openBtn = document.getElementById('proposalLinkOpenBtn');
        openBtn.disabled = !hasLink;
        openBtn.style.opacity = hasLink ? '1' : '0.45';
        openBtn.style.cursor = hasLink ? 'pointer' : 'not-allowed';
        const modifyBtn = document.getElementById('proposalLinkModifyBtn');
        modifyBtn.textContent = hasLink ? '✏️' : '🔗 Aggiungi link';
        modifyBtn.title = hasLink ? 'Modifica link' : '';
        modifyBtn.style.flex = hasLink ? '0 0 44px' : '1';
        modifyBtn.style.padding = hasLink ? '0' : '';
    }

    // Categoria (crea, modifica, proposta): il pulsante mostra la categoria scelta col suo colore
    // e lo sfondo del modal prende il colore della categoria
    updateCategoryDisplay(selectId) {
        const select = document.getElementById(selectId);
        if (!select) return;
        const checked = select.querySelector('input:checked');
        const current = select.querySelector('.category-select-current');
        if (!checked || !current) return;
        const option = checked.closest('.category-option');
        current.textContent = option.textContent.trim();
        current.style.background = option.style.background;
        current.style.color = option.style.color;
        const modal = select.closest('.modal');
        if (modal) this.applyCategoryTheme(modal.id, checked.dataset.color);
        // Campi della categoria (0.9.0)
        const prefix = { addCategorySelect: 'event', editCategorySelect: 'edit', proposalCategorySelect: 'proposal' }[selectId];
        if (prefix) this.renderExtraFields(prefix, checked.dataset.color);
    }

    // Sfondo del modal per categoria: sfumatura dal colore della categoria a una sua tonalità più scura
    // (abbastanza scura per il testo bianco). Senza categoria = viola dell'app
    applyCategoryTheme(modalId, color) {
        const themes = {
            'color-neutral': ['#667eea', '#764ba2'],
            'color-yellow': ['#fbc02d', '#f57f17'],
            'color-pink': ['#ec407a', '#ad1457'],
            'color-green': ['#66bb6a', '#2e7d32'],
            'color-blue': ['#42a5f5', '#1565c0'],
            'color-purple': ['#26a69a', '#00695c'], // Concerti (verde acqua)
            'color-teal': ['#b71c1c', '#7f0000'],   // Teatro (rosso sipario)
            'color-orange': ['#fb8c00', '#e64a19'],
            'color-trip': ['#3f51b5', '#1a237e']    // Viaggi (0.7.0)
        };
        const [from, to] = themes[color] || themes['color-neutral'];
        const content = document.querySelector(`#${modalId} .modal-content`);
        // !important: il CSS di .modal-content usa !important per il viola di base
        if (content) content.style.setProperty('background', `linear-gradient(135deg, ${from} 0%, ${to} 100%)`, 'important');
    }

    closeCategorySelects() {
        document.querySelectorAll('.category-select.open').forEach(select => select.classList.remove('open'));
    }

    // Pannello immagine della copertina (si apre con la matita): si chiude dopo ogni azione
    closeEditImagePanel() {
        document.getElementById('editImagePanel').style.display = 'none';
        document.getElementById('editImageUrlInputContainer').style.display = 'none';
    }

    closeAddImagePanel() {
        document.getElementById('addImagePanel').style.display = 'none';
        document.getElementById('eventImageUrlInputContainer').style.display = 'none';
    }

    async addNote(e) {
        e.preventDefault();
        if (this.addEventType === 'trip') return this.addTrip(); // il viaggio ha i suoi campi
        const title = document.getElementById('eventTitle').value.trim();
        const dateKey = document.getElementById('eventDate').value || (this.selectedDate ? this.getDateKey(this.selectedDate) : '');

        // Controllo di tutti i campi
        const required = [];
        const optional = [];
        if (!title) required.push({ id: 'eventTitle', label: 'Nome evento', message: 'è vuoto: scrivi come si chiama l\'evento' });
        if (!dateKey) required.push({ id: 'eventDate', label: 'Data', message: 'scegli il giorno dell\'evento' });
        else if (!this.isFutureDateKey(dateKey)) required.push({ id: 'eventDate', label: 'Data', message: 'gli eventi si creano da domani in poi' });
        const fee = this.checkFee(document.getElementById('eventFee').value);
        if (fee.error) optional.push({ id: 'eventFee', label: 'Quota', message: fee.error, without: 'quota (sarà Gratis)' });
        // Il link scritto e non confermato con ✅ vale lo stesso
        const linkTyping = document.getElementById('eventLinkInputContainer').style.display === 'flex';
        const link = this.checkLink(linkTyping ? document.getElementById('eventLink').value : this.currentEventLink);
        if (link.error) optional.push({
            id: 'eventLink', anchor: 'eventLinkInputContainer', label: 'Link', message: link.error, without: 'link',
            show: () => {
                document.getElementById('eventLinkContainer').style.display = 'none';
                document.getElementById('eventLinkInputContainer').style.display = 'flex';
            }
        });
        const pendingImage = this.pendingImageUrlProblem('eventImageUrl', 'eventImageUrlInputContainer', 'addImagePanel', 'l\'immagine di quell\'indirizzo');
        if (pendingImage) optional.push(pendingImage);
        const extra = this.readExtraFields('event', this.selectedColor, optional); // campi della categoria (0.9.0)
        if (!await this.checkFormFields(required, optional, 'creare l\'evento')) return;
        document.getElementById('eventImageUrl').value = '';

        // Genera un ID unico
        const id = 'evt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);

        // L'immagine va salvata prima dell'evento, così gli altri client la trovano già
        const imageVersion = this.eventImageData ? Date.now() : null;
        const imageSaved = this.eventImageData
            ? this.saveEventImage(id, this.eventImageData, imageVersion)
            : Promise.resolve();

        const event = {
            id: id,
            date: dateKey,
            title: title,
            time: document.getElementById('eventTime').value.trim(),
            location: document.getElementById('eventLocation').value.trim(),
            notes: document.getElementById('eventNotes').value.trim(),
            fee: fee.error ? 0 : fee.value,
            color: this.selectedColor,
            link: link.error ? '' : link.value,
            imageVersion: imageVersion,
            participants: { [this.userId]: true }, // chi crea l'evento partecipa (può togliersi con "Non posso più")
            creatorId: this.userId,
            createdAt: Date.now(),
            endAt: this.endAtFor(dateKey) // da quando è passato (pulizia giornaliera, 0.7.2)
        };
        if (Object.keys(extra).length) event.extra = extra;

        imageSaved
            .then(() => database.ref(`events/${id}`).set(event))
            .then(() => { this.recordStat('eventsCreated'); if (!this.calendarAdd(event, false, '✅ Evento aggiunto!')) this.showSuccessPopup('Evento aggiunto con successo!'); })
            .catch(error => {
                this.notifyWriteError('Creazione dell\'evento', error);
            });
        this.closeModal();
    }

    // Elimina l'evento con chat, letture chat e immagine, in un'unica scrittura
    deleteNote(eventId) {
        if (!eventId) return Promise.resolve();
        const { updates, extra } = this.buildRemovalUpdates(eventId, { trip: this.isTrip(this.events[eventId]) });
        const removed = this.events[eventId];
        const wasMine = !!(removed && removed.participants && removed.participants[this.userId]);
        return database.ref().update(updates).then(() => { this.removeOthersReads(extra); if (wasMine) this.calendarRemove(removed); }).catch(error => {
            this.notifyWriteError('Eliminazione dell\'evento', error);
        });
    }

    getDateKey(date) {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    previousMonth() {
        this.currentDate.setMonth(this.currentDate.getMonth() - 1);
        this.render();
    }

    nextMonth() {
        this.currentDate.setMonth(this.currentDate.getMonth() + 1);
        this.render();
    }

    today() {
        this.currentDate = new Date();
        this.render();
    }

    updateHeader() {
        const options = { year: 'numeric', month: 'long' };
        const monthYear = this.currentDate.toLocaleDateString('it-IT', options);
        document.getElementById('monthYear').textContent = monthYear.charAt(0).toUpperCase() + monthYear.slice(1);

        // Mostra/nascondi bottone "Mese Precedente" a seconda se siamo nel mese corrente
        const today = new Date();
        const isCurrentMonth = this.currentDate.getFullYear() === today.getFullYear() &&
                               this.currentDate.getMonth() === today.getMonth();

        const prevBtn = document.getElementById('prevBtn');
        prevBtn.style.display = isCurrentMonth ? 'none' : 'block';
    }

    // Rende sicuro un testo da inserire in HTML, sia come contenuto sia DENTRO un attributo:
    // si trasformano anche le virgolette (prima no: un link o un id con " poteva aggiungere attributi e codice)
    escapeHtml(text) {
        return String(text === undefined || text === null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // Link sicuro: solo http/https (aggiunge https:// se manca), altrimenti null
    safeLink(link) {
        if (!link) return null;
        const raw = /^https?:\/\//i.test(link) ? link : `https://${link}`;
        try {
            const url = new URL(raw);
            return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
        } catch (e) {
            return null;
        }
    }

    // Immagini: salvate a parte in eventImages/{eventId}.
    // Nell'evento resta solo imageVersion (timestamp), che cambia a ogni nuova immagine.
    // 0.7.1: ogni immagine si scarica una volta sola e resta salvata sul telefono (IndexedDB "bacheca-immagini",
    // chiave "id:imageVersion"); si riscarica solo se cambia (nuova imageVersion)
    getEventImage(event) {
        if (!event || !event.id) return Promise.resolve(null);
        if (!event.imageVersion) return Promise.resolve(null);

        const cacheKey = `${event.id}:${event.imageVersion}`;
        if (this.imageCache[cacheKey]) return Promise.resolve(this.imageCache[cacheKey]);

        return this.readStoredImage(cacheKey).then(stored => {
            if (stored) {
                this.imageCache[cacheKey] = stored;
                return stored;
            }
            return database.ref(`eventImages/${event.id}`).once('value').then(snapshot => {
                const image = snapshot.val();
                if (image) {
                    this.imageCache[cacheKey] = image;
                    this.storeImage(cacheKey, image);
                }
                return image;
            });
        }).catch(error => {
            console.error('Errore caricamento immagine:', error);
            return null;
        });
    }

    saveEventImage(eventId, image, imageVersion) {
        const ref = database.ref(`eventImages/${eventId}`);
        if (image) {
            this.imageCache[`${eventId}:${imageVersion}`] = image;
            this.storeImage(`${eventId}:${imageVersion}`, image);
            return ref.set(image);
        }
        return ref.remove();
    }

    // ===== 🖼️ Immagini salvate sul telefono (0.7.1) =====
    // Se il browser non ha IndexedDB (o è bloccato) si torna a scaricarle da Firebase come prima
    imageStore(mode, action) {
        if (!this.imageDbPromise) {
            this.imageDbPromise = new Promise(resolve => {
                try {
                    const request = indexedDB.open('bacheca-immagini', 1);
                    request.onupgradeneeded = () => request.result.createObjectStore('images');
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => resolve(null);
                    request.onblocked = () => resolve(null);
                } catch (e) {
                    resolve(null);
                }
            });
        }
        return this.imageDbPromise.then(db => new Promise(resolve => {
            if (!db) return resolve(null);
            try {
                const store = db.transaction('images', mode).objectStore('images');
                const request = action(store);
                if (!request) return resolve(null);
                request.onsuccess = () => resolve(request.result === undefined ? null : request.result);
                request.onerror = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        }));
    }

    readStoredImage(key) {
        return this.imageStore('readonly', store => store.get(key));
    }

    storeImage(key, image) {
        return this.imageStore('readwrite', store => store.put(image, key));
    }

    // Toglie dal telefono le immagini di eventi e proposte che non ci sono più (o di versioni vecchie)
    async pruneStoredImages() {
        const valid = new Set();
        [...Object.values(this.events || {}), ...Object.values(this.proposals || {})].forEach(item => {
            if (item && item.id && item.imageVersion) valid.add(`${item.id}:${item.imageVersion}`);
        });
        const keys = (await this.imageStore('readonly', store => (store.getAllKeys ? store.getAllKeys() : null))) || [];
        for (const key of keys) {
            if (!valid.has(key)) await this.imageStore('readwrite', store => store.delete(key));
        }
    }

    // Mostra la copertina nel modal di modifica, se l'evento aperto è ancora lo stesso
    showEditCover(note) {
        if (this.isTrip(note)) { // copertina fissa dei viaggi
            const coverContainer = document.getElementById('eventCoverContainer');
            coverContainer.style.backgroundImage = `url("${BacheaCalendar.TRIP_IMAGE}")`;
            coverContainer.style.backgroundAttachment = 'scroll';
            return;
        }
        this.getEventImage(note).then(image => {
            const current = this.getEditingEvent();
            if (!current || current.id !== note.id) return;

            const coverContainer = document.getElementById('eventCoverContainer');
            coverContainer.style.backgroundImage = image ? `url("${image}")` : 'none';
            coverContainer.style.backgroundAttachment = image ? 'scroll' : 'fixed';
        });
    }

    // Drag and Drop
    setupDragAndDrop(noteEl, dateKeyOrFn, eventId, dayObj) {
        // dateKeyOrFn: il giorno da cui si trascina, oppure una funzione che lo calcola (striscia dei viaggi)
        const sourceKey = () => (typeof dateKeyOrFn === 'function' ? dateKeyOrFn() : dateKeyOrFn);
        let isDragging = false;
        let dragStartX = 0;
        let dragStartY = 0;
        const dragThreshold = 10; // pixel per distinguere click da drag

        noteEl.addEventListener('mousedown', (e) => {
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            isDragging = false;
        });

        noteEl.addEventListener('mousemove', (e) => {
            if (e.buttons === 0) return; // Mouse non è premuto

            const moveX = Math.abs(e.clientX - dragStartX);
            const moveY = Math.abs(e.clientY - dragStartY);

            if ((moveX > dragThreshold || moveY > dragThreshold) && !isDragging) {
                isDragging = true;
                this.startDrag(noteEl, sourceKey(), eventId, dayObj);
            }
        });

        noteEl.addEventListener('mouseup', () => {
            isDragging = false;
        });

        noteEl.addEventListener('mouseleave', () => {
            isDragging = false;
        });

        // Touch (mobile): tieni premuto il post-it, poi trascinalo sul giorno.
        // Se il dito si muove prima della pressione lunga è uno scroll e non si trascina nulla.
        const longPressDelay = 400;
        let longPressTimer = null;
        let touchStartX = 0;
        let touchStartY = 0;

        // Niente menu contestuale o selezione del testo durante la pressione lunga
        noteEl.style.webkitTouchCallout = 'none';
        noteEl.style.webkitUserSelect = 'none';
        noteEl.style.userSelect = 'none';

        const cancelLongPress = () => {
            if (longPressTimer) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
            }
        };

        noteEl.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) return;
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            cancelLongPress();
            longPressTimer = setTimeout(() => {
                longPressTimer = null;
                if (navigator.vibrate) navigator.vibrate(30);
                this.startTouchDrag(noteEl, sourceKey(), eventId, touchStartX, touchStartY);
            }, longPressDelay);
        }, { passive: true });

        noteEl.addEventListener('touchmove', (e) => {
            if (!longPressTimer) return;
            const touch = e.touches[0];
            if (Math.abs(touch.clientX - touchStartX) > dragThreshold || Math.abs(touch.clientY - touchStartY) > dragThreshold) {
                cancelLongPress();
            }
        }, { passive: true });

        noteEl.addEventListener('touchend', cancelLongPress);
        noteEl.addEventListener('touchcancel', cancelLongPress);
        noteEl.addEventListener('contextmenu', (e) => {
            if (this.isTouchDragging) e.preventDefault();
        });
    }

    startTouchDrag(noteEl, sourceDateKey, eventId, startX, startY) {
        this.isTouchDragging = true;

        const dragGhost = noteEl.cloneNode(true);
        dragGhost.style.position = 'fixed';
        dragGhost.style.opacity = '0.8';
        dragGhost.style.pointerEvents = 'none';
        dragGhost.style.zIndex = '10000';
        dragGhost.style.width = noteEl.offsetWidth + 'px';
        dragGhost.style.transform = 'scale(1.1)';
        dragGhost.style.boxShadow = '0 6px 16px rgba(0, 0, 0, 0.3)';
        document.body.appendChild(dragGhost);

        const daysGrid = document.getElementById('daysGrid');
        const daysElements = Array.from(daysGrid.querySelectorAll('.day'));
        let lastX = startX;
        let lastY = startY;

        const findDayAt = (x, y) => {
            const el = document.elementFromPoint(x, y);
            return el ? el.closest('#daysGrid .day') : null;
        };

        const moveGhost = (x, y) => {
            // Il fantasma sta sopra il dito, così resta visibile
            dragGhost.style.left = (x - noteEl.offsetWidth / 2) + 'px';
            dragGhost.style.top = (y - 50) + 'px';
            daysElements.forEach(dayEl => dayEl.classList.remove('drag-over'));
            const dayEl = findDayAt(x, y);
            if (dayEl) dayEl.classList.add('drag-over');
        };
        moveGhost(startX, startY);

        const handleTouchMove = (e) => {
            e.preventDefault(); // Blocca lo scroll mentre si trascina
            const touch = e.touches[0];
            lastX = touch.clientX;
            lastY = touch.clientY;
            moveGhost(lastX, lastY);
        };

        const finish = (drop) => {
            document.removeEventListener('touchmove', handleTouchMove);
            document.removeEventListener('touchend', handleTouchEnd);
            document.removeEventListener('touchcancel', handleTouchCancel);
            dragGhost.remove();
            daysElements.forEach(dayEl => dayEl.classList.remove('drag-over'));
            this.isTouchDragging = false;

            // Il browser può generare un click alla fine del tocco: non deve aprire modal
            this.suppressNextClick = true;
            setTimeout(() => { this.suppressNextClick = false; }, 400);

            if (drop) {
                const targetDay = findDayAt(lastX, lastY);
                if (targetDay) this.dropEvent(targetDay, eventId, sourceDateKey);
            }
        };
        const handleTouchEnd = () => finish(true);
        const handleTouchCancel = () => finish(false);

        document.addEventListener('touchmove', handleTouchMove, { passive: false });
        document.addEventListener('touchend', handleTouchEnd);
        document.addEventListener('touchcancel', handleTouchCancel);
    }

    startDrag(noteEl, sourceDateKey, eventId, sourceDayObj) {
        // Crea un elemento fantasma per il trascinamento
        const dragGhost = noteEl.cloneNode(true);
        dragGhost.style.position = 'fixed';
        dragGhost.style.opacity = '0.7';
        dragGhost.style.pointerEvents = 'none';
        dragGhost.style.zIndex = '10000';
        document.body.appendChild(dragGhost);

        const daysGrid = document.getElementById('daysGrid');
        const daysElements = Array.from(daysGrid.querySelectorAll('.day'));

        const handleMouseMove = (e) => {
            dragGhost.style.left = (e.clientX - 30) + 'px';
            dragGhost.style.top = (e.clientY - 15) + 'px';

            // Evidenzia il giorno dove è il mouse
            daysElements.forEach(dayEl => {
                dayEl.classList.remove('drag-over');
            });

            const mouseOverDay = daysElements.find(dayEl => {
                const rect = dayEl.getBoundingClientRect();
                return e.clientX >= rect.left && e.clientX <= rect.right &&
                       e.clientY >= rect.top && e.clientY <= rect.bottom;
            });

            if (mouseOverDay) {
                mouseOverDay.classList.add('drag-over');
            }
        };

        const handleMouseUp = (e) => {
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
            dragGhost.remove();

            // Rimuovi evidenziazione
            daysElements.forEach(dayEl => {
                dayEl.classList.remove('drag-over');
            });

            // Trova il giorno dove è stato rilasciato
            const mouseOverDay = daysElements.find(dayEl => {
                const rect = dayEl.getBoundingClientRect();
                return e.clientX >= rect.left && e.clientX <= rect.right &&
                       e.clientY >= rect.top && e.clientY <= rect.bottom;
            });

            if (mouseOverDay) {
                this.dropEvent(mouseOverDay, eventId, sourceDateKey);
            }
        };

        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    }

    dropEvent(targetDayEl, eventId, sourceDateKey = null) {
        // Estrai la data dal giorno target (dall'ID del contenitore)
        const notesContainer = targetDayEl.querySelector('[id^="notes-"]');
        if (!notesContainer) return;

        const targetDateKey = notesContainer.id.replace('notes-', '');

        if (this.moveEvent(eventId, targetDateKey, sourceDateKey)) {
            this.showSuccessPopup(this.isTrip(this.events[eventId]) ? 'Viaggio spostato con successo!' : 'Evento spostato con successo!');
        }
    }

    // Sposta un evento in un altro giorno (drag & drop o campo Data del modal).
    // Cambia solo il campo date: chat, immagine e partecipanti restano collegati.
    // Un viaggio si sposta tutto: partenza e ritorno di quanti giorni si è trascinato (da qualsiasi suo giorno)
    moveEvent(eventId, targetDateKey, sourceDateKey = null) {
        this.trackFeature('drag_move');
        const event = this.events[eventId];
        const from = sourceDateKey || (event && event.date);
        if (!event || from === targetDateKey) {
            return false; // Evento sparito o stesso giorno
        }
        if (!this.canEditEvent(event)) {
            this.showErrorPopup('Solo chi ha proposto l\'evento può spostarlo');
            return false;
        }

        const trip = this.isTrip(event);
        const newStart = trip ? this.addDaysToKey(event.date, this.daysBetweenKeys(from, targetDateKey)) : targetDateKey;
        // Non puoi spostare su giorni passati o oggi
        if (!this.isFutureDateKey(newStart)) {
            this.showErrorPopup(trip ? 'La partenza del viaggio deve essere da domani in poi' : 'Non puoi spostare su giorni passati o di oggi');
            return false;
        }

        const fields = { date: newStart };
        if (trip) fields.endDate = this.addDaysToKey(newStart, this.daysBetweenKeys(event.date, event.endDate));
        this.updateEvent(eventId, fields);
        return true;
    }

    // Ordina eventi per orario
    sortByTime(events) {
        return events.sort((a, b) => {
            const tripOrder = (this.isTrip(b) ? 1 : 0) - (this.isTrip(a) ? 1 : 0); // i viaggi in cima al giorno
            if (tripOrder) return tripOrder;
            const timeA = this.extractHours(a.time);
            const timeB = this.extractHours(b.time);
            return timeA - timeB;
        });
    }

    // Estrae le ore in minuti da una stringa di tempo
    extractHours(timeStr) {
        if (!timeStr) return 1440; // Fine giornata se non specificato

        // Se contiene "Tutto il giorno" o simili, mettilo alla fine
        if (timeStr.toLowerCase().includes('giorno') ||
            timeStr.toLowerCase().includes('sera') ||
            timeStr.toLowerCase().includes('mattina')) {
            return 1440;
        }

        // Estrai il primo orario (HH:MM)
        const match = timeStr.match(/(\d{1,2}):(\d{2})/);
        if (match) {
            const hours = parseInt(match[1]);
            const minutes = parseInt(match[2]);
            return hours * 60 + minutes;
        }

        return 1440; // Default: fine giornata
    }

    // View Toggle
    setView(isList) {
        if (this.isListView !== isList) this.toggleView();
        this.updateViewChoice();
    }

    updateViewChoice() {
        document.querySelectorAll('.view-choice-btn').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.view === 'list') === !!this.isListView);
        });
    }

    closeMenu() {
        const menuDropdown = document.getElementById('menuDropdown');
        if (menuDropdown) menuDropdown.style.display = 'none';
    }

    toggleView() {
        this.isListView = !this.isListView;
        // Salva la preferenza nel localStorage
        localStorage.setItem('preferredView', this.isListView ? 'list' : 'calendar');
        this.render();
    }

    // ➕ della Lista (0.8.0): apre subito "Nuovo evento" con la data di domani, che si cambia nel modulo
    // (prima passava dalla finestra "Scegli il giorno" con giorno, mese e anno, tolta perché doppia)
    openNewEventFromList() {
        const tomorrow = new Date();
        tomorrow.setHours(0, 0, 0, 0);
        tomorrow.setDate(tomorrow.getDate() + 1);
        this.openModal(tomorrow);
    }

    renderList() {
        const eventsList = document.getElementById('eventsList');
        const allEvents = [];

        Object.values(this.events).forEach(event => {
            if (!event || !event.date) return;
            allEvents.push({
                ...event,
                dateKey: event.date,
                date: new Date(event.date)
            });
        });

        // Ordina per data, poi per orario
        allEvents.sort((a, b) => {
            const dateCompare = a.date - b.date;
            if (dateCompare !== 0) return dateCompare;
            // Se la data è uguale, ordina per orario
            return this.extractHours(a.time) - this.extractHours(b.time);
        });

        // Filtra: mostra solo eventi di oggi e futuri (nasconde eventi passati)
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayKey = this.getDateKey(today);
        // (qui date è un oggetto Date: per i viaggi si guarda l'evento originale)
        const futureEvents = allEvents.filter(event => event.date >= today || this.getEventEndKey(this.events[event.id]) >= todayKey);

        // Filtra per colore visibile
        const visibleEvents = futureEvents.filter(event => this.isEventVisible(this.events[event.id] || event));

        eventsList.innerHTML = '';

        // Il tasto "+" non è più in cima alla lista (0.7.2): è il pulsante tondo #addEventFab in basso a destra
        const fab = document.getElementById('addEventFab');
        if (fab) fab.onclick = () => this.openNewEventFromList();

        // Eventi da fissare, in cima alla lista
        const proposalsSection = document.createElement('div');
        proposalsSection.id = 'proposalsSection';
        proposalsSection.style.marginBottom = '8px';
        eventsList.appendChild(proposalsSection);
        this.renderProposals();

        if (visibleEvents.length === 0) {
            const emptyDiv = document.createElement('div');
            emptyDiv.className = 'empty-list';
            emptyDiv.textContent = this.countActiveFilters() ? 'Nessun evento con questi filtri 🔍' : 'Nessun evento programmato 📭';
            if (this.countActiveFilters()) {
                const resetBtn = document.createElement('button');
                resetBtn.type = 'button';
                resetBtn.className = 'empty-list-reset';
                resetBtn.textContent = 'Azzera i filtri';
                resetBtn.addEventListener('click', () => this.resetFilters());
                emptyDiv.appendChild(resetBtn);
            }
            eventsList.appendChild(emptyDiv);
            return;
        }
        visibleEvents.forEach(event => {
            const dateStr = event.date.toLocaleDateString('it-IT', {
                weekday: 'long',
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            });

            const eventEl = document.createElement('div');
            eventEl.className = `event-item ${event.color}`;
            const isTripItem = this.isTrip(this.events[event.id]); // (qui date è un oggetto Date)

            const participantIds = this.getParticipantIds(event);
            this.ensureUserNames(participantIds);
            const participantsHtml = participantIds.length > 0
                ? `<div class="event-participants">👥 ${participantIds.map(p => this.escapeHtml(this.getParticipantName(p))).join(', ')}</div>`
                : '';

            eventEl.setAttribute('data-event-id', event.id);
            eventEl.style.position = 'relative';
            eventEl.innerHTML = `
                <div class="event-cover" style="position: relative; background-size: cover; background-position: center;">
                    <div style="position: relative; z-index: 10; padding: 16px; background: rgba(255, 255, 255, 0.95);">
                        <div class="event-date">${isTripItem ? `✈️ ${this.escapeHtml(this.formatTripRange(this.events[event.id]))}` : dateStr.charAt(0).toUpperCase() + dateStr.slice(1)}</div>
                        <div class="event-title">${this.escapeHtml(event.title)}</div>
                        ${isTripItem ? `
                        ${this.formatTripPlaces(event) ? `<div class="event-location">📍 ${this.escapeHtml(this.formatTripPlaces(event))}</div>` : ''}
                        <div class="event-location">💶 Budget: ${this.formatCost(event.cost)}${event.cost ? ' a persona' : ''}</div>
                        <div class="event-location">👥 ${event.maxParticipants ? `${participantIds.length} su ${event.maxParticipants} posti` : 'Aperto a chiunque'}</div>
                        ${event.notes ? `<div class="event-notes">🎒 ${this.escapeHtml(event.notes).replace(/\n/g, '<br>')}</div>` : ''}` : `
                        ${event.time ? `<div class="event-time">🕐 ${this.escapeHtml(event.time)}</div>` : ''}
                        ${event.location ? `<div class="event-location">📍 ${this.escapeHtml(event.location)}</div>` : ''}
                        <div class="event-location">💶 ${this.formatFee(event.fee)}</div>
                        ${(() => { const lines = this.getExtraLines(this.events[event.id] || event, { listOnly: true }); return lines.length ? `<div class="event-location event-extra">${this.escapeHtml(lines.join(' · '))}</div>` : ''; })()}
                        ${event.notes ? `<div class="event-notes">${this.escapeHtml(event.notes).replace(/\n/g, '<br>')}</div>` : ''}`}
                        ${participantsHtml}
                    </div>
                    <span class="list-event-badge" style="position: absolute; top: 10px; right: 10px; background: #f44336; color: white; border-radius: 50%; width: 24px; height: 24px; display: none; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: bold; z-index: 11;"></span>
                </div>
            `;

            // Copertina caricata a parte (da eventImages); i viaggi hanno quella fissa dell'aereo
            if (isTripItem || event.imageVersion) {
                (isTripItem ? Promise.resolve(BacheaCalendar.TRIP_IMAGE) : this.getEventImage(event)).then(image => {
                    if (!image) return;
                    const cover = eventEl.querySelector('.event-cover');
                    cover.style.backgroundImage = `url("${image}")`;
                    const decoration = document.createElement('div');
                    decoration.style.cssText = 'position: absolute; top: 0; right: 0; width: 100%; height: 100%; background-size: cover; background-position: center; clip-path: polygon(15% 0%, 100% 0%, 100% 100%, 0% 100%, 15% 75%, 0% 50%, 15% 25%); z-index: 1;';
                    decoration.style.backgroundImage = `url("${image}")`;
                    cover.appendChild(decoration);
                });
            }

            eventEl.addEventListener('click', () => {
                this.openEditModal(event.id);
            });

            eventsList.appendChild(eventEl);

            // Aggiorna il badge dei messaggi non letti
            this.updateListEventBadge(eventEl, event.id);
        });
    }

    // Settings
    openSettings() {
        document.getElementById('settingsModal').classList.add('active');
        this.updateViewChoice();
        // Aggiorna lo stato dei checkbox
        document.querySelectorAll('.color-filter').forEach(checkbox => {
            const color = checkbox.dataset.color;
            checkbox.checked = this.visibleColors[color] !== false;
        });
    }

    closeSettings() {
        document.getElementById('settingsModal').classList.remove('active');
    }

    // 📖 Modo d'uso: la guida (testi/info)
    openGuide() {
        this.trackFeature('manual_open');
        document.getElementById('infoHeader').textContent = '📖 Modo d\'uso';
        const body = document.getElementById('infoBody');
        body.textContent = 'Caricamento…';
        document.getElementById('infoModal').classList.add('active');
        fetch('./testi/info', { cache: 'no-store' })
            .then(response => response.text())
            .then(content => this.renderGuideSections(body, content))
            .catch(() => { body.textContent = 'Errore nel caricamento della guida.'; });
    }

    // La guida è divisa in sezioni: ogni riga che inizia senza spazi è il titolo di una sezione,
    // le righe rientrate sotto sono il suo testo. Ogni sezione ha la freccetta (tutte chiuse);
    // la prima riga del file ("🎯 Come usare la Bacheca") resta come introduzione
    renderGuideSections(body, content) {
        const lines = content.replace(/\r/g, '').split('\n');
        const sections = [];
        let intro = '';
        lines.forEach(line => {
            if (!line.trim()) {
                if (sections.length) sections[sections.length - 1].lines.push('');
                return;
            }
            if (!/^\s/.test(line)) {
                if (!intro && !sections.length) intro = line.trim();
                else sections.push({ title: line.trim(), lines: [] });
                return;
            }
            if (sections.length) sections[sections.length - 1].lines.push(line.replace(/^ {3}/, '')); // toglie il primo rientro
        });
        body.innerHTML = '';
        if (intro) {
            const introEl = document.createElement('div');
            introEl.style.cssText = 'font-weight: 600; margin-bottom: 4px;';
            introEl.textContent = `${intro} (tocca una sezione per aprirla)`;
            body.appendChild(introEl);
        }
        this.renderAccordion(body, sections.map(section => ({ title: section.title, text: section.lines.join('\n').trim(), open: false })));
    }

    // Elenco di sezioni con la freccetta ▸/▾ (Modo d'uso e Info): aprendone una, le altre si chiudono
    // Testi di News e Modo d'uso (0.9.1): nei file le righe sono spezzate a mano (~70 caratteri) e sul telefono
    // venivano spezzate di nuovo, con righe corte e frastagliate. Qui le righe che continuano un punto elenco
    // (stesso rientro del testo dopo "•" o "-") vengono riunite e il telefono va a capo da solo; i punti elenco
    // hanno il rientro "appeso" (le righe successive partono sotto al testo, non sotto al pallino)
    renderFlowText(text) {
        const box = document.createElement('div');
        box.className = 'flow-text';
        const lines = [];
        let open = null; // ultimo punto elenco a cui si possono attaccare le righe che seguono
        String(text || '').split(/\r?\n/).forEach(raw => {
            const indent = raw.length - raw.trimStart().length;
            const trimmed = raw.trim();
            if (!trimmed) { lines.push(null); open = null; return; }
            const bullet = /^([•\-–])\s+/.exec(trimmed);
            if (!bullet && open && indent === open.textStart) {
                open.text += ' ' + trimmed; // continua la riga di sopra
                return;
            }
            const line = bullet
                ? { indent, textStart: indent + bullet[0].length, marker: bullet[1], text: trimmed.slice(bullet[0].length) }
                : { indent, textStart: indent, marker: '', text: trimmed };
            lines.push(line);
            open = bullet ? line : null;
        });
        lines.forEach(line => {
            const row = document.createElement('div');
            if (!line) {
                row.className = 'flow-gap';
            } else {
                row.className = line.marker ? 'flow-line flow-bullet' : 'flow-line';
                row.style.paddingLeft = `${line.textStart * 0.42}em`;
                if (line.marker) {
                    row.style.paddingLeft = `calc(${line.indent * 0.42}em + 0.9em)`; // il pallino sta nel rientro
                    row.style.textIndent = '-0.9em';
                    const mark = document.createElement('span');
                    mark.className = 'flow-mark';
                    mark.textContent = line.marker;
                    row.appendChild(mark);
                    row.appendChild(document.createTextNode(line.text));
                } else {
                    row.textContent = line.text;
                }
            }
            box.appendChild(row);
        });
        return box;
    }

    renderAccordion(body, items) {
        items.forEach(item => {
            const details = document.createElement('details');
            details.className = item.className ? `release-old ${item.className}` : 'release-old';
            details.open = !!item.open;
            const summary = document.createElement('summary');
            summary.textContent = item.title;
            const content = this.renderFlowText(item.text);
            details.appendChild(summary);
            details.appendChild(content);
            details.addEventListener('toggle', () => {
                if (!details.open) return;
                body.querySelectorAll('details.release-old').forEach(other => {
                    if (other !== details) other.open = false;
                });
            });
            body.appendChild(details);
        });
    }

    // 📰 News: cosa c'è di nuovo nell'ultima versione, e le due precedenti da aprire con la freccetta.
    // L'elenco delle versioni è in rilasci/elenco (dalla più nuova), il testo in rilasci/<versione>
    async openInfo() {
        this.trackFeature('news_open');
        this.markNewsSeen(); // aperte le News: il segnale su ⚙️ e su 📰 News sparisce
        document.getElementById('infoHeader').textContent = '📰 News';
        const body = document.getElementById('infoBody');
        body.textContent = 'Caricamento…';
        document.getElementById('infoModal').classList.add('active');
        const get = (path) => fetch(path, { cache: 'no-store' }).then(r => {
            if (!r.ok) throw new Error(r.status);
            return r.text();
        });
        try {
            const current = (await get('./versione')).trim();
            const all = (await get('./rilasci/elenco')).split('\n').map(v => v.trim()).filter(Boolean);
            const index = all.indexOf(current);
            const versions = (index >= 0 ? all.slice(index) : [current, ...all]).slice(0, 3);
            const texts = await Promise.all(versions.map(v => get(`./rilasci/${v}`).catch(() => `🆕 Versione ${v}\n\nNessuna descrizione.`)));
            body.innerHTML = '';
            // Tre versioni con la freccetta: l'ultima aperta, le altre chiuse; aprendone una le altre si chiudono
            this.renderAccordion(body, texts.map((text, i) => ({
                title: i === 0 ? `🆕 Versione ${versions[i]}` : `Versione ${versions[i]}`,
                text: text.trim().split(/\r?\n/).slice(1).join('\n').trim(), // senza la riga del titolo
                open: i === 0,
                className: i === 0 ? 'release-latest' : ''
            })));
        } catch (e) {
            body.textContent = 'Errore nel caricamento delle novità.';
        }
    }

    closeInfo() {
        document.getElementById('infoModal').classList.remove('active');
    }

    // 🔴 Segnale delle novità (0.9.1): dopo un aggiornamento NON si apre niente da solo (non deve interrompere):
    // sulla rotellina ⚙️ compare un pallino rosso con "1" e nel menu la voce 📰 News è colorata con "NUOVO".
    // Aprendo le News (markNewsSeen) tutto torna normale fino alla versione dopo. Una volta per versione e per
    // dispositivo (localStorage bacheca_news_seen). Anche la prima volta in assoluto sul dispositivo (chi aveva già
    // la Bacheca prima non ha ancora la chiave); non per chi si è appena registrato (ha la guida)
    async showNewsIfUpdated() {
        try {
            const version = (await fetch('./versione', { cache: 'no-store' }).then(r => r.text())).trim();
            if (!/^\d+\.\d+\.\d+$/.test(version)) return;
            this.currentVersion = version;
            if (this.newsAlreadySeen) localStorage.setItem('bacheca_news_seen', version);
            const unseen = localStorage.getItem('bacheca_news_seen') !== version;
            this.setNewsBadge(unseen);
            if (unseen) this.trackFeature('news_alert');
        } catch (e) { /* niente segnale: le novità restano in ⚙️ → 📰 News */ }
    }

    setNewsBadge(on) {
        const menuBtn = document.getElementById('menuBtn');
        const newsBtn = document.getElementById('newsBtn');
        if (menuBtn) {
            menuBtn.classList.toggle('has-news', on);
            menuBtn.setAttribute('aria-label', on ? 'Menu: ci sono novità' : 'Menu');
        }
        if (newsBtn) newsBtn.classList.toggle('news-new', on);
    }

    markNewsSeen() {
        if (this.currentVersion) localStorage.setItem('bacheca_news_seen', this.currentVersion);
        this.setNewsBadge(false);
    }

    openUserProfile() {
        this.trackFeature('profile_open');
        // Chiudi il menu dropdown
        const menuDropdown = document.getElementById('menuDropdown');
        if (menuDropdown) menuDropdown.style.display = 'none';

        // Popola le informazioni nel modal
        document.getElementById('userProfileName').textContent = this.userName || 'Non impostato';
        document.getElementById('userProfileUsername').textContent = this.username || '';

        // Mostra il modal
        const modal = document.getElementById('userProfileModal');
        if (modal) {
            modal.style.display = 'flex';
        }
    }

    closeUserProfile() {
        const modal = document.getElementById('userProfileModal');
        if (modal) {
            modal.style.display = 'none';
        }
    }

    // ===== Eventi: events/{id} = {id, date, title, time, location, notes, color, link, imageVersion,
    //                            participants/{uid}: true, creatorId, createdAt}
    // Ogni modifica scrive solo i campi del suo evento (update), mai tutto il nodo events:
    // due persone che modificano eventi diversi, o si iscrivono insieme, non si sovrascrivono.
    // this.events arriva dal listener; this.notes è l'indice per giorno usato per disegnare.

    loadEvents() {
        return new Promise(resolve => {
            let firstLoad = true;
            this.eventsListener = (snapshot) => {
                this.events = snapshot.val() || {};
                this.rebuildNotesIndex();
                this.syncChatListeners(); // iscrizioni cambiate: chat da ascoltare o da lasciare
                this.scheduleNotificationCheck();

                if (firstLoad) {
                    firstLoad = false;
                    resolve(); // Il primo disegno lo fa init()
                    return;
                }

                // Se il modal è aperto, verifica se l'evento è stato eliminato o modificato
                if (this.editingNote) {
                    const event = this.getEditingEvent();
                    if (!event) {
                        this.showEventDeletedDialog();
                    } else {
                        this.editingNote.dateKey = event.date;
                        this.updateEditModalContent();
                    }
                }

                this.render();
            };

            database.ref('events').on('value', this.eventsListener, (error) => {
                console.error('Errore lettura eventi:', error);
                this.showErrorPopup('Non riesco a leggere gli eventi. Ricarica la pagina.');
                resolve();
            });

            // Chat (0.7.1): non più un listener su TUTTE le chat. Si ascoltano solo le proprie e solo
            // i messaggi non letti (syncChatListeners, chiamato quando cambiano eventi, proposte o letture)
        });
    }

    // Messaggi già letti: chatReadStatus/{uid}/{id evento o proposta} = {lastReadTimestamp}.
    // Un solo listener sul proprio nodo: niente letture di rete per i badge
    loadReadStatus() {
        return new Promise(resolve => {
            let firstLoad = true;
            database.ref(`chatReadStatus/${this.userId}`).on('value', (snapshot) => {
                this.readStatus = snapshot.val() || {};
                if (firstLoad) {
                    firstLoad = false;
                    this.readStatusLoaded = true;
                    this.syncChatListeners(); // ora si sa da dove partire: solo i messaggi dopo l'ultima lettura
                    resolve();
                    return;
                }
                this.updateAllBadges();
            }, (error) => {
                console.error('Errore lettura messaggi letti:', error);
                this.readStatusLoaded = true;
                this.syncChatListeners();
                resolve();
            });
        });
    }

    getLastRead(chatId) {
        const status = this.readStatus[chatId];
        return (status && status.lastReadTimestamp) || 0;
    }

    // ===== Notifiche (livello 1: campanella nell'app; livello 2: notifiche del telefono) =====
    // Le novità si calcolano confrontando lo stato attuale di eventi e proposte con l'ultimo visto,
    // salvato su questo dispositivo (localStorage, per utente). Così all'apertura compaiono anche le
    // novità successe mentre l'app era chiusa. Niente letture o scritture in più su Firebase.
    // Le notifiche del telefono partono solo con l'app aperta o in background (niente push ad app chiusa).

    notificationKey(name) {
        return `bacheca_${name}_${this.userId}`;
    }

    readLocal(name, fallback) {
        try {
            const value = localStorage.getItem(this.notificationKey(name));
            return value ? JSON.parse(value) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    writeLocal(name, value) {
        try {
            localStorage.setItem(this.notificationKey(name), JSON.stringify(value));
        } catch (e) {
            // Spazio pieno o storage non disponibile: le notifiche restano solo per questa sessione
        }
    }

    getNotificationPrefs() {
        return Object.assign({
            newEvents: true,     // nuovo evento o nuova proposta di altri
            joins: true,         // qualcuno si iscrive a un mio evento
            changes: true,       // un evento a cui partecipo è spostato, modificato o annullato
            proposals: true,     // novità nelle proposte che ho creato o votato
            chat: true,          // nuovi messaggi nelle mie chat (solo notifica del telefono: in app ci sono i badge)
            phone: false         // notifiche del telefono attive
        }, this.readLocal('notificationPrefs', {}));
    }

    setNotificationPref(name, value) {
        const prefs = this.getNotificationPrefs();
        prefs[name] = value;
        this.writeLocal('notificationPrefs', prefs);
    }

    // Fotografia compatta di ciò che serve per capire cosa è cambiato
    buildNotificationSnapshot() {
        const events = {};
        Object.values(this.events).forEach(event => {
            if (!event || !event.id) return;
            events[event.id] = {
                t: event.title || '', d: event.date || '', h: event.time || '', l: event.location || '',
                e: this.isTrip(event) ? event.endDate : '', c: event.creatorId || '', p: this.getParticipantIds(event)
            };
        });
        const proposals = {};
        Object.values(this.proposals || {}).forEach(proposal => {
            if (!proposal || !proposal.id) return;
            proposals[proposal.id] = {
                t: proposal.title || '', c: proposal.creatorId || '',
                o: Object.keys(proposal.dateOptions || {}),
                v: this.hasVotedProposal(proposal)
            };
        });
        return { events, proposals };
    }

    // Chiamato dai listener di eventi e proposte: aspetta che si calmino e poi confronta
    scheduleNotificationCheck() {
        if (!this.proposalsLoaded) return;
        clearTimeout(this.notificationTimer);
        this.notificationTimer = setTimeout(() => this.checkNotifications(), 400);
    }

    checkNotifications() {
        const previous = this.readLocal('notificationSnapshot', null);
        const current = this.buildNotificationSnapshot();
        this.writeLocal('notificationSnapshot', current);
        if (!previous) {
            this.renderNotificationBell(); // Prima volta su questo dispositivo: nessuna notifica arretrata
            return;
        }

        const prefs = this.getNotificationPrefs();
        const me = this.userId;
        const today = this.getDateKey(new Date());
        const found = [];
        const add = (type, item) => { if (prefs[type]) found.push(Object.assign({ type }, item)); };

        // --- Eventi ---
        Object.entries(current.events).forEach(([id, now]) => {
            const before = previous.events[id];
            if (!before) {
                const fromProposal = previous.proposals[id];
                if (fromProposal) {
                    // Proposta fissata: interessa chi l'ha votata o creata
                    if ((fromProposal.v || fromProposal.c === me) && now.c !== me) {
                        add('proposals', { eventId: id, title: `📅 Data fissata: ${now.t}`, body: `${this.formatDateKey(now.d)}${now.h ? ' · ' + now.h : ''}` });
                    }
                } else if (now.c !== me && now.d >= today) {
                    add('newEvents', { eventId: id, title: now.e ? `✈️ Nuovo viaggio: ${now.t}` : `🆕 Nuovo evento: ${now.t}`, body: `${now.e ? this.formatTripRange({ date: now.d, endDate: now.e }) : this.formatDateKey(now.d)}${now.l ? ' · ' + now.l : ''} · da ${this.getParticipantName(now.c)}` });
                }
                return;
            }
            // Iscrizioni ai miei eventi
            if (now.c === me) {
                now.p.filter(uid => uid !== me && !before.p.includes(uid)).forEach(uid => {
                    add('joins', { eventId: id, title: `🙋 ${this.getParticipantName(uid)} partecipa`, body: now.t });
                });
                return;
            }
            // Modifiche agli eventi a cui partecipo (le fa solo il creatore)
            if (now.p.includes(me)) {
                if (now.d !== before.d || (now.e || '') !== (before.e || '')) {
                    add('changes', { eventId: id, title: `📅 ${now.e ? 'Viaggio' : 'Evento'} spostato: ${now.t}`, body: now.e ? this.formatTripRange({ date: now.d, endDate: now.e }) : `Ora è ${this.formatDateKey(now.d)}${now.h ? ' · ' + now.h : ''}` });
                } else if (now.h !== before.h || now.l !== before.l || now.t !== before.t) {
                    const what = [now.t !== before.t && 'nome', now.h !== before.h && 'ora', now.l !== before.l && 'luogo'].filter(Boolean).join(', ');
                    add('changes', { eventId: id, title: `✏️ Evento modificato: ${now.t}`, body: `Cambiato: ${what}` });
                }
            }
        });
        Object.entries(previous.events).forEach(([id, before]) => {
            // Annullato: ero iscritto, non l'ho eliminato io, e non è la pulizia dei mesi passati
            if (!current.events[id] && before.p.includes(me) && before.c !== me && before.d >= today) {
                add('changes', { title: `❌ Evento annullato: ${before.t}`, body: this.formatDateKey(before.d) });
            }
        });

        // --- Proposte ---
        Object.entries(current.proposals).forEach(([id, now]) => {
            const before = previous.proposals[id];
            if (!before) {
                if (now.c !== me) add('newEvents', { proposalId: id, title: `🗳️ Nuova proposta: ${now.t}`, body: `da ${this.getParticipantName(now.c)}: vota le date` });
                return;
            }
            if (now.v || now.c === me) {
                const proposal = this.proposals[id];
                now.o.filter(key => !before.o.includes(key)).forEach(key => {
                    const option = proposal && proposal.dateOptions && proposal.dateOptions[key];
                    if (option && (option.addedById === me || (!option.addedById && option.addedBy === this.userName))) return;
                    add('proposals', { proposalId: id, title: `🗳️ Nuova data per ${now.t}`, body: this.formatProposalOption(key) });
                });
            }
        });
        Object.entries(previous.proposals).forEach(([id, before]) => {
            if (!current.proposals[id] && !current.events[id] && (before.v) && before.c !== me) {
                add('proposals', { title: `❌ Proposta eliminata: ${before.t}`, body: '' });
            }
        });

        if (found.length > 0) this.addNotifications(found);
        this.renderNotificationBell();
    }

    addNotifications(items) {
        const list = this.readLocal('notifications', []);
        const now = Date.now();
        items.forEach((item, index) => {
            list.unshift(Object.assign({ id: `${now}_${index}`, at: now, read: false }, item));
            this.showPhoneNotification(item.title, item.body, item);
        });
        this.writeLocal('notifications', list.slice(0, 50)); // Si tengono le ultime 50
    }

    // ===== 💬 Chat leggere (0.7.1) =====
    // Prima all'apertura si scaricavano i messaggi di TUTTE le chat. Ora si ascoltano solo le chat che ti riguardano
    // (eventi a cui partecipi, proposte che hai votato o creato) e di ognuna solo i messaggi dopo la tua ultima
    // lettura (orderByChild('timestamp').startAt: con ".indexOn": ["timestamp"] nelle regole il filtro lo fa Firebase).
    // La chat aperta nell'evento o nella proposta scarica i suoi messaggi a parte, come prima.
    syncChatListeners() {
        if (!this.readStatusLoaded || !this.userId || typeof database === 'undefined' || !database) return;
        this.chatListeners = this.chatListeners || {};
        const wanted = new Set();
        Object.values(this.events || {}).forEach(event => {
            if (event && event.id && this.getParticipantIds(event).includes(this.userId)) wanted.add(event.id);
        });
        Object.values(this.proposals || {}).forEach(proposal => {
            if (proposal && proposal.id && (this.hasVotedProposal(proposal) || this.isProposalCreator(proposal))) wanted.add(proposal.id);
        });
        // Chat che non ti riguardano più (ti sei tolto, evento cancellato): si smette di ascoltarle
        Object.keys(this.chatListeners).forEach(chatId => {
            if (wanted.has(chatId)) return;
            const listener = this.chatListeners[chatId];
            listener.query.off('value', listener.callback);
            delete this.chatListeners[chatId];
            delete this.chatMessages[chatId];
        });
        wanted.forEach(chatId => {
            if (this.chatListeners[chatId]) return;
            const query = database.ref(`eventChats/${chatId}/messages`).orderByChild('timestamp').startAt(this.getLastRead(chatId) + 1);
            let firstLoad = true;
            const callback = (snapshot) => {
                const before = (this.chatMessages[chatId] && this.chatMessages[chatId].messages) || {};
                const messages = snapshot.val() || {};
                this.chatMessages[chatId] = { messages };
                if (!firstLoad) this.notifyNewChatMessages(chatId, before, messages);
                firstLoad = false;
                this.updateAllBadges();
            };
            query.on('value', callback, (error) => console.error('Errore lettura chat:', error));
            this.chatListeners[chatId] = { query, callback };
        });
    }

    // Chat: notifica del telefono per i messaggi nuovi delle mie chat (in app bastano i badge)
    notifyNewChatMessages(chatId, before, messages) {
        if (!this.getNotificationPrefs().chat) return;
        const event = this.events[chatId];
        const proposal = this.proposals && this.proposals[chatId];
        if (!event && !proposal) return;
        Object.entries(messages).forEach(([messageId, message]) => {
            if (before[messageId] || !message || message.deviceId === this.userId) return;
            const where = event ? event.title : proposal.title;
            this.showPhoneNotification(`💬 ${message.name} · ${where}`, message.text, event ? { eventId: chatId } : { proposalId: chatId }, `chat-${chatId}`);
        });
    }

    // Notifica del sistema, solo se attivata e solo se l'app non è in primo piano
    showPhoneNotification(title, body, target = {}, tag) {
        if (!this.getNotificationPrefs().phone || !('Notification' in window) || Notification.permission !== 'granted') return;
        if (document.visibilityState === 'visible') return;
        const options = {
            body: body || '',
            icon: 'icons/icon-192.png?v=2',
            badge: 'icons/icon-192.png?v=2',
            tag: tag || undefined,
            data: { eventId: target.eventId || null, proposalId: target.proposalId || null }
        };
        // Su Android le notifiche si mostrano solo tramite il service worker
        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
            navigator.serviceWorker.ready
                .then(registration => registration.showNotification(title, options))
                .catch(() => { try { new Notification(title, options); } catch (e) { /* non supportate */ } });
        } else {
            try { new Notification(title, options); } catch (e) { /* non supportate */ }
        }
    }

    async enablePhoneNotifications() {
        if (!('Notification' in window)) {
            const iOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
            this.showErrorPopup(iOS
                ? 'Su iPhone le notifiche funzionano solo con l\'app installata: Safari → Condividi → Aggiungi alla schermata Home, poi apri l\'app da lì.'
                : 'Questo browser non supporta le notifiche.');
            return false;
        }
        const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (permission !== 'granted') {
            this.showErrorPopup('Notifiche bloccate: abilitale dalle impostazioni del browser per questo sito.');
            this.setNotificationPref('phone', false);
            return false;
        }
        this.setNotificationPref('phone', true);
        this.trackFeature('phone_notifications');
        return true;
    }

    // Numero sulla campanella: notifiche non lette + chat con messaggi non letti
    getUnreadChats() {
        const chats = [];
        Object.values(this.events).forEach(event => {
            if (event && this.getParticipantIds(event).includes(this.userId)) {
                const count = this.countUnreadMessages(event.id);
                if (count > 0) chats.push({ eventId: event.id, title: event.title, count });
            }
        });
        Object.values(this.proposals || {}).forEach(proposal => {
            if (proposal && proposal.id && (this.hasVotedProposal(proposal) || this.isProposalCreator(proposal))) {
                const count = this.countUnreadMessages(proposal.id);
                if (count > 0) chats.push({ proposalId: proposal.id, title: proposal.title, count });
            }
        });
        return chats;
    }

    renderNotificationBell() {
        const badge = document.getElementById('notificationBadge');
        if (!badge || !this.userId) return;
        const unread = this.readLocal('notifications', []).filter(n => !n.read).length + this.getUnreadChats().length;
        badge.textContent = unread > 99 ? '99+' : String(unread);
        badge.style.display = unread > 0 ? 'flex' : 'none';
        const modal = document.getElementById('notificationsModal');
        if (modal && modal.style.display === 'flex') this.renderNotificationsPanel();
    }

    // ===== 🏷️ Campi della categoria (0.9.0) =====
    // Ogni categoria ha qualche campo in più (escursioni: dislivello, lunghezza…), tutti facoltativi.
    // Senza categoria non ce ne sono; i viaggi hanno i loro campi e non li usano.
    // Si salvano in un unico gruppo `extra` dell'evento o della proposta ({chiave: testo o numero}): le regole
    // controllano solo nome e lunghezza, così aggiungere un campo qui non richiede di cambiarle.
    // L'elenco dei campi è BacheaCalendar.EXTRA_FIELDS (in fondo al file)
    getExtraDefs(color) {
        if (!color || color === 'color-trip') return [];
        return BacheaCalendar.EXTRA_FIELDS[color] || [];
    }

    // Un valore come si legge: "650 m", "12,5 km", "Media"
    formatExtraValue(def, value) {
        if (value === undefined || value === null || value === '') return '';
        if (def.type === 'number') {
            const n = Number(value);
            const text = Number.isInteger(n) ? n.toLocaleString('it-IT') : n.toLocaleString('it-IT', { maximumFractionDigits: 1 });
            return def.format ? def.format(text, n) : `${text}${def.unit ? ' ' + def.unit : ''}`;
        }
        return String(value);
    }

    // Righe da mostrare: tutte (dettaglio) o solo quelle marcate list (vista Lista)
    getExtraLines(item, { listOnly = false } = {}) {
        const extra = (item && item.extra) || {};
        return this.getExtraDefs(item && item.color)
            .filter(def => (!listOnly || def.list) && extra[def.key] !== undefined && extra[def.key] !== '')
            .map(def => listOnly ? `${def.icon} ${this.formatExtraValue(def, extra[def.key])}` : `${def.icon} ${def.label}: ${this.formatExtraValue(def, extra[def.key])}`);
    }

    // Quando si apre un modulo: i valori da cui partire (quelli salvati o niente)
    // Senza values (evento o proposta nuovi) il riquadro parte aperto; con values (un evento o una proposta
    // che esistono già, anche senza dettagli) parte aperto solo se c'è qualcosa di compilato
    resetExtraFields(prefix, values) {
        this.extraDraft = this.extraDraft || {};
        this.extraDraft[prefix] = Object.assign({}, values || {});
        this.extraStartOpen = this.extraStartOpen || {};
        const existing = arguments.length > 1;
        this.extraStartOpen[prefix] = !existing || Object.values(values || {}).some(v => v !== undefined && v !== null && v !== '');
        const box = document.getElementById(`${prefix}ExtraFields`);
        if (box) box.innerHTML = '';
    }

    // Valori scritti adesso nel modulo (anche se non salvati): servono a non perderli cambiando categoria
    collectExtraInputs(prefix) {
        const values = {};
        document.querySelectorAll(`#${prefix}ExtraFields [data-extra]`).forEach(input => { values[input.dataset.extra] = input.value; });
        return values;
    }

    // Disegna i campi della categoria scelta nel modulo (prefix: event = nuovo, edit = modifica, proposal = proposta)
    renderExtraFields(prefix, color) {
        const box = document.getElementById(`${prefix}ExtraFields`);
        if (!box) return;
        this.extraDraft = this.extraDraft || {};
        const draft = Object.assign({}, this.extraDraft[prefix] || {}, this.collectExtraInputs(prefix));
        this.extraDraft[prefix] = draft;
        const defs = this.getExtraDefs(color);
        const readOnly = prefix === 'edit' && this.canEditCurrentEvent === false;
        // In sola lettura (chi non ha creato l'evento) si vedono solo i campi compilati
        const shown = readOnly ? defs.filter(def => draft[def.key] !== undefined && draft[def.key] !== '') : defs;
        if (!shown.length) { box.innerHTML = ''; return; }
        const esc = (t) => this.escapeHtml(t);
        const field = (def) => {
            const id = `${prefix}Extra_${def.key}`;
            const value = draft[def.key] !== undefined && draft[def.key] !== null ? String(draft[def.key]) : '';
            let input;
            if (def.type === 'select') {
                const options = def.options.includes(value) || !value ? def.options : def.options.concat([value]);
                input = `<select id="${id}" data-extra="${def.key}"${readOnly ? ' disabled' : ''}>
                    <option value="">—</option>${options.map(o => `<option value="${esc(o)}"${o === value ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
            } else {
                const attrs = def.type === 'number'
                    ? `type="text" inputmode="decimal" maxlength="7"`
                    : def.type === 'time' ? `type="time"` : `type="text" maxlength="${def.max || 100}"`;
                const shownValue = def.type === 'number' && value ? value.replace('.', ',') : value;
                input = `<input ${attrs} id="${id}" data-extra="${def.key}" value="${esc(shownValue)}" placeholder="${esc(def.placeholder || '')}"${readOnly ? ' disabled' : ''}>`;
            }
            const unit = def.type === 'number' && def.unit ? `<span class="extra-unit">${esc(def.unit)}</span>` : '';
            return `<div class="form-group extra-field${def.wide ? ' wide' : ''}"><label for="${id}">${def.icon} ${esc(def.label)}</label><div class="extra-input">${input}${unit}</div></div>`;
        };
        const category = (this.getCategories().find(c => c.color === color) || {}).label || '';
        // Riquadro richiudibile: aperto quando si crea, nell'evento o proposta esistente aperto solo se
        // c'è qualcosa di compilato (resetExtraFields); poi resta come l'ha lasciato l'utente, anche cambiando categoria
        const previous = box.querySelector('details');
        const open = previous ? previous.open : (this.extraStartOpen || {})[prefix] !== false;
        const filled = defs.filter(def => draft[def.key] !== undefined && draft[def.key] !== null && draft[def.key] !== '').length;
        const count = filled ? ` · ${filled} ${filled === 1 ? 'compilato' : 'compilati'}` : '';
        box.innerHTML = `<details class="extra-box"${open ? ' open' : ''}>
            <summary class="extra-title">🏷️ Dettagli${category && color !== 'color-neutral' ? ` · ${esc(category)}` : ''} <span>(facoltativi${count})</span></summary>
            <div class="extra-grid">${shown.map(field).join('')}</div></details>`;
    }

    // Legge i campi della categoria: {values, problems}. I numeri accettano la virgola; quelli sbagliati vanno
    // nell'elenco dei campi facoltativi da sistemare (checkFormFields), come la quota e il link
    // originalExtra: in modifica, i valori salvati (un numero sbagliato resta com'era); undefined = nuovo
    readExtraFields(prefix, color, optional, originalExtra) {
        const editing = originalExtra !== undefined;
        const values = {};
        this.getExtraDefs(color).forEach(def => {
            const input = document.getElementById(`${prefix}Extra_${def.key}`);
            if (!input) return;
            const raw = input.value.trim();
            if (!raw) return;
            if (def.type === 'number') {
                const n = Number(raw.replace(/\s/g, '').replace(',', '.'));
                if (!Number.isFinite(n) || n < (def.min || 0) || n > def.max) {
                    const details = input.closest('details');
                    if (details) details.open = true; // il campo da sistemare deve vedersi
                    optional.push({ id: input.id, label: def.label, message: `scrivi un numero da ${def.min || 0} a ${def.max}${def.unit ? ' (' + def.unit + ')' : ''}`,
                        without: editing ? `cambiare "${def.label}" (resta com'era)` : `"${def.label}"` });
                    if (editing && originalExtra && originalExtra[def.key] !== undefined) values[def.key] = originalExtra[def.key];
                    return;
                }
                values[def.key] = Math.round(n * 10) / 10;
            } else {
                values[def.key] = raw.slice(0, def.max || 100);
            }
        });
        return values;
    }

    sameExtra(a, b) {
        const norm = (x) => JSON.stringify(Object.keys(x || {}).sort().map(k => [k, x[k]]));
        return norm(a) === norm(b);
    }

    // ===== 🎨 Personalizza (0.8.0) =====
    // Scelte di questo dispositivo, in localStorage "bacheca_prefs" = {largeText, dark, accent}. Diventano attributi
    // di <html> (data-text, data-theme, data-accent) che css/theme.css usa. Lo script in testa a index.html le
    // applica già prima del disegno: qui servono per i cambi dalla pagina Personalizza
    getPrefs() {
        try {
            return Object.assign({ largeText: false, dark: false, accent: 'viola', calendarAsk: true, calendarApp: 'ask' }, JSON.parse(localStorage.getItem('bacheca_prefs') || '{}'));
        } catch (e) {
            return { largeText: false, dark: false, accent: 'viola', calendarAsk: true, calendarApp: 'ask' };
        }
    }

    savePrefs(prefs) {
        try { localStorage.setItem('bacheca_prefs', JSON.stringify(prefs)); } catch (e) { /* niente: vale finché l'app è aperta */ }
        this.applyPrefs(prefs);
    }

    applyPrefs(prefs = this.getPrefs()) {
        const html = document.documentElement;
        const set = (name, value) => value ? html.setAttribute(name, value) : html.removeAttribute(name);
        set('data-accent', prefs.accent && prefs.accent !== 'viola' ? prefs.accent : '');
        set('data-text', prefs.largeText ? 'large' : '');
        set('data-theme', prefs.dark ? 'dark' : '');
        // Colore della barra del telefono (Android) e dell'app installata
        const accent = BacheaCalendar.ACCENTS.find(a => a.id === prefs.accent) || BacheaCalendar.ACCENTS[0];
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', prefs.dark ? '#12131b' : accent.bar);
        // Le strisce dei viaggi e alcuni disegni misurano il testo: con il testo grande si ridisegna
        if (this.userId && this.prefsRendered && this.prefsRendered.largeText !== prefs.largeText) this.render();
        this.prefsRendered = Object.assign({}, prefs);
    }

    openPersonalize() {
        this.trackFeature('personalize_open');
        this.closeMenu();
        this.renderPersonalize();
        document.getElementById('personalizeModal').classList.add('active');
    }

    closePersonalize() {
        document.getElementById('personalizeModal').classList.remove('active');
    }

    renderPersonalize() {
        const prefs = this.getPrefs();
        document.querySelectorAll('#personalizeModal .pref-switch').forEach(sw => {
            sw.setAttribute('aria-checked', prefs[sw.dataset.pref] ? 'true' : 'false');
        });
        // Calendario: quale app usare (visibile solo se la proposta è accesa)
        document.getElementById('prefCalendarApps').style.display = prefs.calendarAsk ? '' : 'none';
        document.querySelectorAll('#prefCalendarApps .pref-chip').forEach(chip => {
            chip.setAttribute('aria-checked', chip.dataset.app === (prefs.calendarApp || 'ask') ? 'true' : 'false');
        });
        const box = document.getElementById('prefColors');
        // Con il tema scuro c'è solo il nero (già scelto); spegnendolo ricompaiono i colori, con quello scelto prima
        const colors = prefs.dark ? [BacheaCalendar.DARK_ACCENT] : BacheaCalendar.ACCENTS;
        const selected = prefs.dark ? BacheaCalendar.DARK_ACCENT.id : prefs.accent;
        box.innerHTML = colors.map(a => `
            <button type="button" class="pref-color" role="radio" aria-checked="${a.id === selected}" data-accent="${a.id}"
                title="${a.name}" aria-label="${a.name}" style="background: linear-gradient(135deg, ${a.colors[0]}, ${a.colors[1]});"></button>`).join('');
        const current = prefs.dark ? BacheaCalendar.DARK_ACCENT : (BacheaCalendar.ACCENTS.find(a => a.id === prefs.accent) || BacheaCalendar.ACCENTS[0]);
        document.getElementById('prefColorName').textContent = prefs.dark
            ? 'Scelto: Nero (con il tema scuro). Spegnendolo torni ai colori'
            : `Scelto: ${current.name}`;
    }

    setupPersonalize() {
        this.applyPrefs();
        document.getElementById('personalizeBtn').addEventListener('click', () => this.openPersonalize());
        document.getElementById('personalizeCloseBtn').addEventListener('click', () => this.closePersonalize());
        const modal = document.getElementById('personalizeModal');
        modal.addEventListener('click', (e) => {
            if (e.target === modal) return this.closePersonalize();
            const sw = e.target.closest('.pref-switch');
            if (sw) {
                const prefs = this.getPrefs();
                prefs[sw.dataset.pref] = !prefs[sw.dataset.pref];
                if (prefs[sw.dataset.pref] && sw.dataset.pref !== 'calendarAsk') this.trackFeature(sw.dataset.pref === 'dark' ? 'pref_dark' : 'pref_large_text');
                this.savePrefs(prefs);
                this.renderPersonalize();
                return;
            }
            const chip = e.target.closest('.pref-chip');
            if (chip) {
                const prefs = this.getPrefs();
                prefs.calendarApp = chip.dataset.app;
                this.savePrefs(prefs);
                this.renderPersonalize();
                return;
            }
            const color = e.target.closest('.pref-color');
            if (color) {
                const prefs = this.getPrefs();
                if (prefs.dark || prefs.accent === color.dataset.accent) return; // col tema scuro c'è solo il nero
                prefs.accent = color.dataset.accent;
                this.trackFeature('pref_accent');
                this.savePrefs(prefs);
                this.renderPersonalize();
            }
        });
    }

    // ===== 📅 Aggiungi al calendario (0.8.0) =====
    // Una pagina web non può scrivere da sola nel calendario del telefono. Quando partecipi (o crei un evento o un
    // viaggio) la Bacheca propone "📅 Aggiungi al calendario" e tu confermi nel tuo calendario:
    //  - 📅 Google Calendar: link che apre Google Calendar con l'evento già compilato → "Salva" (telefono e computer;
    //    l'app Google Calendar per Android non apre i file .ics, per questo c'è il link);
    //  - 📅 Altro calendario: file .ics (iPhone, Samsung, Outlook…): il telefono lo apre e chiede di aggiungerlo.
    // Niente account, progetti o permessi: nulla passa da Firebase. Togliere dal calendario si fa a mano: la Bacheca
    // lo ricorda ("Non posso più", eliminazione) per gli eventi aggiunti da questo dispositivo (localStorage
    // "bacheca_calendar_added"). Scelte in Personalizza: calendarAsk (proporlo o no), calendarApp (ask/google/ics)
    getCalendarAdded() {
        try { return JSON.parse(localStorage.getItem('bacheca_calendar_added') || '[]'); } catch (e) { return []; }
    }

    setCalendarAdded(id, added) {
        const list = this.getCalendarAdded().filter(x => x !== id);
        if (added) list.push(id);
        try { localStorage.setItem('bacheca_calendar_added', JSON.stringify(list.slice(-200))); } catch (e) { /* niente */ }
    }

    // Ora "HH:MM" dell'evento (non "00:00", che di solito vuol dire "ora non decisa"); null = tutto il giorno
    getCalendarTimes(event) {
        const match = !this.isTrip(event) && /^\s*(\d{1,2})[:.](\d{2})/.exec(event.time || '');
        if (!match || Number(match[1]) > 23 || (Number(match[1]) === 0 && Number(match[2]) === 0)) return null;
        const [y, m, d] = event.date.split('-').map(Number);
        const start = new Date(y, m - 1, d, Number(match[1]), Number(match[2]));
        return { start, end: new Date(start.getTime() + 2 * 60 * 60 * 1000) }; // durata non nota: 2 ore
    }

    getCalendarText(event) {
        const trip = this.isTrip(event);
        const appUrl = location.origin + location.pathname;
        return {
            title: `${trip ? '✈️ ' : ''}${event.title || 'Evento'}`,
            location: trip ? this.formatTripPlaces(event) : (event.location || ''),
            details: [
                this.getExtraLines(event).join('\n'), // campi della categoria (0.9.0)
                event.notes || '',
                event.link ? `🔗 ${event.link}` : '',
                trip && event.cost ? `💶 Budget: ${event.cost} € a persona` : '',
                `📌 Dalla Bacheca: ${appUrl}`
            ].filter(Boolean).join('\n\n'),
            url: appUrl
        };
    }

    googleCalendarUrl(event) {
        const text = this.getCalendarText(event);
        const times = this.getCalendarTimes(event);
        const local = (dt) => `${this.getDateKey(dt).replace(/-/g, '')}T${String(dt.getHours()).padStart(2, '0')}${String(dt.getMinutes()).padStart(2, '0')}00`;
        const dates = times
            ? `${local(times.start)}/${local(times.end)}`
            : `${event.date.replace(/-/g, '')}/${this.addDaysToKey(this.getEventEndKey(event), 1).replace(/-/g, '')}`;
        const params = new URLSearchParams({ action: 'TEMPLATE', text: text.title, dates, details: text.details, location: text.location });
        if (times) params.set('ctz', 'Europe/Rome');
        return `https://calendar.google.com/calendar/render?${params.toString()}`;
    }

    buildIcs(event) {
        const text = this.getCalendarText(event);
        const times = this.getCalendarTimes(event);
        const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
        const utc = (dt) => dt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
        const lines = [
            'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Bacheca//IT', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
            'BEGIN:VEVENT',
            `UID:${event.id}@bacheca`, // stesso UID: riaggiungendo un evento cambiato, molti calendari lo aggiornano
            `DTSTAMP:${utc(new Date())}`,
            `LAST-MODIFIED:${utc(new Date())}`,
            `SEQUENCE:${Math.floor(Date.now() / 1000) - 1700000000}` // cresce a ogni file: la versione nuova sostituisce la vecchia
        ];
        if (times) {
            lines.push(`DTSTART:${utc(times.start)}`, `DTEND:${utc(times.end)}`);
        } else {
            lines.push(`DTSTART;VALUE=DATE:${event.date.replace(/-/g, '')}`,
                `DTEND;VALUE=DATE:${this.addDaysToKey(this.getEventEndKey(event), 1).replace(/-/g, '')}`);
        }
        lines.push(`SUMMARY:${esc(text.title)}`);
        if (text.location) lines.push(`LOCATION:${esc(text.location)}`);
        lines.push(`DESCRIPTION:${esc(text.details)}`, `URL:${text.url}`,
            // Promemoria: 2 ore prima, oppure il giorno prima per gli eventi di tutto il giorno
            'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(text.title)}`, `TRIGGER:${times ? '-PT2H' : '-P1D'}`, 'END:VALARM',
            'END:VEVENT', 'END:VCALENDAR');
        // Righe al massimo di 75 byte, come vuole il formato (le successive iniziano con uno spazio)
        const fold = (line) => {
            const bytes = new TextEncoder().encode(line);
            if (bytes.length <= 75) return line;
            const out = [];
            let current = '', size = 0;
            for (const ch of line) {
                const n = new TextEncoder().encode(ch).length;
                if (size + n > (out.length ? 74 : 75)) { out.push(current); current = ''; size = 0; }
                current += ch; size += n;
            }
            out.push(current);
            return out.join('\r\n ');
        };
        return lines.map(fold).join('\r\n') + '\r\n';
    }

    downloadIcs(event) {
        const blob = new Blob([this.buildIcs(event)], { type: 'text/calendar;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${(event.title || 'evento').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'evento'}.ics`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    // Apre il calendario scelto (va chiamata durante un tocco: il browser blocca le finestre aperte senza)
    addToCalendar(event, app) {
        if (!event || !event.id || !event.date) return;
        this.trackFeature(app === 'google' ? 'calendar_google' : 'calendar_ics');
        if (app === 'google') window.open(this.googleCalendarUrl(event), '_blank', 'noopener');
        else this.downloadIcs(event);
        this.setCalendarAdded(event.id, true);
        this.updateCalendarButton();
    }

    // Finestra "📅 Aggiungi al calendario": due pulsanti, o uno solo se la scelta è ricordata. auto = proposta dopo
    // "Voglio partecipare" o la creazione (si può spegnere in Personalizza); dal pulsante dell'evento si apre sempre
    openCalendarChoice(event, { auto = false, changed = false, done = '' } = {}) {
        if (!event || !event.id) return false;
        const prefs = this.getPrefs();
        if (auto && !prefs.calendarAsk) return false;
        const modal = document.getElementById('calendarModal');
        const remembered = prefs.calendarApp === 'google' || prefs.calendarApp === 'ics' ? prefs.calendarApp : null;
        document.getElementById('calendarModalTitle').textContent = changed ? '📅 Aggiornare il calendario?' : '📅 Aggiungere al calendario?';
        // Conferma dell'azione appena fatta ("Adesso partecipi!"): una sola finestra invece di due
        const doneEl = document.getElementById('calendarModalDone');
        doneEl.textContent = done;
        doneEl.style.display = done ? '' : 'none';
        const when = `"${event.title}" · ${this.isTrip(event) ? this.formatTripRange(event) : this.formatDateKey(event.date) + (this.getCalendarTimes(event) ? ` · ${event.time}` : '')}`;
        // Aggiornare: con il file (Altro calendario) lo stesso evento viene sostituito; Google Calendar invece ne crea
        // uno nuovo (una pagina web non può cambiare quello che c'è già), quindi il vecchio va cancellato a mano
        document.getElementById('calendarModalText').textContent = changed
            ? `${when}\nÈ cambiato: aggiorna il tuo calendario. Con "Altro calendario" l'evento viene sostituito; su Google Calendar cancella quello vecchio.`
            : when;
        document.getElementById('calendarGoogleBtn').style.display = remembered === 'ics' ? 'none' : '';
        document.getElementById('calendarIcsBtn').style.display = remembered === 'google' ? 'none' : '';
        document.getElementById('calendarRememberRow').style.display = remembered ? 'none' : '';
        document.getElementById('calendarRemember').checked = false;
        this.calendarEvent = event;
        modal.style.display = 'flex';
        return true;
    }

    closeCalendarChoice() {
        document.getElementById('calendarModal').style.display = 'none';
        this.calendarEvent = null;
    }

    setupCalendarChoice() {
        const modal = document.getElementById('calendarModal');
        const choose = (app) => {
            const event = this.calendarEvent;
            if (document.getElementById('calendarRemember').checked) {
                const prefs = this.getPrefs();
                prefs.calendarApp = app;
                this.savePrefs(prefs);
            }
            this.closeCalendarChoice();
            this.addToCalendar(event, app);
        };
        document.getElementById('calendarGoogleBtn').addEventListener('click', () => choose('google'));
        document.getElementById('calendarIcsBtn').addEventListener('click', () => choose('ics'));
        document.getElementById('calendarLaterBtn').addEventListener('click', () => this.closeCalendarChoice());
        modal.addEventListener('click', (e) => { if (e.target === modal) this.closeCalendarChoice(); });
        document.getElementById('editCalendarBtn').addEventListener('click', () => {
            const event = this.getEditingEvent();
            if (event) this.openCalendarChoice(event);
        });
    }

    // Dopo "Voglio partecipare", la creazione o "Fissa": proposta (se accesa in Personalizza)
    // Ritorna true se ha aperto la finestra (allora il messaggio "fatto" è già dentro: niente secondo popup)
    calendarAdd(event, update = false, done = '') {
        if (!event || !event.id) return false;
        if (update) {
            // Cambiati data o ora: se l'avevo già aggiunto da qui si propone di aggiornarlo, altrimenti di aggiungerlo
            const already = this.getCalendarAdded().includes(event.id);
            return this.openCalendarChoice(event, { auto: true, changed: already, done: already ? '' : '🕒 Data o ora cambiate' });
        }
        return this.openCalendarChoice(event, { auto: true, done });
    }

    // Dopo "Non posso più" o l'eliminazione: se l'avevo aggiunto da qui, promemoria per toglierlo (va fatto a mano)
    calendarRemove(event) {
        if (!event || !event.id || !this.getCalendarAdded().includes(event.id)) return;
        this.setCalendarAdded(event.id, false);
        this.showSuccessPopup(`📅 Ricordati di togliere "${event.title}" dal tuo calendario: la Bacheca non può farlo da sola.`);
    }

    // Il pulsante "📅 Aggiungi al calendario" nell'evento: solo per chi partecipa
    updateCalendarButton() {
        const btn = document.getElementById('editCalendarBtn');
        if (!btn) return;
        const event = this.getEditingEvent();
        const todayKey = this.getDateKey(new Date());
        const show = !!event && (this.editParticipantsList || []).includes(this.userId) && this.getEventEndKey(event) >= todayKey;
        btn.style.display = show ? '' : 'none';
        btn.textContent = event && this.getCalendarAdded().includes(event.id) ? '📅 Aggiungi di nuovo al calendario' : '📅 Aggiungi al mio calendario';
    }

    openNotificationsPanel() {
        this.trackFeature('notifications_open');
        const menuDropdown = document.getElementById('menuDropdown');
        if (menuDropdown) menuDropdown.style.display = 'none';
        this.renderNotificationsPanel();
        document.getElementById('notificationsModal').style.display = 'flex';
    }

    closeNotificationsPanel() {
        document.getElementById('notificationsModal').style.display = 'none';
        // Aprendo il pannello le notifiche contano come lette
        const list = this.readLocal('notifications', []).map(n => Object.assign(n, { read: true }));
        this.writeLocal('notifications', list);
        this.renderNotificationBell();
    }

    renderNotificationsPanel() {
        const listEl = document.getElementById('notificationsList');
        const list = this.readLocal('notifications', []);
        const chats = this.getUnreadChats();
        const timeAgo = (at) => {
            const minutes = Math.round((Date.now() - at) / 60000);
            if (minutes < 1) return 'adesso';
            if (minutes < 60) return `${minutes} min fa`;
            const hours = Math.round(minutes / 60);
            if (hours < 24) return `${hours} h fa`;
            return new Date(at).toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
        };
        const row = (item, text, sub, unread) => `
            <button type="button" class="notification-row" data-event-id="${this.escapeHtml(item.eventId || '')}" data-proposal-id="${this.escapeHtml(item.proposalId || '')}"
                style="width: 100%; text-align: left; display: block; padding: 10px 12px; margin-bottom: 6px; border-radius: 8px; cursor: pointer;
                       border: 1px solid ${unread ? 'var(--accent)' : '#eee'}; background: ${unread ? '#eef0fd' : '#fff'}; color: #333;">
                <div style="font-weight: 600; font-size: 0.95rem;">${this.escapeHtml(text)}</div>
                ${sub ? `<div style="font-size: 0.85rem; color: #666; margin-top: 2px;">${this.escapeHtml(sub)}</div>` : ''}
            </button>`;

        let html = '';
        if (chats.length > 0) {
            html += '<div style="font-weight: 600; color: var(--accent); margin: 4px 0 8px;">💬 Messaggi da leggere</div>';
            html += chats.map(chat => row(chat, `${chat.title}`, `${chat.count} ${chat.count === 1 ? 'messaggio nuovo' : 'messaggi nuovi'}`, true)).join('');
        }
        html += '<div style="font-weight: 600; color: var(--accent); margin: 12px 0 8px;">🔔 Novità</div>';
        html += list.length === 0
            ? '<div style="color: #999; text-align: center; padding: 16px;">Nessuna novità per ora</div>'
            : list.map(n => row(n, n.title, [n.body, timeAgo(n.at)].filter(Boolean).join(' · '), !n.read)).join('');
        listEl.innerHTML = html;

        // Tocco su una riga: apre l'evento o la proposta, se esiste ancora
        listEl.querySelectorAll('.notification-row').forEach(btn => {
            btn.addEventListener('click', () => this.openNotificationTarget(btn.dataset.eventId, btn.dataset.proposalId));
        });

        // Impostazioni
        const prefs = this.getNotificationPrefs();
        document.querySelectorAll('.notification-pref').forEach(box => {
            box.checked = !!prefs[box.dataset.pref];
        });
        const phoneOn = prefs.phone && 'Notification' in window && Notification.permission === 'granted';
        const phoneBtn = document.getElementById('notificationsPhoneBtn');
        phoneBtn.textContent = phoneOn ? '🔕 Disattiva notifiche del telefono' : '📲 Attiva notifiche del telefono';
        phoneBtn.style.background = phoneOn ? '#9e9e9e' : '#4CAF50';
    }

    openNotificationTarget(eventId, proposalId) {
        if (eventId && this.events[eventId]) {
            this.closeNotificationsPanel();
            this.openEditModal(eventId);
            if (this.countUnreadMessages(eventId) > 0) {
                // Messaggi nuovi: si apre direttamente la scheda con la chat
                const tab = document.getElementById('editParticipantsTabBtn');
                if (tab) tab.click();
            }
        } else if (proposalId && this.proposals[proposalId]) {
            this.closeNotificationsPanel();
            this.showProposalModal();
            this.openProposalView(proposalId);
        } else if (eventId || proposalId) {
            this.showErrorPopup('Non esiste più');
        }
    }

    // Avvisi globali: salvataggi rifiutati non gestiti altrove e limite di caratteri raggiunto in un campo
    setupLimitWarnings() {
        window.addEventListener('unhandledrejection', (e) => {
            const code = String((e.reason && (e.reason.code || e.reason.message)) || '').toUpperCase();
            if (code.includes('PERMISSION_DENIED')) this.notifyWriteError('Salvataggio', e.reason);
        });
        document.addEventListener('input', (e) => {
            const field = e.target;
            if (!field || !(field.maxLength > 0) || field.type === 'password') return;
            if (field.value.length >= field.maxLength) {
                if (!field.dataset.limitWarned) {
                    field.dataset.limitWarned = '1';
                    this.showToast(`✋ Hai raggiunto il limite di ${field.maxLength} caratteri per questo campo.`, 'info');
                }
            } else {
                delete field.dataset.limitWarned;
            }
        });
    }

    setupNotificationListeners() {
        document.getElementById('notificationsBtn').addEventListener('click', () => this.openNotificationsPanel());
        document.getElementById('notificationsCloseBtn').addEventListener('click', () => this.closeNotificationsPanel());
        document.getElementById('notificationsModal').addEventListener('click', (e) => {
            if (e.target.id === 'notificationsModal') this.closeNotificationsPanel();
        });
        document.getElementById('notificationsClearBtn').addEventListener('click', () => {
            this.writeLocal('notifications', []);
            this.renderNotificationsPanel();
            this.renderNotificationBell();
        });
        document.querySelectorAll('.notification-pref').forEach(box => {
            box.addEventListener('change', () => this.setNotificationPref(box.dataset.pref, box.checked));
        });
        document.getElementById('notificationsPhoneBtn').addEventListener('click', async () => {
            const prefs = this.getNotificationPrefs();
            const phoneOn = prefs.phone && 'Notification' in window && Notification.permission === 'granted';
            if (phoneOn) {
                this.setNotificationPref('phone', false);
            } else if (await this.enablePhoneNotifications()) {
                this.showSuccessPopup('Notifiche attive: arrivano quando l\'app è aperta o in background');
            }
            this.renderNotificationsPanel();
        });
        // Tocco su una notifica del telefono: il service worker riporta qui evento o proposta
        if (navigator.serviceWorker) {
            navigator.serviceWorker.addEventListener('message', (e) => {
                if (e.data && e.data.type === 'open-notification') {
                    this.openNotificationTarget(e.data.eventId, e.data.proposalId);
                }
            });
        }
    }

    // ===== Presenza: chi è collegato in questo momento =====
    // presence/{uid}/{connectionId}: {active, at}. Una voce per dispositivo o scheda aperta;
    // Firebase la toglie da solo (onDisconnect) quando la scheda si chiude o la rete cade.
    // active = la Bacheca è in primo piano; false = aperta ma in background.
    // Gli altri utenti collegati compaiono come omini del loro colore che camminano nella zona del titolo:
    // salutano se attivi, sono fermi e sbiaditi se in background. Se non sono collegati, non c'è niente.

    startPresence() {
        if (!this.userId) return;
        const isActive = () => document.visibilityState === 'visible';
        database.ref('.info/connected').on('value', (snapshot) => {
            if (snapshot.val() !== true) {
                // Connessione caduta: Firebase toglie la voce, non va più usata (alla riconnessione se ne crea una nuova)
                this.presenceRef = null;
                return;
            }
            // A ogni (ri)connessione una voce nuova, tolta da Firebase alla disconnessione
            const ref = database.ref(`presence/${this.userId}`).push();
            this.presenceRef = ref;
            ref.onDisconnect().remove()
                .then(() => ref.set({ active: isActive(), at: firebase.database.ServerValue.TIMESTAMP }))
                .then(() => this.removeGhostPresence(ref.key))
                .catch(error => console.error('Errore presenza:', error));
        });
        // Aggiorna la propria voce (active e "at" = ultimo battito), solo se esiste ancora sul server:
        // se Firebase l'ha già tolta (telefono in background), una semplice update la ricreerebbe senza
        // onDisconnect e resterebbe per sempre ("fantasma"). La transazione la conferma il server: se la voce è sparita si annulla.
        const beat = () => {
            const ref = this.presenceRef;
            if (!ref) return;
            const active = isActive();
            const at = Date.now() + (this.serverTimeOffset || 0);
            ref.transaction(current => current ? Object.assign({}, current, { active, at }) : undefined, null, false)
                .catch(() => {});
        };
        document.addEventListener('visibilitychange', beat);
        // Battito: ogni minuto "ci sono ancora". Se l'app viene chiusa o il telefono la sospende, il battito si ferma
        // e dopo qualche minuto l'omino sparisce anche se Firebase non si è accorto della chiusura
        setInterval(beat, this.PRESENCE_BEAT_MS);
        database.ref('.info/serverTimeOffset').on('value', snapshot => { this.serverTimeOffset = snapshot.val() || 0; });

        // Chiusura della pagina o dell'app: si chiude subito la connessione, così Firebase toglie l'omino
        // all'istante (onDisconnect) invece di aspettare che si accorga da solo che non c'è più nessuno
        window.addEventListener('pagehide', () => {
            if (this.presenceRef) this.presenceRef.remove().catch(() => {});
            database.goOffline();
        });
        window.addEventListener('pageshow', (event) => {
            if (event.persisted) database.goOnline(); // pagina ripresa dalla cache del browser (tasto indietro)
        });

        database.ref('presence').on('value', (snapshot) => {
            this.lastPresence = snapshot.val() || {};
            this.renderPresence(this.lastPresence);
        });
        // Nuvolette: bubbles/{uid} = {text, at}; si vedono per 8 secondi
        database.ref('bubbles').on('value', (snapshot) => {
            this.lastBubbles = snapshot.val() || {};
            this.renderPresenceBubbles();
        }, () => { /* regole vecchie: niente nuvolette */ });
        // Le voci senza battito da troppo tempo spariscono anche senza cambiamenti nel database
        setInterval(() => { if (this.lastPresence) this.renderPresence(this.lastPresence); }, 30000);

        // Ridimensionamento o pagina cambiata: se un omino finisce sopra qualcosa, si sposta
        let checkTimer = null;
        const scheduleCheck = () => {
            clearTimeout(checkTimer);
            checkTimer = setTimeout(() => this.checkPresenceSpots(), 300);
        };
        window.addEventListener('resize', scheduleCheck);
        setInterval(() => this.checkPresenceSpots(), 5000); // la pagina cambia anche senza scroll (lista, calendario)
    }

    // Voci fantasma lasciate dalle versioni precedenti (solo {active}, senza "at"): le tolgo, sono mie
    removeGhostPresence(currentKey) {
        database.ref(`presence/${this.userId}`).once('value').then(snapshot => {
            const updates = {};
            snapshot.forEach(child => {
                const value = child.val();
                if (child.key !== currentKey && (!value || typeof value.at !== 'number')) updates[child.key] = null;
            });
            if (Object.keys(updates).length) return database.ref(`presence/${this.userId}`).update(updates);
        }).catch(() => {});
    }

    // Una connessione conta solo se ha l'ultimo battito ("at") e se è recente:
    // le voci fantasma non ce l'hanno, quelle di un'app chiusa o sospesa smettono di aggiornarlo
    // Chi è in primo piano manda il battito ogni minuto: senza battito da 3 minuti sparisce.
    // Chi è in background (dorme) può avere il battito rallentato o fermo (il browser rallenta o congela le schede
    // nascoste): resta a letto fino a 15 minuti, invece di uscire e rientrare dalla porta di continuo
    getLiveConnections(connections) {
        const now = Date.now() + (this.serverTimeOffset || 0);
        return Object.values(connections || {}).filter(c => c && typeof c.at === 'number' &&
            now - c.at < (c.active ? this.PRESENCE_STALE_MS : this.PRESENCE_STALE_IDLE_MS));
    }

    stopPresence() {
        if (!this.presenceRef) return Promise.resolve();
        const ref = this.presenceRef;
        this.presenceRef = null;
        return ref.remove().catch(() => {});
    }

    renderPresence(presence) {
        // Gli omini girano nella zona del titolo (#presenceArea), non su tutta la pagina
        const area = document.getElementById('presenceArea');
        if (!area) return;
        let layer = document.getElementById('presenceLayer');
        if (!layer) {
            layer = document.createElement('div');
            layer.id = 'presenceLayer';
            area.appendChild(layer);
        }
        if (!this.presenceEyes) this.presenceEyes = {};

        // Utenti collegati, me compreso (vedo anche il mio omino).
        // Un omino è sveglio solo se il suo utente sta usando la Bacheca E c'è almeno un altro collegato:
        // da solo dorme sempre, e si sveglia quando entra qualcun altro
        const online = {};
        Object.entries(presence).forEach(([uid, connections]) => {
            if (!connections) return;
            const list = this.getLiveConnections(connections);
            if (list.length > 0) online[uid] = list.some(c => c.active);
        });
        const alone = Object.keys(online).length < 2;
        if (alone) Object.keys(online).forEach(uid => { online[uid] = false; });

        // Chi si è scollegato esce da una porta (al primo disegno, appena aperta l'app, nessuna animazione)
        Object.keys(this.presenceEyes).forEach(uid => {
            if (!(uid in online)) {
                const figure = this.presenceEyes[uid];
                clearInterval(figure.timer);
                clearTimeout(figure.el.movingTimer);
                delete this.presenceEyes[uid];
                this.exitThroughDoor(figure.el);
            }
        });

        const firstRender = !this.presenceRendered;
        this.presenceRendered = true;
        Object.entries(online).forEach(([uid, active]) => {
            let figure = this.presenceEyes[uid];
            if (!figure) {
                figure = { el: this.createPresenceFigure(uid) };
                layer.appendChild(figure.el);
                this.movePresenceEye(figure.el, true);
                // Ogni tanto cammina fino a un altro punto libero
                figure.timer = setInterval(() => {
                    if (!figure.el.classList.contains('presence-asleep')) this.movePresenceEye(figure.el, false); // chi dorme resta nel letto
                }, 12000 + Math.random() * 12000);
                this.presenceEyes[uid] = figure;
                // Chi arriva mentre l'app è aperta entra da una porta
                if (!firstRender) this.enterThroughDoor(figure.el);
            }
            const wasAsleep = figure.el.classList.contains('presence-asleep');
            figure.el.classList.toggle('presence-asleep', !active);
            if (!active && !wasAsleep) this.stopPresenceWalk(figure.el); // si addormenta: se stava camminando si ferma lì
            const name = this.getParticipantName(uid);
            const nameEl = figure.el.querySelector('.presence-name');
            if (nameEl.textContent !== name) {
                nameEl.textContent = name;
                this.checkPresenceSpots(); // il nome è cambiato: potrebbe non starci più
            }
            figure.el.setAttribute('aria-label', `${name} è collegato${active ? '' : ' (in pausa)'}`);
        });
        this.ensureUserNames(Object.keys(online)); // nomi di chi si è registrato dopo l'apertura
        this.renderPresenceBubbles(); // nuvolette arrivate prima dell'omino
    }

    // ===== Porta, sonno, incontri e nuvolette degli omini (0.5.1) =====
    createPresenceDoor(left, top) {
        const layer = document.getElementById('presenceLayer');
        const door = document.createElement('div');
        door.className = 'presence-door';
        door.style.left = `${Math.round(left)}px`;
        door.style.top = `${Math.round(top) - 2}px`;
        door.innerHTML = `
            <svg width="26" height="40" viewBox="0 0 26 40" aria-hidden="true">
                <rect x="1" y="1" width="24" height="38" rx="2" fill="#3e2723" stroke="#fff" stroke-width="1.2"/>
                <g class="presence-door-panel">
                    <rect x="2.5" y="2.5" width="21" height="35.5" rx="1.5" fill="#a1887f"/>
                    <rect x="5" y="6" width="16" height="11" rx="1" fill="#8d6e63"/>
                    <rect x="5" y="21" width="16" height="13" rx="1" fill="#8d6e63"/>
                    <circle cx="20" cy="20" r="1.5" fill="#ffd54f"/>
                </g>
            </svg>`;
        if (layer) layer.appendChild(door);
        requestAnimationFrame(() => door.classList.add('show'));
        return door;
    }

    // Arriva qualcuno: si apre una porta e l'omino esce camminando
    enterThroughDoor(el) {
        const left = parseFloat(el.style.left) || 0;
        const top = parseFloat(el.style.top) || 0;
        const door = this.createPresenceDoor(left, top);
        el.classList.add('presence-hidden');
        setTimeout(() => door.classList.add('open'), 300);
        setTimeout(() => {
            el.classList.remove('presence-hidden');
            el.style.transition = '';
            if (!el.classList.contains('presence-asleep')) this.movePresenceEye(el, false); // chi entra già addormentato va subito a letto
        }, 700);
        setTimeout(() => door.classList.remove('open'), 1500);
        setTimeout(() => door.classList.remove('show'), 1900);
        setTimeout(() => door.remove(), 2300);
    }

    // Qualcuno esce: accanto al suo omino compare una porta, ci entra e la porta si richiude
    exitThroughDoor(el) {
        const area = document.getElementById('presenceArea');
        const width = area ? area.getBoundingClientRect().width : 0;
        const left = parseFloat(el.style.left) || 0;
        const top = parseFloat(el.style.top) || 0;
        const doorLeft = left + 34 <= width - 26 ? left + 34 : Math.max(0, left - 34);
        const door = this.createPresenceDoor(doorLeft, top);
        el.classList.add('presence-leaving');
        el.classList.remove('presence-asleep'); // si sveglia per uscire
        setTimeout(() => door.classList.add('open'), 300);
        setTimeout(() => {
            this.setPresenceFacing(el, doorLeft < left);
            el.classList.add('presence-moving');
            el.style.transition = 'left 0.9s linear, opacity 0.3s';
            el.style.left = `${Math.round(doorLeft)}px`;
        }, 600);
        setTimeout(() => el.classList.add('presence-hidden'), 1500);
        setTimeout(() => door.classList.remove('open'), 1900);
        setTimeout(() => door.classList.remove('show'), 2300);
        setTimeout(() => { door.remove(); el.remove(); }, 2700);
    }

    // Ferma la camminata nel punto in cui si trova adesso (serve quando si addormenta mentre cammina)
    stopPresenceWalk(el) {
        if (!el.classList.contains('presence-moving')) return;
        const area = document.getElementById('presenceArea');
        if (!area) return;
        const a = area.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        clearTimeout(el.movingTimer);
        el.classList.remove('presence-moving');
        el.style.transition = 'none';
        el.style.left = `${Math.round(r.left - a.left)}px`;
        el.style.top = `${Math.round(r.top - a.top)}px`;
    }

    // Girato a sinistra (il disegno si specchia; nome e nuvoletta restano leggibili)
    setPresenceFacing(el, left) {
        el.style.transform = left ? 'scaleX(-1)' : '';
        el.classList.toggle('presence-flipped', !!left);
    }

    // Finita una camminata: se c'è un altro omino sveglio vicino, si girano uno verso l'altro e si salutano
    presenceMeet(el) {
        if (!el.isConnected || el.classList.contains('presence-asleep')) return;
        const x = parseFloat(el.style.left) || 0, y = parseFloat(el.style.top) || 0;
        const other = Object.values(this.presenceEyes || {}).map(f => f.el).find(o =>
            o !== el && !o.classList.contains('presence-asleep') && !o.classList.contains('presence-moving') &&
            Math.hypot((parseFloat(o.style.left) || 0) - x, (parseFloat(o.style.top) || 0) - y) < 95);
        if (!other) return;
        const ox = parseFloat(other.style.left) || 0;
        this.setPresenceFacing(el, ox < x);
        this.setPresenceFacing(other, x < ox);
        [el, other].forEach(o => {
            o.classList.add('presence-greet');
            clearTimeout(o.greetTimer);
            o.greetTimer = setTimeout(() => o.classList.remove('presence-greet'), 2500);
            this.showPresenceBubble(o, '👋', 2200, true);
        });
    }

    // Nuvoletta sopra l'omino. auto = 👋 dell'incontro: non copre un messaggio scritto dall'utente
    showPresenceBubble(el, text, ms, auto = false) {
        let bubble = el.querySelector('.presence-bubble');
        if (!bubble) {
            bubble = document.createElement('span');
            bubble.className = 'presence-bubble';
            el.appendChild(bubble);
        }
        if (auto && bubble.classList.contains('show') && bubble.dataset.auto !== '1') return;
        bubble.textContent = text;
        bubble.dataset.auto = auto ? '1' : '';
        bubble.classList.add('show');
        clearTimeout(el.bubbleTimer);
        el.bubbleTimer = setTimeout(() => bubble.classList.remove('show'), ms);
    }

    renderPresenceBubbles() {
        const now = Date.now() + (this.serverTimeOffset || 0);
        Object.entries(this.lastBubbles || {}).forEach(([uid, b]) => {
            const figure = (this.presenceEyes || {})[uid];
            if (!figure || !b || typeof b.text !== 'string' || typeof b.at !== 'number') return;
            const left = this.BUBBLE_MS - (now - b.at);
            if (left <= 0 || figure.bubbleAt === b.at) return;
            figure.bubbleAt = b.at;
            this.showPresenceBubble(figure.el, b.text.slice(0, 10), left);
        });
    }

    // ===== 🧍 Omino: popup con la nuvoletta (e più avanti le azioni) =====
    openAvatarPanel() {
        this.closeMenu();
        const preview = document.getElementById('avatarPreview');
        preview.innerHTML = '';
        const fig = this.createPresenceFigure(this.userId);
        fig.style.left = 'calc(50% - 13px)';
        fig.style.top = '44px';
        fig.style.transition = 'none';
        fig.style.cursor = 'default';
        preview.appendChild(fig);
        this.avatarPreviewFigure = fig;
        document.getElementById('avatarBubbleInput').value = '';
        // L'anteprima è come il tuo omino adesso: se dorme è a letto, e lo diciamo subito
        const asleep = this.isMyOminoAsleep();
        fig.classList.toggle('presence-asleep', asleep);
        this.setAvatarMessage(asleep ? this.AVATAR_ASLEEP_MSG : '', 'info');
        document.getElementById('avatarModal').style.display = 'flex';
        document.getElementById('avatarBubbleInput').focus();
    }

    // ===== Pagina ferma sotto i popup =====
    // Con un popup aperto la rotellina (o il dito) non deve far scorrere la pagina sotto.
    // Un osservatore guarda quando un popup compare o sparisce e blocca/sblocca lo scorrimento della pagina.
    setupScrollLock() {
        const ids = ['authModal', 'namePromptModal', 'passwordModal', 'modal', 'settingsModal', 'personalizeModal', 'calendarModal', 'infoModal', 'gifModal',
            'proposalModal', 'editModal', 'customPopup', 'confirmModal', 'notificationsModal',
            'adminModal', 'avatarModal', 'userProfileModal', 'cropperModal', 'videoModal', 'pendingModal', 'dayModal'];
        const overlays = ids.map(id => document.getElementById(id)).filter(Boolean);
        let scheduled = false;
        const update = () => {
            scheduled = false;
            const open = overlays.some(el => getComputedStyle(el).display !== 'none');
            const value = open ? 'hidden' : '';
            if (document.documentElement.style.overflow !== value) {
                document.documentElement.style.overflow = value;
                document.body.style.overflow = value;
            }
        };
        const observer = new MutationObserver(() => {
            if (!scheduled) { scheduled = true; requestAnimationFrame(update); }
        });
        overlays.forEach(el => observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'] }));
        update();
    }

    // Il mio omino dorme? (da solo, oppure Bacheca in background)
    isMyOminoAsleep() {
        const mine = (this.presenceEyes || {})[this.userId];
        return !!(mine && mine.el.classList.contains('presence-asleep'));
    }

    // Messaggio sotto il campo della nuvoletta: info (grigio), errore (rosso), ok (verde)
    setAvatarMessage(text, type = 'info') {
        const el = document.getElementById('avatarBubbleMsg');
        if (!el) return;
        el.textContent = text;
        el.style.display = text ? 'block' : 'none';
        el.style.color = type === 'error' ? '#c62828' : (type === 'ok' ? '#2e7d32' : '#555');
    }

    closeAvatarPanel() {
        document.getElementById('avatarModal').style.display = 'none';
    }

    sendAvatarBubble() {
        this.trackFeature('avatar_say');
        const input = document.getElementById('avatarBubbleInput');
        const text = input.value.trim();
        if (this.isMyOminoAsleep()) {
            this.setAvatarMessage(this.AVATAR_ASLEEP_MSG, 'error');
            return;
        }
        if (!text) {
            this.setAvatarMessage('✏️ Scrivi qualcosa da far dire al tuo omino.', 'error');
            input.focus();
            return;
        }
        if (text.length > 10) {
            this.setAvatarMessage('✋ Il tuo omino dice al massimo 10 caratteri.', 'error');
            return;
        }
        if (!navigator.onLine) {
            this.setAvatarMessage('📶 Sei senza connessione: il tuo omino non può parlare. Riprova quando torna la rete.', 'error');
            return;
        }
        this.setAvatarMessage('');
        database.ref(`bubbles/${this.userId}`).set({ text, at: firebase.database.ServerValue.TIMESTAMP })
            .then(() => {
                input.value = '';
                if (this.avatarPreviewFigure) this.showPresenceBubble(this.avatarPreviewFigure, text, this.BUBBLE_MS);
                this.setAvatarMessage(`💬 Il tuo omino dice: "${text}" (per 8 secondi)`, 'ok');
            })
            .catch(error => {
                console.error('Nuvoletta dell\'omino', error);
                const code = String((error && (error.code || error.message)) || '').toUpperCase();
                this.setAvatarMessage(code.includes('PERMISSION')
                    ? '🔒 Il tuo omino per ora non può parlare: la Bacheca deve ancora essere aggiornata per le nuvolette. Avvisa l\'amministratore.'
                    : '📶 Il tuo omino non è riuscito a parlare: controlla la connessione e riprova.', 'error');
            });
    }

    setupAvatarListeners() {
        document.getElementById('avatarBtn').addEventListener('click', () => this.openAvatarPanel());
        document.getElementById('avatarCloseBtn').addEventListener('click', () => this.closeAvatarPanel());
        document.getElementById('avatarBubbleSendBtn').addEventListener('click', () => this.sendAvatarBubble());
        document.getElementById('avatarBubbleInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); this.sendAvatarBubble(); }
        });
        document.getElementById('avatarModal').addEventListener('click', (e) => {
            if (e.target.id === 'avatarModal') this.closeAvatarPanel();
        });
    }

    // Omino del colore dell'utente: saluta con la mano; in pausa resta fermo e sbiadito
    createPresenceFigure(uid) {
        const userColor = this.getUserColor(uid);
        const color = userColor.bg;
        const delay = (Math.random() * 3).toFixed(2);
        const el = document.createElement('div');
        el.className = 'presence-figure';
        el.setAttribute('role', 'img');
        el.innerHTML = `
            <svg class="presence-body" width="26" height="38" viewBox="0 0 26 38" aria-hidden="true">
                <g class="presence-head">
                    <circle cx="13" cy="7" r="5.5" fill="${color}" stroke="#fff" stroke-width="1.2"/>
                    <g class="presence-eyes-open" fill="#fff"><circle cx="11" cy="6.5" r="0.9"/><circle cx="15" cy="6.5" r="0.9"/></g>
                    <g class="presence-eyes-closed" stroke="#fff" stroke-width="0.9" stroke-linecap="round"><line x1="10" y1="7" x2="12" y2="7"/><line x1="14" y1="7" x2="16" y2="7"/></g>
                    <g class="presence-hat" aria-hidden="true">
                        <path d="M7.6 3.4 Q12 -3.6 20.6 -2.6 L18.4 3.4 Z" fill="#d32f2f" stroke="#fff" stroke-width="0.6"/>
                        <rect x="6.8" y="2.4" width="12.4" height="2.6" rx="1.3" fill="#fff"/>
                        <circle cx="20.8" cy="-2.6" r="1.7" fill="#fff"/>
                    </g>
                </g>
                <rect x="7.5" y="13.5" width="11" height="13" rx="4.5" fill="${color}" stroke="#fff" stroke-width="1.2"/>
                <rect x="8" y="25.5" width="4" height="10" rx="2" fill="${color}" stroke="#fff" stroke-width="1"/>
                <rect x="14" y="25.5" width="4" height="10" rx="2" fill="${color}" stroke="#fff" stroke-width="1"/>
                <rect x="3" y="15" width="4" height="9.5" rx="2" fill="${color}" stroke="#fff" stroke-width="1"/>
                <rect class="presence-wave" style="animation-delay: ${delay}s" x="19" y="6" width="4" height="9.5" rx="2" fill="${color}" stroke="#fff" stroke-width="1"/>
            </svg>
            <span class="presence-name" style="background: ${color}; color: ${userColor.text};"></span>
            <span class="presence-zzz" aria-hidden="true">💤</span>
            <svg class="presence-bed-back" viewBox="0 0 44 40" aria-hidden="true">
                <rect x="0" y="10" width="5" height="26" rx="1.5" fill="#5d4037" stroke="#fff" stroke-width="0.8"/>
                <rect x="39" y="20" width="4" height="16" rx="1.5" fill="#5d4037" stroke="#fff" stroke-width="0.8"/>
                <rect x="3" y="25" width="38" height="6" rx="1.5" fill="#f5f5f5" stroke="#fff" stroke-width="0.8"/>
                <rect x="3" y="30" width="38" height="3" fill="#795548"/>
                <rect x="4" y="18" width="11" height="7" rx="3" fill="#ffffff" stroke="#ddd" stroke-width="0.6"/>
            </svg>
            <svg class="presence-bed-blanket" viewBox="0 0 44 40" aria-hidden="true">
                <rect x="16" y="13" width="25" height="14" rx="3" fill="${color}" stroke="#fff" stroke-width="1"/>
                <path d="M18 17 h21" stroke="rgba(255,255,255,0.6)" stroke-width="1"/>
            </svg>`;
        el.querySelector('.presence-name').textContent = this.getParticipantName(uid); // subito, serve per trovare un posto
        return el;
    }

    // Gli omini stanno nella zona del titolo ma mai sopra le scritte o sopra qualcosa di cliccabile.
    // Si usano i rettangoli del TESTO (non dei blocchi: un <h1> è largo quanto tutta la zona),
    // così gli omini possono stare ai lati del titolo. Se non c'è un punto libero l'omino resta dov'è,
    // semitrasparente e trasparente ai clic.
    getPresenceObstacles() {
        const area = document.getElementById('presenceArea');
        const rects = [];
        if (!area) return rects;
        area.querySelectorAll('h1, h2, p, button, a, input, img').forEach(el => {
            const range = document.createRange();
            range.selectNodeContents(el);
            for (const r of range.getClientRects()) {
                if (r.width > 0 && r.height > 0) rects.push(r);
            }
        });
        // Su PC il benvenuto e i pulsanti (🔔, ⚙️, Installa, interruttore Calendario/Lista) stanno sopra la zona: niente omini lì sotto
        ['welcomeMessage', 'notificationsBtn', 'menuBtn', 'installBtn', 'viewSwitch'].forEach(id => {
            const el = document.getElementById(id);
            if (!el) return;
            if (id === 'welcomeMessage') {
                const range = document.createRange();
                range.selectNodeContents(el);
                for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) rects.push(r);
            } else {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) rects.push(r);
            }
        });
        return rects;
    }

    // Larghezza e altezza dell'etichetta col nome (sopra la testa)
    getPresenceLabelSize(el) {
        const label = el && el.querySelector('.presence-name');
        const w = label && label.offsetWidth ? label.offsetWidth : 60;
        const h = label && label.offsetHeight ? label.offsetHeight : 16;
        return { w, h };
    }

    // x, y = angolo in alto a sinistra dell'omino (26x38); sopra c'è il nome, centrato
    isPresenceSpotFree(x, y, obstacles = this.getPresenceObstacles(), label = { w: 60, h: 16 }) {
        const W = 26, H = 38, M = 6; // dimensioni dell'omino + margine
        const boxes = [
            { left: x, right: x + W, top: y, bottom: y + H },
            { left: x + W / 2 - label.w / 2, right: x + W / 2 + label.w / 2, top: y - label.h - 2, bottom: y }
        ];
        return !obstacles.some(r => boxes.some(b => b.left - M < r.right && b.right + M > r.left && b.top - M < r.bottom && b.bottom + M > r.top));
    }

    pickPresenceSpot(el) {
        const area = document.getElementById('presenceArea');
        if (!area) return null;
        const rect = area.getBoundingClientRect();
        const label = this.getPresenceLabelSize(el);
        // Il nome deve restare dentro la zona: niente omini attaccati ai bordi o in cima
        const minLeft = Math.max(0, label.w / 2 - 13), maxLeft = rect.width - 26 - minLeft;
        const minTop = label.h + 2, maxTop = rect.height - 38;
        if (maxLeft <= minLeft || maxTop < minTop) return null;
        const obstacles = this.getPresenceObstacles();
        // Gli altri omini (dove sono o dove stanno andando) con il loro nome: non ci si sovrappone
        Object.values(this.presenceEyes || {}).forEach(({ el: other }) => {
            if (other === el || other.style.left === '') return;
            const x = rect.left + (parseFloat(other.style.left) || 0);
            const y = rect.top + (parseFloat(other.style.top) || 0);
            const otherLabel = this.getPresenceLabelSize(other);
            obstacles.push({ left: x, right: x + 26, top: y, bottom: y + 38 });
            obstacles.push({ left: x + 13 - otherLabel.w / 2, right: x + 13 + otherLabel.w / 2, top: y - otherLabel.h - 2, bottom: y });
        });
        for (let attempt = 0; attempt < 80; attempt++) {
            const left = minLeft + Math.random() * (maxLeft - minLeft);
            const top = minTop + Math.random() * (maxTop - minTop);
            // Il controllo usa le coordinate della finestra: zona + posizione nella zona
            if (this.isPresenceSpotFree(rect.left + left, rect.top + top, obstacles, label)) {
                return { left, top };
            }
        }
        return null;
    }

    movePresenceEye(el, instant) {
        if (!instant && el.classList.contains('presence-asleep')) return; // chi dorme non cammina
        const spot = this.pickPresenceSpot(el);
        if (!spot) {
            el.classList.add('presence-passive'); // nessun posto libero: non intercetta i clic
            return;
        }
        el.classList.remove('presence-passive');
        const fromLeft = parseFloat(el.style.left) || 0;
        this.setPresenceFacing(el, spot.left < fromLeft); // si gira verso dove cammina
        if (instant) {
            el.style.transition = 'none';
        } else {
            // Mentre cammina saltella e non intercetta i clic
            el.style.transition = '';
            el.classList.add('presence-moving');
            clearTimeout(el.movingTimer);
            el.movingTimer = setTimeout(() => {
                el.classList.remove('presence-moving');
                this.presenceMeet(el); // c'è qualcuno vicino? si salutano
            }, 4200);
        }
        el.style.left = `${Math.round(spot.left)}px`;
        el.style.top = `${Math.round(spot.top)}px`;
    }

    // Dopo un ridimensionamento (o un cambio della zona) sotto un omino può esserci qualcosa: si sposta
    checkPresenceSpots() {
        const area = document.getElementById('presenceArea');
        if (!area) return;
        const rect = area.getBoundingClientRect();
        Object.values(this.presenceEyes || {}).forEach(({ el }) => {
            if (el.classList.contains('presence-moving')) return;
            const left = parseFloat(el.style.left) || 0;
            const top = parseFloat(el.style.top) || 0;
            const label = this.getPresenceLabelSize(el);
            const outside = left > rect.width - 26 || top > rect.height - 38 || top < label.h + 2;
            if (el.classList.contains('presence-asleep')) {
                // Chi dorme resta nel suo letto: si sposta solo se è finito fuori dalla zona (finestra rimpicciolita)
                if (outside) this.movePresenceEye(el, true);
                return;
            }
            if (outside || !this.isPresenceSpotFree(rect.left + left, rect.top + top, undefined, label)) this.movePresenceEye(el, false);
        });
    }

    rebuildNotesIndex() {
        const index = {};
        Object.values(this.events).forEach(event => {
            if (!event || !event.id || !event.date) return;
            this.getEventDayKeys(event).forEach(key => {
                if (!index[key]) index[key] = [];
                index[key].push(event);
            });
        });
        Object.values(index).forEach(dayEvents => this.sortByTime(dayEvents));
        this.notes = index;
    }

    // ===== Ruoli, blocco, statistiche e impostazioni dell'app (0.5.0) =====
    // roles/{uid}: "admin"        -> si imposta SOLO dalla console di Firebase
    // blocked/{uid}: true         -> l'admin blocca un utente: le regole gli negano letture e scritture
    // stats/{uid}: {eventsCreated, proposalsCreated, messagesSent, joins, opens, lastActiveAt, firstSeenAt, days/{YYYY-MM-DD}}
    // settings: {announcement: {text, updatedAt}, title: {line1, line2, line3}}

    async loadRole() {
        try {
            const snapshot = await database.ref(`roles/${this.userId}`).once('value');
            this.isAdmin = snapshot.val() === 'admin';
        } catch (e) {
            this.isAdmin = false;
        }
        const adminBtn = document.getElementById('adminBtn');
        if (adminBtn) adminBtn.style.display = this.isAdmin ? 'block' : 'none';
    }

    // Contatori d'uso: li scrive ognuno per sé (con increment, senza leggere prima)
    recordStat(field) {
        if (!this.userId) return;
        database.ref(`stats/${this.userId}/${field}`).set(firebase.database.ServerValue.increment(1)).catch(() => {});
    }

    // ===== 🧭 Uso delle funzioni (0.7.1) =====
    // stats/{uid}/features/{nome} = quante volte la persona ha usato quella funzione (solo il numero: mai cosa scrive).
    // Per non scrivere a ogni tocco, i conteggi si accumulano in memoria e si mandano tutti insieme ogni 30 secondi
    // e quando l'app va in background o si chiude. Elenco e nomi in getFeatureCatalog (pagina Amministrazione).
    trackFeature(name) {
        if (!/^[a-z_]{1,30}$/.test(name)) return;
        this.featureBuffer = this.featureBuffer || {};
        this.featureBuffer[name] = (this.featureBuffer[name] || 0) + 1;
        if (!this.featureFlushTimer) this.featureFlushTimer = setTimeout(() => this.flushFeatures(), 30000);
    }

    flushFeatures() {
        clearTimeout(this.featureFlushTimer);
        this.featureFlushTimer = null;
        if (!this.userId || typeof database === 'undefined' || !database) return; // prima dell'accesso: restano in memoria
        const buffer = this.featureBuffer || {};
        const updates = {};
        Object.entries(buffer).forEach(([name, count]) => { updates[`features/${name}`] = firebase.database.ServerValue.increment(count); });
        this.featureBuffer = {};
        if (Object.keys(updates).length) database.ref(`stats/${this.userId}`).update(updates).catch(() => {});
    }

    setupFeatureTracking() {
        const flush = () => this.flushFeatures();
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
        window.addEventListener('pagehide', flush);
    }

    // Funzioni registrate, a gruppi, con il nome che si legge nella pagina Amministrazione
    getFeatureCatalog() {
        return [
            ['Vista', [['view_calendar', '📅 Passa al Calendario'], ['view_list', '📋 Passa alla Lista'], ['month_nav', '↔️ Cambia mese'],
                ['day_open', '📆 Tocca un giorno (telefono)']]],
            ['Filtri', [['filters_open', '🔍 Apre i Filtri'], ['filter_mine', '🙋 Filtro Partecipo'], ['filter_created', '✏️ Filtro Creati da me'],
                ['filter_category', '🎨 Nasconde/mostra una categoria'], ['filters_reset', '🧹 Azzera i filtri']]],
            ['Eventi', [['new_open', '➕ Apre "Nuovo evento"'], ['event_open', '📌 Apre un evento'], ['image_add', '🖼️ Ritaglia un\'immagine'],
                ['drag_move', '↔️ Trascina un evento o un viaggio'], ['participants_tab', '👥 Apre Partecipanti e chat'], ['leave', '🙅 "Non posso più"']]],
            ['Viaggi', [['new_trip_choice', '✈️ Sceglie "Viaggio" nel modulo'], ['trip_open', '✈️ Apre un viaggio'], ['itinerary_tab', '🗺️ Apre l\'Itinerario'],
                ['itinerary_day', '📝 Scrive il programma del giorno'], ['itinerary_stop', '📍 Aggiunge o corregge una tappa'], ['itinerary_pages', '◀ ▶ Sfoglia i giorni']]],
            ['Da fissare', [['proposal_new', '🗳️ Apre "Evento senza data"'], ['trip_proposal_new', '✈️ Apre "Viaggio senza data"'],
                ['proposal_open', '🗳️ Apre una proposta'], ['proposal_vote', '👍 Vota una data o un periodo'], ['proposal_date', '➕ Propone una data o un periodo'],
                ['proposal_fix', '📅 Fissa'], ['proposal_chat', '💬 Apre la chat di una proposta']]],
            ['Personalizza', [['personalize_open', '🎨 Apre Personalizza'], ['pref_large_text', '🔠 Accende il testo grande'],
                ['pref_dark', '🌙 Accende il tema scuro'], ['pref_accent', '🎨 Cambia il colore principale'],
                ['calendar_google', '📅 Aggiunge un evento a Google Calendar'], ['calendar_ics', '📅 Aggiunge un evento a un altro calendario']]],
            ['Altro', [['notifications_open', '🔔 Apre la campanella'], ['phone_notifications', '📲 Attiva le notifiche del telefono'],
                ['avatar_say', '🧍 Fa parlare il suo omino'], ['profile_open', '👤 Apre Utente'], ['manual_open', '📖 Apre Modo d\'uso'],
                ['news_open', '📰 Apre News'], ['news_alert', '🔴 Ha il segnale delle novità'], ['guide_registration', '❓ Guida della registrazione'], ['guide_open', '📘 Apre il Manuale'],
                ['guide_done', '✅ Arriva in fondo alla guida all\'uso'], ['manual_chapter', '📑 Apre un capitolo del Manuale'], ['guide_skip', '⏭ Salta la guida all\'uso']]]
        ];
    }

    // All'apertura: un'apertura in più, ultimo accesso e giorno di attività (un solo aggiornamento)
    recordAppOpen() {
        if (!this.userId) return;
        const today = this.getDateKey(new Date());
        database.ref(`stats/${this.userId}`).update({
            opens: firebase.database.ServerValue.increment(1),
            lastActiveAt: firebase.database.ServerValue.TIMESTAMP,
            [`days/${today}`]: true
        }).catch(() => {});
        // Giorni di uso: l'amministrazione guarda gli ultimi 30, quelli più vecchi di 60 si cancellano (0.7.1)
        const oldest = this.addDaysToKey(today, -60);
        database.ref(`stats/${this.userId}/days`).orderByKey().endAt(oldest).once('value').then(snapshot => {
            const old = Object.keys(snapshot.val() || {});
            if (old.length) {
                const updates = {};
                old.forEach(day => { updates[day] = null; });
                return database.ref(`stats/${this.userId}/days`).update(updates);
            }
        }).catch(() => {});
        // Ultimo dispositivo usato: scrittura a parte, così con le regole vecchie (che non lo conoscono)
        // le altre statistiche si salvano lo stesso
        database.ref(`stats/${this.userId}/device`).set(this.describeDevice()).catch(() => {});
        database.ref(`stats/${this.userId}/screen`).set(this.describeScreen()).catch(() => {});
        database.ref(`stats/${this.userId}/lang`).set(this.describeLanguage()).catch(() => {});
        database.ref(`stats/${this.userId}/firstSeenAt`).transaction(current => current || Date.now()).catch(() => {});
        // Versione dell'app che sta usando (letta dal file, come il piè di pagina)
        fetch('./versione', { cache: 'no-store' }).then(r => r.text()).then(v => {
            const version = v.trim();
            if (/^\d+\.\d+\.\d+$/.test(version)) database.ref(`stats/${this.userId}/appVersion`).set(version).catch(() => {});
        }).catch(() => {});
    }

    // 🎄 Tema natalizio (0.9.2): lo accende e lo spegne solo l'amministratore (settings/christmas = true), vale per
    // tutti. Gli omini mettono il cappellino di Babbo Natale (.presence-hat, mostrato da html[data-season=christmas])
    // e dall'alto cade la neve (#snowLayer: fiocchi ❄ con un'animazione CSS, trasparenti ai tocchi, sotto i popup).
    // Con "riduci movimento" del telefono la neve non c'è, il cappellino sì
    applyChristmasTheme(on) {
        const root = document.documentElement;
        if (on) root.setAttribute('data-season', 'christmas');
        else root.removeAttribute('data-season');
        let layer = document.getElementById('snowLayer');
        if (!on) {
            if (layer) layer.remove();
            return;
        }
        if (layer) return; // già acceso
        layer = document.createElement('div');
        layer.id = 'snowLayer';
        layer.setAttribute('aria-hidden', 'true');
        const flakes = window.innerWidth < 600 ? 22 : 40;
        for (let i = 0; i < flakes; i++) {
            const flake = document.createElement('span');
            flake.className = 'snowflake';
            flake.textContent = Math.random() < 0.5 ? '❄' : '•';
            const size = 0.6 + Math.random() * 0.9; // em
            const duration = 9 + Math.random() * 10; // secondi per arrivare in fondo
            flake.style.left = `${Math.random() * 100}%`;
            flake.style.fontSize = `${size}em`;
            flake.style.opacity = (0.5 + Math.random() * 0.5).toFixed(2);
            flake.style.animationDuration = `${duration.toFixed(1)}s, ${(3 + Math.random() * 3).toFixed(1)}s`;
            flake.style.animationDelay = `-${(Math.random() * duration).toFixed(1)}s, -${(Math.random() * 3).toFixed(1)}s`; // già sparsi sullo schermo
            layer.appendChild(flake);
        }
        document.body.appendChild(layer);
    }

    // Avviso a tutti (striscia in alto) e titoli modificabili dall'admin
    listenSettings() {
        // Se l'admin blocca questo account mentre è aperto: si ricarica e compare il messaggio di blocco
        database.ref(`blocked/${this.userId}`).on('value', (snapshot) => {
            if (snapshot.exists()) location.reload();
        }, () => {});
        database.ref('settings').on('value', (snapshot) => {
            this.settings = snapshot.val() || {};
            this.applyChristmasTheme(this.settings.christmas === true); // 🎄 acceso dall'amministratore per tutti
            const banner = document.getElementById('announcementBanner');
            const text = this.settings.announcement && this.settings.announcement.text;
            if (banner) {
                banner.textContent = text ? `📣 ${text}` : '';
                banner.style.display = text ? 'block' : 'none';
            }
            const title = this.settings.title;
            const wasOverridden = this.settingsTitleOverridden;
            this.settingsTitleOverridden = !!(title && (title.line1 || title.line2 || title.line3));
            if (this.settingsTitleOverridden) {
                document.getElementById('titleLine1').textContent = title.line1 || '';
                document.getElementById('titleLine2').textContent = title.line2 || '';
                document.getElementById('titleLine3').textContent = title.line3 || '';
            } else if (wasOverridden) {
                this.loadTitle(); // titolo tolto dall'admin: torna quello del file
            }
        }, () => { /* utente bloccato o regole vecchie: niente impostazioni */ });
    }

    async adminDeleteMessage(chatId, messageId, text) {
        if (!this.isAdmin) return;
        const preview = text.length > 60 ? text.slice(0, 60) + '…' : text;
        const ok = await this.showConfirmDialog(`Cancellare il messaggio "${preview}"?`);
        if (!ok) return;
        database.ref(`eventChats/${chatId}/messages/${messageId}`).remove()
            .then(() => this.showToast('Messaggio cancellato', 'info'))
            .catch(error => this.notifyWriteError('Cancellazione del messaggio', error));
    }

    // Amministratore: toglie un partecipante dall'evento
    async adminRemoveParticipant(participantId) {
        const event = this.getEditingEvent();
        if (!this.isAdmin || !event) return;
        const ok = await this.showConfirmDialog(`Togliere ${this.getParticipantName(participantId)} dai partecipanti di "${event.title}"?`, 'Togli');
        if (!ok) return;
        database.ref(`events/${event.id}/participants/${participantId}`).remove()
            .then(() => this.showToast('Partecipante tolto', 'info'))
            .catch(error => this.notifyWriteError('Rimozione del partecipante', error));
    }

    // Nome di chi ha creato la proposta: quello attuale (se lo cambia, si aggiorna), altrimenti quello salvato
    getProposalCreatorName(proposal) {
        return (proposal && proposal.creatorId && this.userNames[proposal.creatorId]) || (proposal && proposal.creatorName) || 'Anonimo';
    }

    // Due dispositivi dello stesso utente: si salvano solo i campi cambiati in questo modulo rispetto a quando
    // è stato aperto. Così un modulo rimasto aperto sul PC non rimette i valori vecchi cambiati dal telefono.
    keepChangedFields(fields, original, defaults = {}) {
        const changed = {};
        Object.keys(fields).forEach(key => {
            const before = original && original[key] !== undefined && original[key] !== null ? original[key] : (key in defaults ? defaults[key] : '');
            if (fields[key] !== before) changed[key] = fields[key];
        });
        return changed;
    }

    canManageProposal(proposal) {
        return this.isProposalCreator(proposal) || !!this.isAdmin;
    }

    // ===== Pagina Amministrazione =====
    async openAdminPanel() {
        if (!this.isAdmin) return;
        const menuDropdown = document.getElementById('menuDropdown');
        if (menuDropdown) menuDropdown.style.display = 'none';
        document.getElementById('adminModal').style.display = 'flex';
        document.body.style.overflow = 'hidden'; // a tutta pagina: sotto non scorre niente
        this.showAdminTab(this.adminTab || 'users');
        document.getElementById('adminContent').innerHTML = '<p style="color:#666">Caricamento…</p>';
        await this.loadAdminData();
        this.renderAdminPanel();
    }

    closeAdminPanel() {
        document.getElementById('adminModal').style.display = 'none';
        document.body.style.overflow = '';
    }

    async loadAdminData() {
        const [users, stats, blocked, presence, roles, approved, errors, bubbles, chatReadStatus, names] = await Promise.all(
            ['users', 'stats', 'blocked', 'presence', 'roles', 'approved', 'errors', 'bubbles', 'chatReadStatus', 'names'].map(path =>
                database.ref(path).once('value').then(s => s.val() || {}).catch(() => (['approved', 'chatReadStatus', 'names'].includes(path) ? null : {}))));
        // Con le regole vecchie "roles" non si legge tutto insieme: almeno io risulto amministratore
        if (this.isAdmin && !roles[this.userId]) roles[this.userId] = 'admin';
        // approved = null: regole vecchie senza approvazione, quindi nessuno risulta "in attesa"
        // chatReadStatus / names = null: regole che non li fanno leggere tutti insieme (la pulizia li salta)
        this.adminData = { users, stats, blocked, presence, roles, approved, errors, bubbles, chatReadStatus, names };
        await this.reserveAllNames(users);
    }

    // Nomi unici: prenota nell'elenco il nome di chi non l'ha ancora (registrati prima dei nomi unici)
    // e segna i nomi doppi già esistenti, da sistemare rinominando uno dei due
    async reserveAllNames(users) {
        const byKey = {};
        Object.entries(users || {}).forEach(([uid, user]) => {
            if (!user || !user.name) return;
            const key = this.nameKey(user.name);
            (byKey[key] = byKey[key] || []).push(uid);
        });
        this.adminData.duplicateNames = new Set(Object.values(byKey).filter(list => list.length > 1).flat());
        let names;
        try {
            names = (await database.ref('names').once('value')).val() || {};
        } catch (e) {
            // "names" non si legge tutto insieme: si controlla un nome alla volta
            names = null;
        }
        const updates = {};
        for (const [key, list] of Object.entries(byKey)) {
            const owner = names ? names[key] : (await database.ref(`names/${key}`).once('value').then(s => s.val()).catch(() => undefined));
            if (owner === undefined && !names) continue; // regole vecchie: niente elenco
            if (!owner && list.length === 1) updates[`names/${key}`] = list[0];
        }
        if (Object.keys(updates).length) {
            await database.ref().update(updates).catch(error => console.warn('Prenotazione dei nomi non riuscita', error));
        }
    }

    showAdminTab(tab) {
        this.adminTab = tab;
        document.querySelectorAll('.admin-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tab));
        if (this.adminData) this.renderAdminPanel();
    }

    formatAgo(timestamp) {
        if (!timestamp) return 'mai';
        const minutes = Math.round((Date.now() - timestamp) / 60000);
        if (minutes < 2) return 'adesso';
        if (minutes < 60) return `${minutes} min fa`;
        const hours = Math.round(minutes / 60);
        if (hours < 24) return `${hours} h fa`;
        const days = Math.round(hours / 24);
        if (days < 30) return `${days} g fa`;
        return new Date(timestamp).toLocaleDateString('it-IT');
    }

    renderAdminPanel() {
        const content = document.getElementById('adminContent');
        if (!content || !this.adminData) return;
        const { users, stats, blocked, presence, roles = {}, approved = null } = this.adminData;
        const esc = (t) => this.escapeHtml(t);

        if (this.adminTab === 'users') {
            // In cima chi aspetta l'approvazione, poi gli amministratori, poi tutti gli altri; dentro ogni gruppo per ultimo accesso
            const isAdminUid = (uid) => roles[uid] === 'admin';
            const isPending = (uid) => approved !== null && !isAdminUid(uid) && approved[uid] !== true && !blocked[uid];
            const group = (uid) => isPending(uid) ? 2 : (isAdminUid(uid) ? 1 : 0);
            const rows = Object.entries(users)
                .map(([uid, user]) => ({ uid, user, s: stats[uid] || {} }))
                .sort((a, b) => (group(b.uid) - group(a.uid)) || ((b.s.lastActiveAt || 0) - (a.s.lastActiveAt || 0)));
            const last30 = new Date(); last30.setDate(last30.getDate() - 30);
            const from = this.getDateKey(last30);
            const pendingCount = rows.filter(r => isPending(r.uid)).length;
            // 🧹 Dati rimasti di utenti che non ci sono più (0.7.2)
            const orphans = this.getOrphanReport();
            const cleanupHeader = orphans.total ? `
                <div style="background:#e3f2fd; border:1px solid #90caf9; border-radius:8px; padding:8px 10px; margin-bottom:10px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                        <span style="font-size:0.85rem;">🧹 <b>${orphans.total}</b> ${orphans.total === 1 ? 'dato rimasto che non serve' : 'dati rimasti che non servono'} più<br><span style="color:#555;">${esc(orphans.summary)}</span></span>
                        <button type="button" class="admin-action" data-action="cleanup" data-uid="" style="background:#1565c0;">🧹 Pulisci</button>
                    </div>
                    <details class="cleanup-details" style="margin-top:6px; font-size:0.82rem;">
                        <summary style="cursor:pointer; color:#1565c0; font-weight:600;">Vedi cosa viene tolto (${orphans.details.length})</summary>
                        <ul style="margin:6px 0 0; padding-left:4px; list-style:none; max-height:260px; overflow-y:auto;">
                            ${orphans.details.map(d => `<li style="padding:4px 0; border-top:1px solid #bbdefb;">${d.icon} ${esc(d.text)}</li>`).join('')}
                        </ul>
                    </details>
                </div>` : '';
            const pendingHeader = cleanupHeader + (pendingCount ? `
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; background:#fff8e1; border:1px solid #ffcc80; border-radius:8px; padding:8px 10px; margin-bottom:10px;">
                    <span style="font-size:0.9rem;">⏳ <b>${pendingCount}</b> ${pendingCount === 1 ? 'iscritto aspetta' : 'iscritti aspettano'} l'approvazione</span>
                    <button type="button" class="admin-action" data-action="approveAll" data-uid="" style="background:#2e7d32;">✅ Approva tutti</button>
                </div>` : '');
            content.innerHTML = pendingHeader + rows.map(({ uid, user, s }) => {
                const pending = isPending(uid);
                const online = this.getLiveConnections(presence[uid]).length > 0;
                const isBlocked = !!blocked[uid];
                const days30 = Object.keys(s.days || {}).filter(d => d >= from).length;
                const registered = user.createdAt ? new Date(user.createdAt).toLocaleDateString('it-IT') : '?';
                return `
                    <div class="admin-user" style="border-left: 5px solid ${this.getUserColor(uid).bg}; ${isBlocked ? 'opacity: 0.6;' : ''}">
                        <div style="display:flex; justify-content:space-between; gap:8px; align-items:baseline;">
                            <strong>${esc(user.name || '?')}${uid === this.userId ? ' (tu)' : ''}${isAdminUid(uid) ? ' <span style="font-size:0.75rem; font-weight:600; color:#c62828; background:#ffebee; border-radius:6px; padding:1px 6px;">🛠️ Amministratore</span>' : ''}</strong>
                            <span style="font-size:0.8rem; color:${online ? '#2e7d32' : '#888'};">${online ? '● collegato' : esc(this.formatAgo(s.lastActiveAt))}</span>
                        </div>
                        <div style="font-size:0.8rem; color:#666;">@${esc(user.username || '?')} · registrato il ${esc(registered)}${isBlocked ? ' · <b style="color:#c62828">BLOCCATO</b>' : ''}${pending ? ' · <b style="color:#e65100">⏳ IN ATTESA</b>' : ''}${(this.adminData.duplicateNames || new Set()).has(uid) ? ' · <b style="color:#c62828">⚠️ NOME DOPPIO</b>' : ''}</div>
                        <div class="user-stats">
                            ${[['📅', s.eventsCreated, 'eventi'], ['✈️', s.tripsCreated, 'viaggi'], ['🗳️', s.proposalsCreated, 'proposte'],
                               ['🧭', s.tripProposalsCreated, 'viaggi proposti'], ['💬', s.messagesSent, 'messaggi'], ['🙋', s.joins, 'iscrizioni'],
                               ['📲', s.opens, 'aperture'], ['🗓️', days30, 'giorni in 30 g']]
                                .map(([icon, n, label]) => `<div><b>${icon} ${n || 0}</b><span>${label}</span></div>`).join('')}
                        </div>
                        ${this.renderUserFeatures(s)}
                        ${s.device || s.appVersion ? `<div style="font-size:0.8rem; color:#555; margin:0 0 4px;">📱 ${esc(s.device || 'dispositivo sconosciuto')}${s.appVersion ? ` · 🆚 ${esc(s.appVersion)}` : ''}${s.screen ? ` · 🖥️ ${esc(s.screen)}` : ''}${s.lang ? ` · 🌍 ${esc(s.lang)}` : ''}</div>` : ''}
                        ${uid === this.userId ? '' : `
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                            ${pending ? `<button type="button" class="admin-action" data-action="approve" data-uid="${esc(uid)}" style="background:#2e7d32;">✅ Approva</button>` : ''}
                            <button type="button" class="admin-action" data-action="rename" data-uid="${esc(uid)}">✏️ Rinomina</button>
                            <button type="button" class="admin-action" data-action="${isBlocked ? 'unblock' : 'block'}" data-uid="${esc(uid)}">${isBlocked ? '✅ Sblocca' : '⛔ Blocca'}</button>
                            ${isAdminUid(uid) ? '' : `<button type="button" class="admin-action" data-action="delete" data-uid="${esc(uid)}" style="background:#c62828;">🗑️ Elimina</button>`}
                        </div>`}
                    </div>`;
            }).join('') || '<p>Nessun utente</p>';
            content.querySelectorAll('.admin-action').forEach(btn => btn.addEventListener('click', () => this.adminUserAction(btn.dataset.action, btn.dataset.uid)));
            return;
        }

        if (this.adminTab === 'stats') {
            const now = Date.now();
            const list = Object.entries(users).map(([uid, user]) => ({ uid, name: user.name || '?', s: stats[uid] || {} }));
            const activeSince = (ms) => list.filter(u => u.s.lastActiveAt && now - u.s.lastActiveAt < ms).length;
            const sum = (f) => list.reduce((t, u) => t + (u.s[f] || 0), 0);
            const allEvents = Object.values(this.events || {}).filter(e => e && e.id);
            const events = allEvents; // per partecipanti e categorie: eventi e viaggi insieme
            const tripCount = allEvents.filter(e => this.isTrip(e)).length;
            const proposalsAll = Object.values(this.proposals || {}).filter(p => p && p.id);
            const tripProposalCount = proposalsAll.filter(p => this.isTripProposal(p)).length;
            const bar = (label, value, max, color) => `
                <div style="margin:4px 0;">
                    <div style="display:flex; justify-content:space-between; font-size:0.85rem;"><span>${esc(label)}</span><b>${value}</b></div>
                    <div style="height:8px; background:#eee; border-radius:4px;"><div style="height:8px; width:${max ? Math.round(value / max * 100) : 0}%; background:${color}; border-radius:4px;"></div></div>
                </div>`;
            const top = (field, label) => {
                const sorted = list.filter(u => u.s[field]).sort((a, b) => b.s[field] - a.s[field]).slice(0, 5);
                const max = sorted.length ? sorted[0].s[field] : 0;
                return `<h4>${label}</h4>` + (sorted.map(u => bar(u.name, u.s[field], max, this.getUserColor(u.uid).bg)).join('') || '<p style="color:#888">Ancora niente</p>');
            };
            const byParticipants = events.map(e => ({ t: e.title, n: this.getParticipantIds(e).length }))
                .filter(e => e.n > 0).sort((a, b) => b.n - a.n).slice(0, 5);
            const categories = {};
            events.forEach(e => { categories[e.color || 'color-neutral'] = (categories[e.color || 'color-neutral'] || 0) + 1; });
            // Nomi delle categorie dall'elenco unico (compresa ✈️ Viaggi, che nel modulo dell'evento non c'è)
            const catNames = {};
            this.getCategories().forEach(cat => { catNames[cat.color] = cat.label; });
            const catSorted = Object.entries(categories).sort((a, b) => b[1] - a[1]);
            const catMax = catSorted.length ? catSorted[0][1] : 0;
            content.innerHTML = `
                <div class="admin-cards">
                    <div><b>${list.length}</b><span>utenti</span></div>
                    <div><b>${activeSince(86400000)}</b><span>attivi oggi</span></div>
                    <div><b>${activeSince(7 * 86400000)}</b><span>attivi in 7 giorni</span></div>
                    <div><b>${allEvents.length - tripCount}</b><span>eventi in calendario</span></div>
                    <div><b>${tripCount}</b><span>viaggi in calendario</span></div>
                    <div><b>${proposalsAll.length - tripProposalCount}</b><span>eventi da fissare</span></div>
                    <div><b>${tripProposalCount}</b><span>viaggi da fissare</span></div>
                    <div><b>${sum('messagesSent')}</b><span>messaggi scritti</span></div>
                </div>
                ${top('eventsCreated', '📅 Chi crea più eventi')}
                ${top('tripsCreated', '✈️ Chi crea più viaggi')}
                ${top('messagesSent', '💬 Chi scrive di più in chat')}
                ${top('opens', '📲 Chi apre di più l\'app')}
                <h4>👥 Eventi più partecipati</h4>
                ${byParticipants.map(e => bar(e.t, e.n, byParticipants[0].n, 'var(--accent)')).join('') || '<p style="color:#888">Nessuna iscrizione</p>'}
                <h4>🎨 Categorie più usate</h4>
                ${catSorted.map(([c, n]) => bar(catNames[c] || c, n, catMax, '#ffb74d')).join('') || '<p style="color:#888">Nessun evento</p>'}
                ${this.renderFeatureUsage(list)}
                <p style="font-size:0.75rem; color:#888;">I contatori partono dalla versione 0.5.0: le azioni precedenti non sono contate. Viaggi e viaggi proposti sono contati a parte dalla 0.7.1 (prima i viaggi finivano tra gli eventi e i viaggi proposti tra le proposte). L'uso delle funzioni parte dalla 0.7.1.</p>`;
            return;
        }

        if (this.adminTab === 'errors') {
            // Tutti gli errori registrati, dal più recente: chi, quando, cosa, dove, con che versione e dispositivo
            const list = [];
            Object.entries(this.adminData.errors || {}).forEach(([uid, entries]) => {
                Object.values(entries || {}).forEach(e => list.push(Object.assign({ uid }, e)));
            });
            list.sort((a, b) => (b.at || 0) - (a.at || 0));
            content.innerHTML = (list.length ? `
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                    <span style="font-size:0.9rem; color:#555;">🐞 ${list.length} ${list.length === 1 ? 'errore registrato' : 'errori registrati'} (al massimo 20 per utente)</span>
                    <button type="button" class="admin-action" id="adminErrorsClear" style="background:#c62828;">🗑️ Svuota</button>
                </div>` : '<p style="color:#888;">🎉 Nessun errore registrato.</p>') + list.map(e => `
                <div class="admin-user" style="border-left: 5px solid #c62828;">
                    <div style="display:flex; justify-content:space-between; gap:8px; font-size:0.85rem;">
                        <strong>${esc((users[e.uid] && users[e.uid].name) || '?')}</strong>
                        <span style="color:#888;">${esc(new Date(e.at).toLocaleString('it-IT'))}</span>
                    </div>
                    <div style="font-family: monospace; font-size:0.8rem; color:#b71c1c; margin:4px 0; word-break: break-word;">${esc(e.msg)}</div>
                    ${e.where ? `<div style="font-size:0.75rem; color:#666;">📍 ${esc(e.where)}</div>` : ''}
                    <div style="font-size:0.75rem; color:#666;">🆚 ${esc(e.version || '?')} · 📱 ${esc(e.device || '?')} · 🖥️ ${esc(e.screen || '?')} · 🌍 ${esc(e.lang || '?')}${e.online === false ? ' · 📶 <b>offline</b>' : ''}</div>
                </div>`).join('');
            const clearBtn = document.getElementById('adminErrorsClear');
            if (clearBtn) clearBtn.addEventListener('click', async () => {
                const ok = await this.showConfirmDialog('Svuotare il registro degli errori di tutti gli utenti?', '🗑️ Svuota');
                if (!ok) return;
                await database.ref('errors').remove().then(() => this.showToast('Registro degli errori svuotato', 'info'))
                    .catch(error => this.notifyWriteError('Svuotamento errori', error));
                await this.loadAdminData();
                this.renderAdminPanel();
            });
            return;
        }

        // Scheda App: avviso a tutti e titolo
        const s = this.settings || {};
        const a = s.announcement || {};
        const t = s.title || {};
        content.innerHTML = `
            <h4>📣 Avviso a tutti</h4>
            <p style="font-size:0.8rem; color:#666; margin:0 0 6px;">Compare in una striscia in cima alla Bacheca per tutti, finché non lo togli.</p>
            <textarea id="adminAnnouncement" maxlength="200" rows="2" style="width:100%; box-sizing:border-box; padding:8px; border:2px solid #eee; border-radius:8px;">${esc(a.text || '')}</textarea>
            <div style="display:flex; gap:8px; margin:6px 0 16px;">
                <button type="button" id="adminAnnouncementSave" class="admin-action">💾 Pubblica</button>
                <button type="button" id="adminAnnouncementClear" class="admin-action">🗑️ Togli</button>
            </div>
            <h4>🎄 Tema natalizio</h4>
            <p style="font-size:0.8rem; color:#666; margin:0 0 6px;">Per tutti: gli omini con il cappellino di Babbo Natale e la neve che cade. Resta acceso finché non lo spegni.</p>
            <div style="display:flex; gap:8px; margin:0 0 16px; align-items:center;">
                <button type="button" id="adminChristmasToggle" class="admin-action">${s.christmas === true ? '⛔ Spegni' : '🎄 Accendi'}</button>
                <span style="font-size:0.85rem; color:${s.christmas === true ? '#2e7d32' : '#999'}; font-weight:600;">${s.christmas === true ? 'Acceso' : 'Spento'}</span>
            </div>
            <h4>🏷️ Titolo della Bacheca</h4>
            <p style="font-size:0.8rem; color:#666; margin:0 0 6px;">Se vuoti si usa il testo del file testi/titolo.</p>
            <input id="adminTitle1" maxlength="60" placeholder="Riga 1" value="${esc(t.line1 || '')}" style="width:100%; box-sizing:border-box; padding:8px; margin-bottom:6px; border:2px solid #eee; border-radius:8px;">
            <input id="adminTitle2" maxlength="60" placeholder="Riga 2" value="${esc(t.line2 || '')}" style="width:100%; box-sizing:border-box; padding:8px; margin-bottom:6px; border:2px solid #eee; border-radius:8px;">
            <input id="adminTitle3" maxlength="100" placeholder="Sottotitolo" value="${esc(t.line3 || '')}" style="width:100%; box-sizing:border-box; padding:8px; margin-bottom:6px; border:2px solid #eee; border-radius:8px;">
            <div style="display:flex; gap:8px;">
                <button type="button" id="adminTitleSave" class="admin-action">💾 Salva titolo</button>
                <button type="button" id="adminTitleReset" class="admin-action">↩️ Usa quello del file</button>
            </div>`;
        const done = (msg) => () => this.showToast(msg, 'info');
        const fail = (what) => (error) => this.notifyWriteError(what, error);
        document.getElementById('adminAnnouncementSave').addEventListener('click', () => {
            const text = document.getElementById('adminAnnouncement').value.trim();
            if (!text) return this.showToast('Scrivi il testo dell\'avviso', 'info');
            database.ref('settings/announcement').set({ text, updatedAt: Date.now() }).then(done('📣 Avviso pubblicato')).catch(fail('Avviso a tutti'));
        });
        document.getElementById('adminAnnouncementClear').addEventListener('click', () => {
            database.ref('settings/announcement').remove().then(done('Avviso tolto')).catch(fail('Avviso a tutti'));
        });
        document.getElementById('adminChristmasToggle').addEventListener('click', () => {
            const turnOn = !(this.settings && this.settings.christmas === true);
            const ref = database.ref('settings/christmas');
            (turnOn ? ref.set(true) : ref.remove())
                .then(() => { this.showToast(turnOn ? '🎄 Tema natalizio acceso per tutti' : 'Tema natalizio spento', 'info'); this.renderAdminPanel(); })
                .catch(fail('Tema natalizio'));
        });
        document.getElementById('adminTitleSave').addEventListener('click', () => {
            const title = {
                line1: document.getElementById('adminTitle1').value.trim(),
                line2: document.getElementById('adminTitle2').value.trim(),
                line3: document.getElementById('adminTitle3').value.trim()
            };
            database.ref('settings/title').set(title).then(done('Titolo salvato')).catch(fail('Titolo'));
        });
        document.getElementById('adminTitleReset').addEventListener('click', () => {
            database.ref('settings/title').remove().then(done('Titolo del file ripristinato')).catch(fail('Titolo'));
        });
    }

    // 🧭 Statistiche: per ogni funzione quante persone l'hanno usata almeno una volta e quante volte in tutto.
    // Le meno usate vengono fuori subito (barra corta, rosso se nessuno): forse non si vedono o non servono
    renderFeatureUsage(list) {
        const esc = (t) => this.escapeHtml(t);
        const people = list.length;
        const groups = this.getFeatureCatalog().map(([group, features]) => {
            const rows = features.map(([key, label]) => {
                const users = list.filter(u => u.s.features && u.s.features[key] > 0);
                const total = users.reduce((t, u) => t + u.s.features[key], 0);
                const never = list.filter(u => !(u.s.features && u.s.features[key] > 0)).map(u => u.name);
                const pct = people ? Math.round(users.length / people * 100) : 0;
                const color = users.length === 0 ? '#e53935' : (pct < 50 ? '#ffb74d' : '#66bb6a');
                return `
                    <div style="margin:6px 0;">
                        <div style="display:flex; justify-content:space-between; gap:8px; font-size:0.85rem;">
                            <span>${esc(label)}</span>
                            <b style="white-space:nowrap; color:${users.length ? '#333' : '#e53935'};">👤 ${users.length}/${people} · ${total} ${total === 1 ? 'volta' : 'volte'}</b>
                        </div>
                        <div style="height:8px; background:#eee; border-radius:4px;"><div style="height:8px; width:${Math.max(pct, users.length ? 3 : 0)}%; background:${color}; border-radius:4px;"></div></div>
                        ${users.length && never.length && never.length <= 6 ? `<div style="font-size:0.72rem; color:#999;">mai usata da: ${never.map(esc).join(', ')}</div>` : ''}
                    </div>`;
            }).join('');
            return `<h5 style="margin:12px 0 4px; color:#4a3aa8;">${esc(group)}</h5>${rows}`;
        }).join('');
        return `<h4>🧭 Uso delle funzioni</h4>
            <p style="font-size:0.78rem; color:#666; margin:0 0 4px;">👤 quante persone l'hanno usata almeno una volta · quante volte in tutto. 🟥 nessuno, 🟧 meno della metà, 🟩 la metà o più: le funzioni rosse o arancioni forse non si trovano o non servono.</p>
            ${groups}`;
    }

    // 🧭 Utenti: quante funzioni ha usato la persona, divise per gruppo (si apre con un tocco).
    // Bollino verde = usata (con quante volte), grigio tratteggiato = mai usata
    renderUserFeatures(s) {
        const esc = (t) => this.escapeHtml(t);
        const counts = s.features || {};
        const catalog = this.getFeatureCatalog();
        const all = catalog.flatMap(([, features]) => features);
        const usedTotal = all.filter(([key]) => counts[key] > 0).length;
        const pct = all.length ? Math.round(usedTotal / all.length * 100) : 0;
        const groups = catalog.map(([group, features]) => {
            const used = features.filter(([key]) => counts[key] > 0).length;
            const chips = features.map(([key, label]) => {
                const n = counts[key] || 0;
                return `<span class="feat-chip ${n ? 'on' : 'off'}">${esc(label)}${n ? `<b>${n}</b>` : ''}</span>`;
            }).join('');
            return `<div class="feat-group">
                    <div class="feat-group-title">${esc(group)} <span>${used}/${features.length}</span></div>
                    <div class="feat-chips">${chips}</div>
                </div>`;
        }).join('');
        return `<details class="feat-details">
                <summary>🧭 Ha usato <b>${usedTotal}</b> funzioni su ${all.length}<span class="feat-bar"><i style="width:${pct}%"></i></span></summary>
                <div class="feat-legend"><span class="feat-chip on">usata<b>n</b></span> quante volte · <span class="feat-chip off">mai usata</span></div>
                ${groups}
            </details>`;
    }

    async adminUserAction(action, uid) {
        const user = (this.adminData.users || {})[uid] || {};
        const name = user.name || 'questo utente';
        if (action === 'rename') {
            const newName = (prompt(`Nuovo nome per ${name} (massimo 10 caratteri):`, user.name || '') || '').trim();
            if (!newName) return;
            if (newName.length > 10) return this.showToast('Il nome può avere al massimo 10 caratteri', 'info');
            await this.claimName(uid, newName, user.name).then(result => {
                if (result.taken) return this.showErrorPopup(`"${newName}" è già il nome di un altro utente: scegline un altro.`);
                this.userNames[uid] = newName;
                this.showToast(`Nome cambiato in "${newName}"`, 'info');
            }).catch(error => this.notifyWriteError('Rinomina utente', error));
        } else if (action === 'block') {
            const ok = await this.showConfirmDialog(`Bloccare ${name}? Non potrà più vedere né scrivere niente finché non lo sblocchi.`, '⛔ Blocca');
            if (!ok) return;
            await database.ref(`blocked/${uid}`).set(true).then(() => this.showToast(`${name} è bloccato`, 'info'))
                .catch(error => this.notifyWriteError('Blocco utente', error));
        } else if (action === 'unblock') {
            await database.ref(`blocked/${uid}`).remove().then(() => this.showToast(`${name} è sbloccato`, 'info'))
                .catch(error => this.notifyWriteError('Sblocco utente', error));
        } else if (action === 'approve') {
            await database.ref(`approved/${uid}`).set(true).then(() => this.showToast(`✅ ${name} è approvato: può entrare nella Bacheca`, 'info'))
                .catch(error => this.notifyWriteError('Approvazione utente', error));
        } else if (action === 'approveAll') {
            // Tutti quelli in attesa (non bloccati, non admin): serve anche subito dopo aver pubblicato le regole,
            // quando chi era già registrato risulta "in attesa"
            const { users = {}, approved = {}, blocked = {}, roles = {} } = this.adminData;
            const pending = Object.keys(users).filter(id => approved && approved[id] !== true && !blocked[id] && roles[id] !== 'admin');
            if (!pending.length) return;
            const names = pending.map(id => (users[id] && users[id].name) || '?').join(', ');
            const ok = await this.showConfirmDialog(`Approvare ${pending.length} ${pending.length === 1 ? 'iscritto' : 'iscritti'}?\n${names}\n\nPotranno vedere e usare tutta la Bacheca.`, '✅ Approva tutti', '#2e7d32');
            if (!ok) return;
            const updates = {};
            pending.forEach(id => { updates[`approved/${id}`] = true; });
            await database.ref().update(updates).then(() => this.showToast(`✅ Approvati: ${names}`, 'info'))
                .catch(error => this.notifyWriteError('Approvazione utenti', error));
        } else if (action === 'delete') {
            await this.adminDeleteUser(uid);
        } else if (action === 'cleanup') {
            await this.adminCleanupOrphans();
        }
        await this.loadAdminData();
        this.renderAdminPanel();
    }

    // ===== 🗑️ Elimina utente e 🧹 dati rimasti (0.7.2) =====
    // Firebase non avvisa quando un account viene cancellato da Authentication: i suoi dati restano.
    // "Elimina" toglie tutto ciò che è suo; i suoi eventi, viaggi e proposte restano e passano all'amministratore
    // (scelta dell'utente), i suoi messaggi in chat restano col suo nome. L'account di accesso si cancella poi
    // dalla console (Authentication): dall'app servirebbe il piano a pagamento. Senza approvazione e senza profilo,
    // se nel frattempo rientra vede solo la schermata d'attesa.
    buildUserRemoval(uid, ownedTo) {
        const { users = {}, names = null } = this.adminData || {};
        const user = users[uid] || {};
        const main = {};
        ['users', 'approved', 'stats', 'presence', 'bubbles', 'chatReadStatus', 'errors', 'blocked'].forEach(node => {
            main[`${node}/${uid}`] = null;
        });
        if (user.name) {
            const key = this.nameKey(user.name);
            if (!names || names[key] === uid) main[`names/${key}`] = null;
        }
        // Iscrizioni, voti e cose create
        const content = {};
        Object.values(this.events || {}).forEach(event => {
            if (!event || !event.id) return;
            if (event.participants && event.participants[uid]) content[`events/${event.id}/participants/${uid}`] = null;
            if (event.creatorId === uid) content[`events/${event.id}/creatorId`] = ownedTo;
        });
        Object.values(this.proposals || {}).forEach(proposal => {
            if (!proposal || !proposal.id) return;
            Object.entries(proposal.votes || {}).forEach(([key, voters]) => {
                if (voters && voters[uid]) content[`proposals/${proposal.id}/votes/${key}/${uid}`] = null;
            });
            if (proposal.creatorId === uid) {
                content[`proposals/${proposal.id}/creatorId`] = ownedTo;
                content[`proposals/${proposal.id}/creatorName`] = (this.userName || '').slice(0, 10);
            }
        });
        return { main, content };
    }

    async adminDeleteUser(uid) {
        if (!this.isAdmin || !uid || uid === this.userId) return;
        const user = ((this.adminData || {}).users || {})[uid] || {};
        const name = user.name || 'questo utente';
        // Cosa si toglie e cosa passa a me, con i nomi (0.8.1: prima solo "N tra eventi, viaggi e proposte")
        const details = [{ icon: '👤', text: `Profilo e nome «${user.name || '?'}», approvazione, statistiche, presenze, nuvoletta, letture delle chat, errori` }];
        Object.values(this.events || {}).forEach(e => {
            if (!e || !e.id) return;
            if (e.participants && e.participants[uid] && e.creatorId !== uid) details.push({ icon: '🙋', text: `Iscrizione a ${this.describeItem(e)}` });
        });
        Object.values(this.proposals || {}).forEach(p => {
            if (!p || !p.id) return;
            Object.entries(p.votes || {}).forEach(([key, voters]) => {
                if (voters && voters[uid]) details.push({ icon: '👍', text: `Voto su «${p.title}» per ${this.formatProposalOption(key, true)}` });
            });
        });
        Object.values(this.events || {}).forEach(e => {
            if (e && e.creatorId === uid) details.push({ icon: '🔁', text: `${this.isTrip(e) ? 'Viaggio' : 'Evento'} ${this.describeItem(e)}: resta e passa a te` });
        });
        Object.values(this.proposals || {}).forEach(p => {
            if (p && p.creatorId === uid) details.push({ icon: '🔁', text: `Proposta «${p.title}»: resta e passa a te` });
        });
        const ok = await this.showConfirmDialog(
            `Eliminare ${name} (@${user.username || '?'})?\n\n` +
            `${this.formatDetailLines(details, 15)}\n\n` +
            `I messaggi in chat restano.\n\nNon si può annullare. Dopo, cancella l'account anche dalla console di Firebase (Authentication).`,
            '🗑️ Elimina', '#c62828');
        if (!ok) return;
        const { main, content } = this.buildUserRemoval(uid, this.userId);
        try {
            if (Object.keys(content).length) await database.ref().update(content);
            await database.ref().update(main);
            delete this.userNames[uid];
            this.showToast(`🗑️ ${name} eliminato. Ora cancellalo anche da Authentication nella console di Firebase.`, 'info');
        } catch (error) {
            this.notifyWriteError('Eliminazione dell\'utente', error);
        }
    }

    // Come chiamare nella pagina Amministrazione un evento o una proposta: "Titolo" (sab 5 dic)
    describeItem(item) {
        if (!item) return 'qualcosa che non c\'è più';
        const when = item.date ? ` (${this.isTrip(item) ? this.formatTripRange(item) : this.formatDateKey(item.date, true)})` : '';
        return `«${item.title || 'senza titolo'}»${when}`;
    }

    // Un account senza profilo: niente nome, ma dalle statistiche si riconosce (ultimo accesso, dispositivo)
    describeLostUser(uid) {
        const s = ((this.adminData || {}).stats || {})[uid] || {};
        const bits = [];
        if (s.lastActiveAt) bits.push(`ultimo accesso ${new Date(s.lastActiveAt).toLocaleDateString('it-IT')}`);
        if (s.device) bits.push(s.device);
        return `utente cancellato ${String(uid).slice(0, 6)}…${bits.length ? ` (${bits.join(' · ')})` : ''}`;
    }

    // Dati di account che non hanno più un profilo (cancellati da Authentication prima della 0.7.2, utenti di prova)
    // e letture del vecchio formato chatReadStatus/{evento}/{utente}.
    // details = l'elenco leggibile di cosa si toglie (0.8.1: prima c'erano solo i numeri)
    getOrphanReport() {
        const data = this.adminData || {};
        const users = data.users || {};
        const known = (uid) => !!users[uid];
        const empty = { total: 0, summary: '', uids: [], content: {}, details: [] };
        if (Object.keys(users).length === 0) return empty; // senza elenco utenti non si tocca niente
        const uids = new Set();
        const counts = {};
        const count = (label, n = 1) => { counts[label] = (counts[label] || 0) + n; };
        const details = [];
        // Per ogni account senza profilo: tutto quello che ha lasciato, in una riga
        const lost = {}; // uid -> [pezzi]
        const addLost = (uid, piece) => { (lost[uid] = lost[uid] || []).push(piece); };
        [['stats', 'statistiche'], ['presence', 'presenze'], ['bubbles', 'nuvolette'], ['chatReadStatus', 'letture chat'],
         ['approved', 'approvazioni'], ['errors', 'errori'], ['blocked', 'blocchi']].forEach(([node, label]) => {
            Object.entries(data[node] || {}).forEach(([uid, value]) => {
                if (known(uid)) return;
                uids.add(`${node}/${uid}`);
                count(label);
                const n = value && typeof value === 'object' ? Object.keys(value).length : 0;
                const piece = {
                    stats: 'statistiche', presence: `${n} ${n === 1 ? 'presenza' : 'presenze'}`, bubbles: 'nuvoletta',
                    chatReadStatus: `${n} ${n === 1 ? 'lettura' : 'letture'} di chat`, approved: 'approvazione',
                    errors: `${n} ${n === 1 ? 'errore' : 'errori'}`, blocked: 'blocco'
                }[node];
                addLost(uid, piece);
            });
        });
        Object.entries(data.names || {}).forEach(([key, uid]) => {
            if (!known(uid)) { uids.add(`names/${key}`); count('nomi prenotati'); addLost(uid, `nome prenotato «${key}»`); }
        });
        Object.entries(lost).forEach(([uid, pieces]) => {
            // Il vecchio formato chatReadStatus/{evento}/{utente}: la "persona" è in realtà un evento
            const oldFormat = /^evt_/.test(uid);
            details.push({ icon: '👻', text: oldFormat
                ? `Letture chat nel vecchio formato dell'evento ${uid.slice(0, 18)}… (non più usate)`
                : `${this.describeLostUser(uid)}: ${pieces.join(', ')}` });
        });
        // Letture di utenti che ci sono, ma di eventi/proposte che non esistono più (cancellati prima della 0.7.2):
        // le toglie anche la pulizia di quell'utente, ma solo quando riapre l'app
        Object.entries(data.chatReadStatus || {}).forEach(([uid, reads]) => {
            if (!known(uid)) return;
            let n = 0;
            Object.keys(reads || {}).forEach(id => {
                if (!(this.events || {})[id] && !(this.proposals || {})[id]) { uids.add(`chatReadStatus/${uid}/${id}`); count('letture di chat finite'); n++; }
            });
            if (n) details.push({ icon: '💬', text: `${users[uid].name || '?'}: ${n} ${n === 1 ? 'lettura' : 'letture'} di chat di eventi o proposte che non ci sono più` });
        });
        const content = {};
        Object.values(this.events || {}).forEach(event => {
            if (!event || !event.id) return;
            Object.keys(event.participants || {}).forEach(uid => {
                if (!known(uid)) {
                    content[`events/${event.id}/participants/${uid}`] = null; count('iscrizioni');
                    details.push({ icon: '🙋', text: `Iscrizione di un ${this.describeLostUser(uid)} a ${this.describeItem(event)}` });
                }
            });
            if (event.creatorId && !known(event.creatorId)) {
                content[`events/${event.id}/creatorId`] = this.userId; count('eventi senza creatore');
                details.push({ icon: '🔁', text: `${this.isTrip(event) ? 'Viaggio' : 'Evento'} ${this.describeItem(event)} senza creatore: passa a te (non si cancella)` });
            }
        });
        Object.values(this.proposals || {}).forEach(proposal => {
            if (!proposal || !proposal.id) return;
            Object.entries(proposal.votes || {}).forEach(([key, voters]) => {
                Object.keys(voters || {}).forEach(uid => {
                    if (!known(uid)) {
                        content[`proposals/${proposal.id}/votes/${key}/${uid}`] = null; count('voti');
                        details.push({ icon: '👍', text: `Voto di un ${this.describeLostUser(uid)} su «${proposal.title}» per ${this.formatProposalOption(key, true)}` });
                    }
                });
            });
            if (proposal.creatorId && !known(proposal.creatorId)) {
                content[`proposals/${proposal.id}/creatorId`] = this.userId;
                content[`proposals/${proposal.id}/creatorName`] = (this.userName || '').slice(0, 10);
                count('proposte senza creatore');
                details.push({ icon: '🔁', text: `Proposta «${proposal.title}» senza creatore: passa a te (non si cancella)` });
            }
        });
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        const summary = Object.entries(counts).map(([label, n]) => `${n} ${label}`).join(' · ');
        return { total, summary, uids: [...uids], content, details };
    }

    // Elenco per le conferme: al massimo max righe, poi "… e altre N"
    formatDetailLines(details, max = 12) {
        const lines = details.slice(0, max).map(d => `${d.icon} ${d.text}`);
        if (details.length > max) lines.push(`… e altre ${details.length - max} (le vedi tutte nel riquadro 🧹)`);
        return lines.join('\n');
    }

    async adminCleanupOrphans() {
        if (!this.isAdmin) return;
        const report = this.getOrphanReport();
        if (!report.total) return;
        const ok = await this.showConfirmDialog(
            `Togliere i dati rimasti che non servono più (di utenti cancellati o di eventi che non ci sono più)?\n\n` +
            `${this.formatDetailLines(report.details)}\n\n` +
            `Eventi, viaggi e proposte senza creatore passano a te. Non si può annullare.`, '🧹 Pulisci', '#1565c0');
        if (!ok) return;
        const main = {};
        report.uids.forEach(path => { main[path] = null; });
        // A pezzi: se una parte non è permessa (regole non ancora pubblicate) le altre vanno lo stesso
        const parts = [report.content, main].filter(part => Object.keys(part).length);
        let failed = 0;
        for (const part of parts) {
            await database.ref().update(part).catch(error => { failed++; console.warn('Pulizia dati rimasti', error); });
        }
        if (failed) this.showErrorPopup('Una parte della pulizia non è riuscita: controlla che le regole nuove (0.7.2) siano pubblicate.');
        else this.showToast('🧹 Pulizia fatta', 'info');
    }

    setupAdminListeners() {
        document.getElementById('adminBtn').addEventListener('click', () => this.openAdminPanel());
        document.getElementById('adminCloseBtn').addEventListener('click', () => this.closeAdminPanel());
        document.getElementById('adminRefreshBtn').addEventListener('click', async () => {
            await this.loadAdminData();
            this.renderAdminPanel();
        });
        document.querySelectorAll('.admin-tab').forEach(btn => btn.addEventListener('click', () => this.showAdminTab(btn.dataset.tab)));
        document.getElementById('adminModal').addEventListener('click', (e) => {
            if (e.target.id === 'adminModal') this.closeAdminPanel();
        });
        document.getElementById('editCreatorSelect').addEventListener('change', async (e) => {
            const event = this.getEditingEvent();
            const newCreator = e.target.value;
            if (!event || !this.isAdmin || !newCreator || newCreator === event.creatorId) return;
            const ok = await this.showConfirmDialog(`Passare l'evento "${event.title}" a ${this.getParticipantName(newCreator)}? Da quel momento potrà modificarlo solo lui (e l'amministratore).`, 'Passa', 'var(--accent)');
            if (!ok) { e.target.value = event.creatorId || ''; return; }
            database.ref(`events/${event.id}`).update({ creatorId: newCreator })
                .then(() => this.showToast('Creatore cambiato', 'info'))
                .catch(error => {
                    e.target.value = event.creatorId || '';
                    this.notifyWriteError('Cambio del creatore', error);
                });
        });
    }

    // Nel modal di modifica, solo per l'admin: scelta del creatore dell'evento
    renderCreatorSelect(event) {
        const group = document.getElementById('editCreatorGroup');
        const select = document.getElementById('editCreatorSelect');
        if (!group || !select) return;
        group.style.display = this.isAdmin ? 'block' : 'none';
        if (!this.isAdmin) return;
        const options = Object.entries(this.userNames || {})
            .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
            .map(([uid, name]) => `<option value="${this.escapeHtml(uid)}">${this.escapeHtml(name)}</option>`);
        select.innerHTML = (event.creatorId && !this.userNames[event.creatorId] ? '<option value="">(sconosciuto)</option>' : '') + options.join('');
        select.value = event.creatorId || '';
    }

    // Partecipanti, con chi ha creato l'evento sempre per primo (se partecipa)
    getParticipantIds(event) {
        const ids = Object.keys((event && event.participants) || {});
        const creator = event && event.creatorId;
        return creator && ids.includes(creator) ? [creator, ...ids.filter(id => id !== creator)] : ids;
    }

    // Modifica, spostamento ed eliminazione: solo chi ha creato l'evento (come nelle regole Firebase).
    // Un evento senza creatore è in sola lettura per tutti. Iscriversi e scrivere in chat resta permesso.
    canEditEvent(event) {
        if (event && this.isAdmin) return true; // l'amministratore modera tutto
        return !!event && !!event.creatorId && event.creatorId === this.userId;
    }

    // Modal di modifica in sola lettura per chi non è il creatore
    applyEditPermissions(event) {
        const canEdit = this.canEditEvent(event);
        this.canEditCurrentEvent = canEdit;
        ['editTitle', 'editDate', 'editTime', 'editLocation', 'editFee', 'editNotes', 'editCategoryCurrent',
            'editTripTitle', 'editTripOrigin', 'editTripDestination', 'editTripDate', 'editTripEndDate', 'editTripCost', 'editTripMax', 'editTripNeeds'].forEach(id => {
            document.getElementById(id).disabled = !canEdit;
        });
        const show = (id, visible, display = 'inline-block') => {
            document.getElementById(id).style.display = visible ? display : 'none';
        };
        show('editImageToggleBtn', canEdit);
        show('editLinkModifyBtn', canEdit, 'block');
        show('deleteNoteBtn', canEdit);
        const onEventTab = document.getElementById('edit-evento-tab').classList.contains('active');
        show('saveEditBtn', canEdit && onEventTab);
        this.renderExtraFields('edit', this.selectedColor); // campi della categoria: modificabili o sola lettura
        if (!canEdit) {
            this.closeEditImagePanel();
            this.closeCategorySelects();
            document.getElementById('editLinkContainer').style.display = 'flex';
            document.getElementById('editLinkInputContainer').style.display = 'none';
        }
    }

    getEditingEvent() {
        return this.editingNote ? (this.events[this.editingNote.id] || null) : null;
    }

    // ===== 🧹 Pulizia (0.7.2) =====
    // endAt = mezzanotte (ora del telefono) dopo l'ultimo giorno dell'evento o del viaggio: da lì è passato.
    // È un numero perché le regole sanno confrontare i numeri con l'ora del server (now), non le date scritte.
    // Per le date proposte si usa il giorno della data (o della partenza): da quel giorno non si può più votare
    endAtFor(dateKey, endDateKey = null) {
        const [y, m, d] = String(endDateKey || dateKey).split('-').map(Number);
        return new Date(y, m - 1, d + 1).getTime();
    }

    optionEndAt(optionKey) {
        return this.endAtFor(this.parseProposalOptionKey(optionKey).date);
    }

    getServerNow() {
        return Date.now() + (this.serverTimeOffset || 0);
    }

    // endAt giusto per un evento (null se mancano le date)
    expectedEndAt(event) {
        if (!event || !event.date) return null;
        return this.endAtFor(event.date, this.isTrip(event) ? event.endDate : null);
    }

    // Tutto quello che va via insieme a un evento/viaggio o a una proposta (stesso id): immagine, chat,
    // itinerario e programma dei giorni (solo viaggi), letture della chat. Le letture degli altri utenti
    // vanno a parte (extra): con le regole vecchie farebbero fallire tutta la cancellazione
    buildRemovalUpdates(id, { isEvent = true, trip = false } = {}) {
        const updates = {
            [isEvent ? `events/${id}` : `proposals/${id}`]: null,
            [`eventChats/${id}`]: null,
            [`eventImages/${id}`]: null,
            [`chatReadStatus/${this.userId}/${id}`]: null
        };
        if (trip) {
            updates[`itineraries/${id}`] = null;
            updates[`itineraryDays/${id}`] = null;
        }
        const extra = {};
        Object.keys(this.userNames || {}).forEach(uid => {
            if (uid !== this.userId) extra[`chatReadStatus/${uid}/${id}`] = null;
        });
        return { updates, extra };
    }

    // Toglie le letture della chat degli altri utenti per un id che non esiste più (prova e basta)
    removeOthersReads(extra) {
        if (Object.keys(extra).length === 0) return Promise.resolve();
        return database.ref().update(extra).catch(() => {});
    }

    updateEvent(eventId, fields) {
        // Cambiano le date: si aggiorna anche endAt (da quando l'evento è passato)
        if (fields && ('date' in fields || 'endDate' in fields)) {
            const merged = Object.assign({}, this.events[eventId] || {}, fields);
            const endAt = this.expectedEndAt(merged);
            if (endAt) fields = Object.assign({}, fields, { endAt });
        }
        const before = this.events[eventId];
        // 📅 Calendario del telefono (0.9.3): si chiede solo se cambiano davvero data, ritorno o ora (non per note,
        // luogo, titolo, dettagli…) e solo a chi partecipa. Se l'avevo già messo nel calendario da qui si propone di
        // aggiornarlo, altrimenti di aggiungerlo
        const norm = (v) => String(v || '').trim();
        const whenChanged = fields && before && ['date', 'endDate', 'time'].some(f => f in fields && norm(fields[f]) !== norm(before[f]));
        const touchesCalendar = whenChanged && before.participants && before.participants[this.userId];
        return database.ref(`events/${eventId}`).update(fields).then(() => {
            if (touchesCalendar) this.calendarAdd(Object.assign({}, before, fields), true); // aggiorna o aggiungi
        }).catch(error => {
            this.notifyWriteError('Salvataggio dell\'evento', error);
        });
    }

    // ===== 🧹 Pulizia giornaliera (0.7.2) =====
    // Prima: all'apertura ognuno cancellava solo i PROPRI eventi dei mesi precedenti (quelli di chi non apriva
    // più l'app restavano per sempre). Ora la fa chiunque apra la Bacheca, ogni giorno (all'apertura e, se resta
    // aperta, al cambio di giorno). Il primo del giorno trova il lavoro, per gli altri non c'è niente da fare.
    //  - eventi e viaggi finiti (prima di oggi) con immagine, chat, itinerario, programma e letture di tutti;
    //  - date e periodi proposti già passati, con i loro voti (la proposta resta);
    //  - presenze morte (nessun battito da 1 ora) e nuvolette degli omini più vecchie di 1 giorno;
    //  - le proprie letture di chat che non hanno più un evento o una proposta.
    // Le regole permettono a chiunque di cancellare solo ciò che è davvero scaduto (endAt / at < ora del server);
    // l'admin può tutto (serve per i dati salvati prima della 0.7.2, che non hanno endAt)
    startDailyCleanup() {
        if (this.dailyCleanupTimer) return;
        this.runDailyCleanup();
        this.dailyCleanupTimer = setInterval(() => {
            if (this.lastCleanupDay !== this.getDateKey(new Date())) this.runDailyCleanup();
        }, 60 * 60 * 1000);
    }

    async runDailyCleanup() {
        if (!this.userId || !this.isApproved) return;
        this.lastCleanupDay = this.getDateKey(new Date());
        const tasks = [
            ['eventi passati', () => this.cleanupPastEvents()],
            ['date proposte passate', () => this.cleanupPastProposalOptions()],
            ['presenze e nuvolette', () => this.cleanupStalePresence()],
            ['letture delle chat', () => this.cleanupMyOrphanReads()]
        ];
        for (const [what, task] of tasks) {
            try {
                await task();
            } catch (error) {
                console.error(`Pulizia (${what}):`, error);
                this.logError(`Pulizia ${what}: ${error && error.message ? error.message : error}`, 'runDailyCleanup');
            }
        }
    }

    async cleanupPastEvents() {
        const todayKey = this.getDateKey(new Date());
        const now = this.getServerNow();
        for (const event of Object.values(this.events || {})) {
            if (!event || !event.id || !event.date) continue;
            const expected = this.expectedEndAt(event);
            const mine = event.creatorId === this.userId || this.isAdmin;

            if (this.getEventEndKey(event) >= todayKey) {
                // Non ancora passato: chi può modificarlo sistema endAt se manca o è sbagliato (eventi di prima della 0.7.2)
                if (mine && expected && event.endAt !== expected) {
                    await database.ref(`events/${event.id}/endAt`).set(expected).catch(() => {});
                }
                continue;
            }
            // Passato: lo cancella chiunque se endAt dice che è finito; il creatore e l'admin comunque
            const expired = typeof event.endAt === 'number' && event.endAt < now;
            if (!expired && !mine) continue;
            const { updates, extra } = this.buildRemovalUpdates(event.id, { trip: this.isTrip(event) });
            try {
                await database.ref().update(updates);
                await this.removeOthersReads(extra);
            } catch (error) {
                console.warn('Pulizia: evento passato non cancellato', event.id, error && error.code);
            }
        }
    }

    // Date e periodi proposti già passati: non si possono più votare né fissare, quindi si cancellano con i voti
    async cleanupPastProposalOptions() {
        const todayKey = this.getDateKey(new Date());
        const now = this.getServerNow();
        for (const proposal of Object.values(this.proposals || {})) {
            if (!proposal || !proposal.id || proposal.fixedDate) continue;
            const updates = {};
            Object.entries(proposal.dateOptions || {}).forEach(([key, option]) => {
                if (this.parseProposalOptionKey(key).date >= todayKey) return;
                const expired = option && typeof option.endAt === 'number' && option.endAt < now;
                if (!expired && !this.isAdmin) return; // date di prima della 0.7.2 (senza endAt): solo l'admin
                updates[`proposals/${proposal.id}/dateOptions/${key}`] = null;
                updates[`proposals/${proposal.id}/votes/${key}`] = null;
            });
            if (Object.keys(updates).length === 0) continue;
            await database.ref().update(updates).catch(error => {
                console.warn('Pulizia: date passate non cancellate', proposal.id, error && error.code);
            });
        }
    }

    // Presenze rimaste dopo una chiusura senza avviso (nessun battito da 1 ora: la Bacheca non le mostra già
    // dopo 3–15 minuti) e nuvolette più vecchie di 1 giorno (si vedono solo per 8 secondi)
    async cleanupStalePresence() {
        const now = this.getServerNow();
        const [presenceSnap, bubblesSnap] = await Promise.all([
            database.ref('presence').once('value'),
            database.ref('bubbles').once('value')
        ]);
        const removals = [];
        Object.entries(presenceSnap.val() || {}).forEach(([uid, connections]) => {
            Object.entries(connections || {}).forEach(([connectionId, entry]) => {
                if (this.presenceRef && connectionId === this.presenceRef.key) return;
                const at = entry && entry.at;
                if (typeof at !== 'number' || at < now - BacheaCalendar.PRESENCE_DEAD_MS) {
                    removals.push(`presence/${uid}/${connectionId}`);
                }
            });
        });
        Object.entries(bubblesSnap.val() || {}).forEach(([uid, bubble]) => {
            const at = bubble && bubble.at;
            if (typeof at !== 'number' || at < now - BacheaCalendar.BUBBLE_DEAD_MS) removals.push(`bubbles/${uid}`);
        });
        // Una alla volta: se una non è permessa (regole vecchie) le altre vanno lo stesso
        await Promise.all(removals.map(path => database.ref(path).remove().catch(() => {})));
    }

    // Le proprie letture di chat senza più evento né proposta (eliminati o puliti quando l'app era chiusa)
    async cleanupMyOrphanReads() {
        const updates = {};
        Object.keys(this.readStatus || {}).forEach(id => {
            if (!(this.events || {})[id] && !(this.proposals || {})[id]) updates[`chatReadStatus/${this.userId}/${id}`] = null;
        });
        if (Object.keys(updates).length > 0) await database.ref().update(updates);
    }

    updateAllBadges() {
        // Aggiorna i badge di tutti gli eventi visibili
        const noteElements = document.querySelectorAll('[data-event-id]');
        noteElements.forEach(noteEl => {
            const eventId = noteEl.getAttribute('data-event-id');
            if (eventId) {
                this.updateNoteBadge(noteEl, eventId);
                // Aggiorna anche il badge nella lista
                const listEl = document.querySelector(`.event-item[data-event-id="${CSS.escape(eventId)}"]`);
                if (listEl) {
                    this.updateListEventBadge(listEl, eventId);
                }
            }
        });

        // Badge delle proposte "Da fissare"
        this.updateProposalBadges();

        // Aggiorna il badge del pulsante Chat se il modal è aperto
        if (this.editingNote) {
            this.updateChatButtonBadge(this.editingNote.id);
        }

        this.renderNotificationBell();
    }

    // Messaggi non letti: tutto in memoria (messaggi dalle chat ascoltate, letture dal proprio nodo)
    countUnreadMessages(chatId) {
        const messages = (this.chatMessages[chatId] && this.chatMessages[chatId].messages) || {};
        const lastRead = this.getLastRead(chatId);
        return Object.values(messages).filter(message => message && message.timestamp > lastRead).length;
    }

    getUnreadMessageCount(chatId) {
        return Promise.resolve(this.countUnreadMessages(chatId));
    }

    // Messaggi non letti sulla scheda "Partecipanti" (dove c'è la chat), solo per chi partecipa
    updateChatButtonBadge(eventId) {
        const tabBtn = document.getElementById('editParticipantsTabBtn');
        if (!tabBtn) return;

        const isParticipant = this.editParticipantsList && this.editParticipantsList.includes(this.userId);
        if (!isParticipant) {
            tabBtn.textContent = '👥 Partecipanti';
            return;
        }

        this.getUnreadMessageCount(eventId).then(count => {
            tabBtn.textContent = count > 0 ? `👥 Partecipanti 💬${count}` : '👥 Partecipanti';
        });
    }

    updateNoteBadge(noteEl, eventId) {
        // Mostra il badge solo a chi partecipa all'evento
        const isParticipant = this.getParticipantIds(this.events[eventId]).includes(this.userId);

        // Se non sei partecipante, nascondi il badge
        if (!isParticipant) {
            const badge = noteEl.querySelector('.note-badge');
            if (badge) badge.style.display = 'none';
            return;
        }

        this.getUnreadMessageCount(eventId).then(count => {
            const badge = noteEl.querySelector('.note-badge');
            if (badge && count > 0) {
                badge.textContent = count;
                badge.style.display = 'flex';
            } else if (badge) {
                badge.style.display = 'none';
            }
        });
    }

    updateListEventBadge(eventEl, eventId) {
        // Mostra il badge solo a chi partecipa all'evento
        const isParticipant = this.getParticipantIds(this.events[eventId]).includes(this.userId);

        // Se non sei partecipante, nascondi il badge
        if (!isParticipant) {
            const badge = eventEl.querySelector('.list-event-badge');
            if (badge) badge.style.display = 'none';
            return;
        }

        this.getUnreadMessageCount(eventId).then(count => {
            const badge = eventEl.querySelector('.list-event-badge');
            if (badge && count > 0) {
                badge.textContent = count;
                badge.style.display = 'flex';
            } else if (badge) {
                badge.style.display = 'none';
            }
        });
    }

    toggleGifModal() {
        const gifModal = document.getElementById('gifModal');
        gifModal.classList.toggle('active');
    }

    loadColorFilters() {
        const saved = localStorage.getItem('colorFilters');
        if (saved) {
            return JSON.parse(saved);
        }
        // Default: tutti i colori visibili
        return {
            'color-neutral': true,
            'color-yellow': true,
            'color-pink': true,
            'color-green': true,
            'color-blue': true,
            'color-purple': true,
            'color-teal': true,
            'color-orange': true
        };
    }

    saveColorFilters() {
        localStorage.setItem('colorFilters', JSON.stringify(this.visibleColors));
    }

    handleColorFilterChange() {
        document.querySelectorAll('.color-filter').forEach(checkbox => {
            const color = checkbox.dataset.color;
            this.visibleColors[color] = checkbox.checked;
        });
        this.saveColorFilters();
        // Ricarica il calendario e la lista
        this.renderCalendar();
        if (this.isListView) {
            this.renderList();
        }
    }

    isColorVisible(color) {
        return this.visibleColors[color] !== false;
    }

    // ===== 🔍 Barra filtri (0.7.1) =====
    // Categorie (visibleColors, come prima) + filtri rapidi salvati sul dispositivo: {mine: partecipo, created: creati da me}
    getCategories() {
        return [
            { color: 'color-neutral', label: '⚪ Senza categoria', bg: '#764ba2', fg: 'white' },
            { color: 'color-yellow', label: '🍽️ Cena', bg: '#ffd54f', fg: '#333' },
            { color: 'color-pink', label: '👥 Discoteca', bg: '#ff6b9d', fg: 'white' },
            { color: 'color-green', label: '⛹️ Sport', bg: '#81c784', fg: 'white' },
            { color: 'color-blue', label: '🎮 Cinema', bg: '#64b5f6', fg: 'white' },
            { color: 'color-purple', label: '🎵 Concerti', bg: '#26a69a', fg: 'white' },
            { color: 'color-teal', label: '🎭 Teatro', bg: '#b71c1c', fg: 'white' },
            { color: 'color-orange', label: '🏞️ Escursioni', bg: '#ffb74d', fg: 'white' },
            { color: 'color-trip', label: '✈️ Viaggi', bg: '#3949ab', fg: 'white' }
        ];
    }

    loadFilters() {
        try {
            const saved = JSON.parse(localStorage.getItem('eventFilters') || '{}');
            return { mine: saved.mine === true, created: saved.created === true };
        } catch (e) {
            return { mine: false, created: false };
        }
    }

    saveFilters() {
        try { localStorage.setItem('eventFilters', JSON.stringify(this.filters)); } catch (e) { /* storage non disponibile */ }
    }

    hiddenCategoriesCount() {
        return this.getCategories().filter(cat => !this.isColorVisible(cat.color)).length;
    }

    countActiveFilters() {
        const f = this.filters || {};
        return [f.mine, f.created, this.hiddenCategoriesCount() > 0].filter(Boolean).length;
    }

    // Evento o viaggio visibile con categorie e filtri della barra
    isEventVisible(event) {
        if (!event || !this.isColorVisible(event.color)) return false;
        const f = this.filters || {};
        if (f.mine && !this.getParticipantIds(event).includes(this.userId)) return false;
        if (f.created && event.creatorId !== this.userId) return false;
        return true;
    }

    // Proposte nel riquadro Da fissare: categoria, creati da me; "Partecipo" = hai votato
    isProposalVisible(proposal) {
        if (!proposal || !this.isColorVisible(proposal.color)) return false;
        const f = this.filters || {};
        if (f.mine && !this.hasVotedProposal(proposal)) return false;
        if (f.created && proposal.creatorId !== this.userId) return false;
        return true;
    }

    // Dopo ogni modifica: salva, ridisegna calendario o lista (con Da fissare) e la barra
    applyFilters() {
        this.saveFilters();
        this.saveColorFilters();
        this.renderFilterBar();
        this.render();
    }

    resetFilters() {
        this.filters = { mine: false, created: false };
        this.getCategories().forEach(cat => { this.visibleColors[cat.color] = true; });
        this.applyFilters();
    }

    toggleFilterPanel(open) {
        const panel = document.getElementById('filterPanel');
        const btn = document.getElementById('filterToggleBtn');
        const show = open === undefined ? panel.style.display === 'none' : open;
        panel.style.display = show ? 'block' : 'none';
        btn.setAttribute('aria-expanded', show ? 'true' : 'false');
    }

    // Bollini dei filtri attivi (con ✕), numero sul pulsante, stato del pannello
    renderFilterBar() {
        const chips = document.getElementById('filterChips');
        if (!chips) return;
        const f = this.filters;
        const items = [];
        if (f.mine) items.push({ key: 'mine', label: '🙋 Partecipo' });
        if (f.created) items.push({ key: 'created', label: '✏️ Creati da me' });
        const hidden = this.hiddenCategoriesCount();
        if (hidden) items.push({ key: 'categories', label: `🎨 ${hidden} ${hidden === 1 ? 'categoria nascosta' : 'categorie nascoste'}` });
        chips.innerHTML = '';
        items.forEach(item => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'filter-chip';
            chip.dataset.clear = item.key;
            chip.title = 'Togli questo filtro';
            chip.textContent = `${item.label} ✕`;
            chips.appendChild(chip);
        });
        document.getElementById('filterCount').textContent = items.length ? String(items.length) : '';
        document.getElementById('filterResetBtn').style.display = items.length ? '' : 'none';

        // Pannello
        document.querySelectorAll('#filterPanel .filter-opt[data-filter]').forEach(btn => btn.classList.toggle('active', !!f[btn.dataset.filter]));
        const cats = document.getElementById('filterCategories');
        cats.innerHTML = '';
        this.getCategories().forEach(cat => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `filter-cat${this.isColorVisible(cat.color) ? '' : ' off'}`;
            btn.dataset.color = cat.color;
            btn.style.background = cat.bg;
            btn.style.color = cat.fg;
            btn.textContent = cat.label;
            cats.appendChild(btn);
        });
    }

    setupFilterBar() {
        if (!document.getElementById('filterBar')) return;
        document.getElementById('filterToggleBtn').addEventListener('click', () => {
            if (document.getElementById('filterPanel').style.display === 'none') this.trackFeature('filters_open');
            this.toggleFilterPanel();
        });
        document.getElementById('filterPanelClose').addEventListener('click', () => this.toggleFilterPanel(false));
        document.getElementById('filterResetBtn').addEventListener('click', () => { this.trackFeature('filters_reset'); this.resetFilters(); });
        document.getElementById('filterPanelReset').addEventListener('click', () => { this.trackFeature('filters_reset'); this.resetFilters(); });
        // ✕ su un bollino: toglie solo quel filtro
        document.getElementById('filterChips').addEventListener('click', (e) => {
            const chip = e.target.closest('.filter-chip');
            if (!chip) return;
            const key = chip.dataset.clear;
            if (key === 'categories') this.getCategories().forEach(cat => { this.visibleColors[cat.color] = true; });
            else this.filters[key] = false;
            this.applyFilters();
        });
        document.getElementById('filterPanel').addEventListener('click', (e) => {
            const opt = e.target.closest('.filter-opt[data-filter]');
            const cat = e.target.closest('.filter-cat');
            if (opt) {
                this.filters[opt.dataset.filter] = !this.filters[opt.dataset.filter];
                if (this.filters[opt.dataset.filter]) this.trackFeature(`filter_${opt.dataset.filter}`);
            } else if (cat) {
                this.trackFeature('filter_category');
                this.visibleColors[cat.dataset.color] = !this.isColorVisible(cat.dataset.color);
            } else return;
            this.applyFilters();
        });
        this.renderFilterBar();
    }

    // Edit Modal
    updateEditModalContent() {
        // Aggiorna il modal con i dati arrivati da Firebase. Titolo, ora, luogo, note e data
        // non si toccano: l'utente potrebbe star scrivendo, e si salvano solo con "Salva".
        const note = this.getEditingEvent();
        if (!note) return;

        // Aggiorna i partecipanti
        this.editParticipantsList = this.getParticipantIds(note);
        this.renderEditParticipants();
        this.updateChatInputVisibility(this.editParticipantsList);
        this.loadAndDisplayCreatorName(note.creatorId);
        this.renderCreatorSelect(note);

        // Aggiorna il colore
        this.selectedColor = note.color || 'color-yellow';
        const colorRadio = document.querySelector(`input[name="editEventColor"][data-color="${CSS.escape(this.selectedColor || '')}"]`);
        if (colorRadio) {
            colorRadio.checked = true;
        }

        this.updateCategoryDisplay('editCategorySelect');

        // Aggiorna link e immagine
        document.getElementById('editLink').value = note.link || '';
        this.renderEditLink(note.link);
        this.showEditCover(note);
        this.applyEditPermissions(note);
        this.applyTripLook(note);
        this.updateItineraryTab(note); // partecipanti cambiati: chi può scrivere l'itinerario
    }

    openEditModal(eventId) {
        const note = this.events[eventId];
        if (!note) return;
        this.trackFeature(this.isTrip(note) ? 'trip_open' : 'event_open');

        // Chiudi il modal di aggiunta se aperto
        document.getElementById('modal').classList.remove('active');
        document.getElementById('modal').style.display = 'none';

        this.editingNote = { id: eventId, dateKey: note.date };

        this.editOriginal = JSON.parse(JSON.stringify(note)); // com'era l'evento all'apertura del modulo
        document.getElementById('editTitle').value = note.title || '';
        this.setEditDateField(note.date);
        this.fillEditTripFields(note);
        this.updateItineraryTab(note);
        document.getElementById('editTime').value = note.time || '';
        document.getElementById('editLocation').value = note.location || '';
        document.getElementById('editNotes').value = note.notes || '';
        this.setFeeInput('edit', note.fee);
        document.getElementById('editLink').value = note.link || '';

        // Gestisci visualizzazione link
        this.renderEditLink(note.link);

        // Carica il nome del creatore
        this.loadAndDisplayCreatorName(note.creatorId);
        this.renderCreatorSelect(note);

        // Set partecipanti (elenco chiuso a ogni apertura)
        this.editParticipantsList = this.getParticipantIds(note);
        this.setParticipantsListOpen(false);
        this.renderEditParticipants();

        // Set colore - mantieni il colore originale come default
        this.resetExtraFields('edit', note.extra); // campi della categoria salvati (0.9.0)
        this.selectedColor = note.color || 'color-yellow';
        const colorRadio = document.querySelector(`input[name="editEventColor"][data-color="${CSS.escape(this.selectedColor || '')}"]`);
        if (colorRadio) {
            colorRadio.checked = true;
        }

        this.updateCategoryDisplay('editCategorySelect');
        this.closeCategorySelects();

        // Pannello immagine chiuso: si apre con la matita
        this.closeEditImagePanel();

        // Parti dal gradiente viola, poi carica l'immagine se esiste
        const coverContainer = document.getElementById('eventCoverContainer');
        coverContainer.style.backgroundImage = 'none';
        coverContainer.style.backgroundAttachment = 'fixed';
        // Mantieni sempre una min-height per mostrare il gradiente viola
        coverContainer.style.minHeight = '120px';
        this.showEditCover(note);

        // Carica e visualizza i messaggi della chat
        this.loadAndDisplayChatMessages(note.id);

        // Aggiorna il badge dei messaggi non letti
        this.updateChatButtonBadge(note.id);

        // Nascondi il form di invio se non sei partecipante
        this.updateChatInputVisibility(this.editParticipantsList);

        this.applyEditPermissions(note);
        this.applyTripLook(note);

        document.getElementById('editModal').classList.add('active');
        document.getElementById('editModal').style.display = 'flex';
        document.querySelector('#editModal .modal-content').scrollTop = 0; // finestra a misura fissa: si riparte dall'inizio
    }

    loadAndDisplayChatMessages(eventId) {
        try {
            const chatRef = database.ref(`eventChats/${eventId}/messages`);

            // Rimuovi il vecchio listener se esiste
            if (this.chatListener) {
                chatRef.off('value', this.chatListener);
            }

            this.currentChat = null;

            // Crea un nuovo listener per aggiornamenti real-time
            this.chatListener = chatRef.on('value', (snapshot) => {
                const messagesContainer = document.getElementById('chatMessagesContainer');
                if (!messagesContainer) return; // Se il container non esiste, esci

                messagesContainer.innerHTML = '';
                this.currentChat = null;

                if (!snapshot.exists()) {
                    messagesContainer.innerHTML = '<div style="text-align: center; color: #999; padding: 20px;">Nessun messaggio ancora. Inizia una conversazione!</div>';

                    // Se non ci sono messaggi, aggiorna i badge
                    if (this.editingNote) {
                        this.updateChatButtonBadge(this.editingNote.id);
                        this.updateCalendarBadge(this.editingNote.id);
                    }
                    return;
                }

                // Ultima lettura dalla memoria (separatore "Nuovi messaggi")
                const lastReadTimestamp = this.getLastRead(eventId);
                this.currentChat = { eventId, messages: snapshot.val(), lastReadTimestamp };
                messagesContainer.innerHTML = '';
                this.renderChatInto(messagesContainer, snapshot.val(), lastReadTimestamp, this.editParticipantsList, true, eventId);

                // Aggiorna i badge quando i messaggi cambiano
                if (this.editingNote) {
                    this.updateChatButtonBadge(this.editingNote.id);
                    // Aggiorna il badge nel calendario
                    this.updateCalendarBadge(this.editingNote.id);
                }
            });
        } catch (error) {
            console.error('Errore caricamento messaggi chat:', error);
        }
    }

    // Disegna i messaggi di una chat (eventi e proposte): gruppi per mittente e separatore "Nuovi messaggi"
    // participantIds: se indicato (chat degli eventi), chi non è tra i partecipanti è scritto in grigio.
    // Il grigio non è nella tavolozza degli utenti, quindi non si confonde con nessuno.
    renderChatInto(messagesContainer, messages, lastReadTimestamp, participantIds = null, scrollToBottom = true, chatId = null) {
        const messageIds = Object.keys(messages).sort((a, b) => messages[a].timestamp - messages[b].timestamp);

        // Accorpa messaggi consecutivi dello stesso utente
        let groupedMessages = [];
        let currentGroup = null;

        messageIds.forEach(msgId => {
            const msg = messages[msgId];

            if (!currentGroup || currentGroup.deviceId !== msg.deviceId) {
                // Nuovo utente, crea un nuovo gruppo
                if (currentGroup) {
                    groupedMessages.push(currentGroup);
                }
                currentGroup = {
                    deviceId: msg.deviceId,
                    name: msg.name,
                    texts: [msg.text],
                    ids: [msgId],
                    timestamp: msg.timestamp
                };
            } else {
                // Stesso utente, aggiungi il testo al gruppo
                currentGroup.texts.push(msg.text);
                currentGroup.ids.push(msgId);
            }
        });

        if (currentGroup) {
            groupedMessages.push(currentGroup);
        }

        // Visualizza i gruppi di messaggi con separatore
        let separatorAdded = false;
        let separatorElement = null;
        groupedMessages.forEach(group => {
            // Aggiungi il separatore prima del primo messaggio non letto
            if (!separatorAdded && group.timestamp > lastReadTimestamp) {
                const separatorEl = document.createElement('div');
                separatorEl.style.cssText = `
                    width: 100%;
                    height: 2px;
                    background: linear-gradient(to right, transparent, var(--accent), transparent);
                    margin: 12px 0;
                    position: relative;
                `;
                const labelEl = document.createElement('div');
                labelEl.style.cssText = `
                    text-align: center;
                    font-size: 0.75rem;
                    color: var(--accent);
                    margin-top: -10px;
                    margin-bottom: 12px;
                `;
                labelEl.textContent = 'Nuovi messaggi';
                messagesContainer.appendChild(separatorEl);
                messagesContainer.appendChild(labelEl);
                separatorElement = separatorEl;
                separatorAdded = true;
            }

            const isYou = group.deviceId === this.userId;
            const messageEl = document.createElement('div');
            messageEl.style.cssText = `
                display: flex;
                flex-direction: column;
                align-items: ${isYou ? 'flex-end' : 'flex-start'};
                gap: 4px;
            `;

            // Ogni persona ha il suo colore: si vede subito se scrive sempre la stessa.
            // Chi ha lasciato l'evento ("Non posso più") resta, ma in grigio
            const hasLeft = Array.isArray(participantIds) && !participantIds.includes(group.deviceId);
            const color = hasLeft ? { bg: '#e0e0e0', text: '#757575' } : this.getUserColor(group.deviceId);
            const bubbleEl = document.createElement('div');
            bubbleEl.style.cssText = `
                max-width: 70%;
                padding: 10px 14px;
                word-wrap: break-word;
                font-size: 0.95rem;
                white-space: pre-wrap;
                background: ${color.bg};
                color: ${color.text};
                border-radius: ${isYou ? '18px 18px 4px 18px' : '18px 18px 18px 4px'};
            `;
            if (this.isAdmin && chatId) {
                // Amministratore: ogni messaggio ha il suo cestino per cancellarlo
                group.texts.forEach((text, i) => {
                    const row = document.createElement('div');
                    row.style.cssText = 'display: flex; gap: 6px; align-items: flex-start; justify-content: space-between;';
                    const textEl = document.createElement('span');
                    textEl.textContent = text;
                    const delBtn = document.createElement('button');
                    delBtn.type = 'button';
                    delBtn.textContent = '🗑️';
                    delBtn.title = 'Cancella questo messaggio (amministratore)';
                    delBtn.style.cssText = 'background: none; border: none; cursor: pointer; padding: 0; font-size: 0.8rem; opacity: 0.7;';
                    delBtn.addEventListener('click', () => this.adminDeleteMessage(chatId, group.ids[i], text));
                    row.appendChild(textEl);
                    row.appendChild(delBtn);
                    bubbleEl.appendChild(row);
                });
            } else {
                bubbleEl.textContent = group.texts.join('\n');
            }

            const nameEl = document.createElement('div');
            nameEl.style.cssText = `font-size: 0.75rem; font-weight: 600; color: ${hasLeft ? '#9e9e9e' : color.bg}; ${isYou ? 'text-align: right;' : 'text-align: left;'}`;
            nameEl.textContent = (isYou ? `${group.name} (tu)` : group.name) + (hasLeft ? ' · non partecipa più' : '');

            messageEl.appendChild(nameEl);
            messageEl.appendChild(bubbleEl);
            messagesContainer.appendChild(messageEl);
        });

        // Scroll al fondo (non quando si ridisegna solo per i partecipanti)
        if (!scrollToBottom) return;
        setTimeout(() => {
            messagesContainer.scrollTop = messagesContainer.scrollHeight;
            // Assicurati che lo scroll avvenga anche se il container non è ancora renderizzato
            setTimeout(() => {
                messagesContainer.scrollTop = messagesContainer.scrollHeight;
            }, 50);
        }, 150);
    }

    markChatAsRead(eventId) {
        // Aggiorna il timestamp quando apri la chat
        const status = { lastReadTimestamp: Date.now() };
        this.readStatus[eventId] = status; // subito in memoria, prima della risposta di Firebase
        database.ref(`chatReadStatus/${this.userId}/${eventId}`).set(status)
            .catch(error => this.notifyWriteError('Segnare i messaggi come letti', error));
    }

    updateCalendarBadge(eventId) {
        // Trova il post-it nel calendario e aggiorna il badge
        const noteEl = document.querySelector(`[data-event-id="${CSS.escape(eventId)}"]`);
        if (noteEl) {
            this.updateNoteBadge(noteEl, eventId);
        }
    }

    updateChatInputVisibility(participants) {
        const isParticipant = participants && participants.includes(this.userId);
        const inputContainer = document.getElementById('chatInputContainer');
        if (inputContainer) {
            inputContainer.style.display = isParticipant ? 'flex' : 'none';
            if (!isParticipant) {
                // Rimuovi il vecchio messaggio se esiste
                const oldPlaceholder = inputContainer.parentElement.querySelector('.chat-not-participant-message');
                if (oldPlaceholder) {
                    oldPlaceholder.remove();
                }
                // Aggiungi il nuovo messaggio solo se non è partecipante
                const placeholder = document.createElement('div');
                placeholder.className = 'chat-not-participant-message';
                placeholder.style.cssText = 'text-align: center; color: #999; padding: 10px;';
                placeholder.textContent = 'Solo i partecipanti possono inviare messaggi';
                inputContainer.parentElement.appendChild(placeholder);
            } else {
                // Se è partecipante, rimuovi il messaggio
                const oldPlaceholder = inputContainer.parentElement.querySelector('.chat-not-participant-message');
                if (oldPlaceholder) {
                    oldPlaceholder.remove();
                }
            }
        }
    }

    async loadAndDisplayCreatorName(creatorId) {
        const el = document.getElementById('creatorNameDisplay');
        el.textContent = creatorId ? await this.resolveUserName(creatorId) : 'Sconosciuto';
    }

    closeEditModal() {
        this.clearFieldErrors(); // gli avvisi sui campi non restano per la prossima apertura
        // Marca la chat come letta quando chiudi il modal (dopo aver letto i messaggi)
        if (this.editingNote && this.getEditingEvent()) {
            this.markChatAsRead(this.editingNote.id);

            // Aggiorna i badge dopo aver marcato come letto
            setTimeout(() => {
                this.updateAllBadges();
            }, 100);
        }

        // Rimuovi il listener della chat (anche se l'evento è stato eliminato)
        if (this.chatListener && this.editingNote) {
            database.ref(`eventChats/${this.editingNote.id}/messages`).off('value', this.chatListener);
            this.chatListener = null;
        }
        this.stopItinerary();
        document.getElementById('editItineraryTabBtn').style.display = 'none';

        // Pulisci i campi del form
        document.getElementById('editTitle').value = '';
        document.getElementById('editTime').value = '';
        document.getElementById('editLocation').value = '';
        document.getElementById('editNotes').value = '';
        document.getElementById('editLink').value = '';
        document.getElementById('chatMessageInput').value = '';
        document.getElementById('chatMessagesContainer').innerHTML = '';
        this.editParticipantsList = [];

        // Resetta i tab del modal di modifica
        const editModal = document.getElementById('editModal');
        editModal.querySelectorAll('.modal-tab').forEach(tab => tab.classList.remove('active'));
        editModal.querySelectorAll('.modal-tab-content').forEach(content => content.classList.remove('active'));
        // Attiva il primo tab
        editModal.querySelector('.modal-tab').classList.add('active');
        editModal.querySelector('.modal-tab-content').classList.add('active');

        document.getElementById('editModal').classList.remove('active');
        document.getElementById('editModal').style.display = 'none';
        this.closeModal(); // Chiudi anche il modal di aggiunta se aperto
        this.editingNote = null;
    }

    async sendChatMessage() {
        if (!this.editingNote) return;

        const messageText = document.getElementById('chatMessageInput').value.trim();
        if (!messageText) return;

        const eventId = this.editingNote.id;

        try {
            const messageRef = database.ref(`eventChats/${eventId}/messages`).push();
            const messageId = messageRef.key;

            await messageRef.set({
                deviceId: this.userId,
                name: this.userName,
                text: messageText,
                timestamp: new Date().getTime()
            });
            this.recordStat('messagesSent');

            // Pulisci l'input
            document.getElementById('chatMessageInput').value = '';
            // Il listener su Firebase carica i messaggi automaticamente
        } catch (error) {
            this.notifyWriteError('Invio del messaggio', error);
        }
    }

    // Campo Data del modal di modifica: si può spostare solo da domani in poi
    setEditDateField(dateKey) {
        const dateInput = document.getElementById('editDate');
        dateInput.value = dateKey;
        dateInput.min = this.getTomorrowKey();
    }

    async saveEditedNote() {
        const current = this.getEditingEvent();
        if (!current || !this.canEditEvent(current)) return;
        if (this.isTrip(current)) return this.saveEditedTrip(current); // il viaggio ha i suoi campi

        const title = document.getElementById('editTitle').value.trim();
        const dateKey = current.date;
        const newDateKey = document.getElementById('editDate').value || dateKey;
        const isMoving = newDateKey !== dateKey;

        // Controllo di tutti i campi (in modifica, un campo facoltativo sbagliato resta com'era)
        const required = [];
        const optional = [];
        if (!title) required.push({ id: 'editTitle', label: 'Nome evento', message: 'è vuoto: scrivi come si chiama l\'evento' });
        if (isMoving && !this.isFutureDateKey(newDateKey)) required.push({ id: 'editDate', label: 'Data', message: 'un evento si sposta solo da domani in poi' });
        const fee = this.checkFee(document.getElementById('editFee').value);
        if (fee.error) optional.push({ id: 'editFee', label: 'Quota', message: fee.error, without: 'cambiare la quota (resta quella di prima)' });
        const link = this.checkLink(document.getElementById('editLink').value);
        if (link.error) optional.push({
            id: 'editLink', anchor: 'editLinkInputContainer', label: 'Link', message: link.error, without: 'cambiare il link (resta quello di prima)',
            show: () => {
                document.getElementById('editLinkContainer').style.display = 'none';
                document.getElementById('editLinkInputContainer').style.display = 'flex';
            }
        });
        const pendingImage = this.pendingImageUrlProblem('editImageUrl', 'editImageUrlInputContainer', 'editImagePanel', 'cambiare l\'immagine');
        if (pendingImage) optional.push(pendingImage);
        const originalExtra = (this.editOriginal && this.editOriginal.extra) || {};
        const extra = this.readExtraFields('edit', this.selectedColor, optional, originalExtra); // campi della categoria (0.9.0)
        if (!await this.checkFormFields(required, optional, 'salvare')) return;
        document.getElementById('editImageUrl').value = '';

        // Solo i campi del modal: partecipanti, immagine e creatore restano come sono su Firebase
        const fields = {
            title: title,
            time: document.getElementById('editTime').value.trim(),
            location: document.getElementById('editLocation').value.trim(),
            notes: document.getElementById('editNotes').value.trim(),
            fee: fee.error ? (current.fee || 0) : fee.value, // 0 = Gratis
            color: this.selectedColor,
            link: link.error ? (current.link || '') : link.value
        };
        // Solo ciò che è stato cambiato in questo modulo (vedi keepChangedFields)
        const changed = this.keepChangedFields(fields, this.editOriginal, { fee: 0, color: 'color-yellow' });
        if (!this.sameExtra(extra, originalExtra)) changed.extra = Object.keys(extra).length ? extra : null;
        if (isMoving) changed.date = newDateKey;
        if (!Object.keys(changed).length) {
            this.closeEditModal();
            setTimeout(() => this.showSuccessPopup('Nessuna modifica da salvare'), 100);
            return;
        }

        this.updateEvent(current.id, changed);
        this.closeEditModal();
        const message = isMoving
            ? `Evento spostato a ${this.formatDateKey(newDateKey)}`
            : 'Evento modificato con successo!';
        setTimeout(() => this.showSuccessPopup(message), 100);
    }

    async deleteCurrentNote() {
        if (!this.editingNote || !this.canEditEvent(this.getEditingEvent())) return;

        const confirmed = await this.showConfirmDialog('Sei sicuro di voler eliminare questo evento?');
        if (!confirmed) return;

        // Chiudo prima il modal: chi elimina non deve vedere "l'evento è stato eliminato"
        const eventId = this.editingNote.id;
        this.closeEditModal();
        this.deleteNote(eventId).then(() => this.showSuccessPopup('Evento eliminato'));
    }

    // Eventi da fissare: proposte senza data, salvate in proposals/{id} (separate da events).
    //   proposals/{id}: {id, title, time, location, notes, color, creatorId, creatorName, createdAt,
    //                    dateOptions/{YYYY-MM-DD}: {addedBy, createdAt},
    //                    votes/{YYYY-MM-DD}/{voterKey}: {name, deviceId}}
    // Ogni scrittura tocca un solo percorso, così voti contemporanei non si sovrascrivono.
    // Chi ha votato può fissare una data: la proposta diventa un evento normale con lo stesso id.

    setupProposalListeners() {
        document.getElementById('proposalCreateForm').addEventListener('submit', (e) => this.createProposal(e));
        document.getElementById('proposalCreateCancelBtn').addEventListener('click', () => {
            if (this.editingProposalId) {
                const proposalId = this.editingProposalId;
                this.editingProposalId = null;
                this.proposalImageData = null;
                this.proposalImageRemoved = false;
                this.openProposalView(proposalId);
            } else {
                this.closeProposalModal();
            }
        });
        document.getElementById('proposalEditBtn').addEventListener('click', () => this.openProposalEdit());
        document.getElementById('proposalCloseBtn').addEventListener('click', () => this.closeProposalModal());
        document.getElementById('proposalAddDateBtn').addEventListener('click', () => this.addProposalDate());
        document.getElementById('proposalAddTripDateBtn').addEventListener('click', () => this.addProposalDate());
        document.getElementById('proposalDeleteBtn').addEventListener('click', () => this.deleteProposal());

        // Schede Date / Chat
        document.querySelectorAll('.proposal-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                if (tab.dataset.pane === 'proposalChatPane') this.trackFeature('proposal_chat');
                this.showProposalPane(tab.dataset.pane);
            });
        });

        // Chat della proposta
        document.getElementById('proposalChatSendBtn').addEventListener('click', () => this.sendProposalChatMessage());
        document.getElementById('proposalChatInput').addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.sendProposalChatMessage();
            }
        });

        const proposalModal = document.getElementById('proposalModal');
        proposalModal.addEventListener('click', (e) => {
            if (e.target === proposalModal) this.closeProposalModal();
        });
    }

    listenProposals() {
        database.ref('proposals').on('value', (snapshot) => {
            this.proposals = snapshot.val() || {};
            const firstProposals = !this.proposalsLoaded;
            this.proposalsLoaded = true;
            if (firstProposals) this.startDailyCleanup(); // ora eventi e proposte ci sono tutti
            this.syncChatListeners(); // voti e proposte cambiati: chat da ascoltare o da lasciare
            if (!this.storedImagesPruned) { // una volta per apertura: via le immagini salvate che non servono più
                this.storedImagesPruned = true;
                setTimeout(() => this.pruneStoredImages(), 5000);
            }
            this.renderProposals();
            this.scheduleNotificationCheck();

            if (this.openProposalId) {
                if (this.proposals[this.openProposalId] && this.proposals[this.openProposalId].id) {
                    // Durante la modifica non si ridisegna il dettaglio (sovrascriverebbe il form)
                    if (!this.editingProposalId) this.renderProposalView();
                } else {
                    // Fissata o eliminata da un altro utente mentre era aperta
                    this.closeProposalModal();
                    this.showSuccessPopup('Questa proposta è stata fissata o eliminata');
                }
            }
        });
    }

    // Identifica l'account: lo stesso utente su più dispositivi vota una volta sola
    getVoterKey() {
        return this.userId;
    }

    isFutureDateKey(dateKey) {
        return dateKey > this.getDateKey(new Date()); // YYYY-MM-DD si confronta come stringa
    }

    getTomorrowKey() {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        return this.getDateKey(tomorrow);
    }

    formatDateKey(dateKey, short = false) {
        const [year, month, day] = dateKey.split('-').map(Number);
        const options = short
            ? { weekday: 'short', day: 'numeric', month: 'short' }
            : { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
        const text = new Date(year, month - 1, day).toLocaleDateString('it-IT', options);
        return text.charAt(0).toUpperCase() + text.slice(1);
    }

    // Date proposte in ordine cronologico, con i votanti
    // Opzione proposta: chiave "YYYY-MM-DD" (solo data) o "YYYY-MM-DD_HHMM" (data e ora).
    // La chiave identifica l'opzione sia in dateOptions sia in votes.
    proposalOptionKey(date, time) {
        return time ? `${date}_${time.replace(':', '')}` : date;
    }

    parseProposalOptionKey(key) {
        const date = key.slice(0, 10);
        if (key.charAt(10) === '~') return { date, time: '', endDate: key.slice(11, 21) }; // periodo di un viaggio
        const time = key.length >= 15 ? `${key.slice(11, 13)}:${key.slice(13, 15)}` : '';
        return { date, time };
    }

    formatProposalOption(key, short = false) {
        const { date, time, endDate } = this.parseProposalOptionKey(key);
        if (endDate) return this.formatTripRange({ date, endDate });
        return this.formatDateKey(date, short) + (time ? ` · 🕐 ${time}` : '');
    }

    getProposalOptions(proposal) {
        const votes = proposal.votes || {};
        return Object.keys(proposal.dateOptions || {}).sort().map(key => {
            const { date, time } = this.parseProposalOptionKey(key);
            const voters = Object.entries(votes[key] || {}).map(([voterKey, vote]) => ({ key: voterKey, ...vote }));
            return { key, date, time, voters, count: voters.length, isFuture: this.isFutureDateKey(date) };
        });
    }

    // Data futura con più voti (a parità, la più vicina)
    getBestProposalOption(proposal) {
        let best = null;
        this.getProposalOptions(proposal).forEach(option => {
            if (option.isFuture && option.count > 0 && (!best || option.count > best.count)) {
                best = option;
            }
        });
        return best;
    }

    // Date più votate, con i pari merito: solo date future con almeno un voto
    getTopProposalOptions(proposal) {
        const future = this.getProposalOptions(proposal).filter(option => option.isFuture && option.count > 0);
        const max = Math.max(0, ...future.map(option => option.count));
        return future.filter(option => option.count === max && max > 0);
    }

    // Date che il creatore può fissare:
    // - si parte dalle più votate (pari merito compresi);
    // - se il creatore ne ha votata qualcuna, solo quelle che ha votato;
    // - se non ne ha votata nessuna, tutte le più votate.
    getFixableProposalOptions(proposal) {
        const top = this.getTopProposalOptions(proposal);
        const withCreator = top.filter(option => option.voters.some(v => v.key === proposal.creatorId));
        return withCreator.length > 0 ? withCreator : top;
    }

    hasVotedProposal(proposal) {
        const voterKey = this.getVoterKey();
        return Object.values(proposal.votes || {}).some(dateVotes => dateVotes && dateVotes[voterKey]);
    }

    isProposalCreator(proposal) {
        return proposal.creatorId === this.userId;
    }

    renderProposals() {
        const proposals = Object.values(this.proposals || {})
            .filter(p => p && p.id && this.isProposalVisible(p))
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        ['proposalsBanner', 'proposalsSection'].forEach(containerId => {
            const container = document.getElementById(containerId);
            if (container) this.fillProposalsContainer(container, proposals);
        });
    }

    // 🗳️ Da fissare a striscia (0.7.2): prima c'era una scheda alta per ogni proposta, una sotto l'altra,
    // e con tante proposte calendario e lista finivano in basso. Ora le proposte sono schede piccole
    // su una sola riga che scorre di lato: il riquadro ha sempre la stessa altezza
    fillProposalsContainer(container, proposals) {
        // Il riquadro si ridisegna a ogni cambiamento: la striscia resta dov'era stata fatta scorrere
        const oldStrip = container.querySelector('.ps-strip');
        const scrollLeft = oldStrip ? oldStrip.scrollLeft : 0;
        container.innerHTML = '';

        const box = document.createElement('div');
        box.className = 'proposals-box';

        const header = document.createElement('div');
        header.className = 'ps-head';
        const label = document.createElement('span');
        label.className = 'ps-title';
        label.textContent = `🗳️ Da fissare (${proposals.length})`;
        const newBtn = document.createElement('button');
        newBtn.type = 'button';
        newBtn.className = 'ps-new';
        newBtn.style.background = 'var(--accent)';
        // Scritta lunga (PC) e corta (telefono): la sceglie il CSS, così vale anche se lo schermo cambia dopo il disegno
        newBtn.innerHTML = '➕ Evento<span class="ps-long"> senza data</span>';
        newBtn.title = 'Evento senza data';
        newBtn.addEventListener('click', () => this.openProposalCreate());
        const newTripBtn = document.createElement('button');
        newTripBtn.type = 'button';
        newTripBtn.className = 'ps-new';
        newTripBtn.style.background = '#3949ab';
        newTripBtn.innerHTML = '✈️ Viaggio<span class="ps-long"> senza data</span>';
        newTripBtn.title = 'Viaggio senza data';
        newTripBtn.addEventListener('click', () => this.openTripProposalCreate());
        const buttons = document.createElement('div');
        buttons.className = 'ps-buttons';
        buttons.appendChild(newBtn);
        buttons.appendChild(newTripBtn);
        header.appendChild(label);
        header.appendChild(buttons);
        box.appendChild(header);

        if (proposals.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ps-empty';
            empty.textContent = 'Nessuna proposta: quando non sapete ancora il giorno, creane una';
            box.appendChild(empty);
            container.appendChild(box);
            return;
        }

        const categoryColors = {
            'color-neutral': '#764ba2', 'color-yellow': '#ffd54f', 'color-pink': '#ff6b9d', 'color-green': '#81c784',
            'color-blue': '#64b5f6', 'color-purple': '#26a69a', 'color-teal': '#b71c1c', 'color-orange': '#ffb74d',
            'color-trip': '#3949ab'
        };

        const strip = document.createElement('div');
        strip.className = 'ps-strip';

        proposals.forEach(proposal => {
            const tripProposal = this.isTripProposal(proposal);
            const best = this.getBestProposalOption(proposal);
            const optionsCount = Object.keys(proposal.dateOptions || {}).length;
            const voted = this.hasVotedProposal(proposal);
            const tied = this.getTopProposalOptions(proposal).length;

            // Riga 1: la data (o il periodo) più votata; riga 2: voti, quante date e se hai votato
            let main = tripProposal ? 'Nessun periodo proposto' : 'Nessuna data proposta';
            if (best && tied > 1) main = `⭐ ${tied} ${tripProposal ? 'periodi' : 'date'} a pari merito`;
            else if (best) main = `⭐ ${this.formatProposalOption(best.key, true)}`;
            else if (optionsCount > 0) main = 'Nessun voto ancora';

            const parts = [];
            if (best) parts.push(`${best.count} ${best.count === 1 ? 'voto' : 'voti'}`);
            if (optionsCount > 0) {
                parts.push(tripProposal ? `${optionsCount} ${optionsCount === 1 ? 'periodo' : 'periodi'}`
                                        : `${optionsCount} ${optionsCount === 1 ? 'data' : 'date'}`);
            }
            let status = '';
            if (voted) status = '<span class="ps-voted">✓ hai votato</span>';
            else if (optionsCount > 0) status = '<span class="ps-tovote">da votare</span>';
            else status = tripProposal ? 'proponi un periodo' : 'proponi una data';
            const second = [this.escapeHtml(parts.join(' · ')), status].filter(Boolean).join(' · ');

            const card = document.createElement('div');
            card.className = 'ps-card';
            card.style.borderColor = categoryColors[proposal.color] || '#999';
            card.setAttribute('data-proposal-id', proposal.id);
            card.setAttribute('role', 'button');
            card.tabIndex = 0;
            card.title = `${proposal.title} — ${main.replace(/^⭐ /, '')}`;
            card.innerHTML = `
                <span class="proposal-badge" style="display: none;"></span>
                <div class="ps-card-title">${tripProposal ? '✈️ ' : ''}${this.escapeHtml(proposal.title)}</div>
                <div class="ps-card-line">${this.escapeHtml(main)}</div>
                <div class="ps-card-line">${second}</div>
            `;
            card.addEventListener('click', () => this.openProposalView(proposal.id));
            card.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.openProposalView(proposal.id); }
            });
            strip.appendChild(card);
        });

        box.appendChild(strip);
        container.appendChild(box);
        strip.scrollLeft = scrollLeft;
        this.setupStripDrag(strip);
        this.updateProposalBadges();
    }

    // Dal PC la striscia si trascina col mouse (sul telefono scorre già col dito; la rotellina con Maiusc
    // e il touchpad funzionano da soli). Dopo un trascinamento il clic non apre la proposta
    setupStripDrag(strip) {
        let startX = 0, startScroll = 0, down = false, moved = false;
        strip.addEventListener('pointerdown', (e) => {
            if (e.pointerType !== 'mouse' || e.button !== 0) return;
            down = true; moved = false;
            startX = e.clientX; startScroll = strip.scrollLeft;
        });
        strip.addEventListener('pointermove', (e) => {
            if (!down) return;
            const dx = e.clientX - startX;
            if (!moved && Math.abs(dx) > 5) {
                moved = true;
                strip.classList.add('dragging');
                try { strip.setPointerCapture(e.pointerId); } catch (err) { /* niente */ }
            }
            if (moved) strip.scrollLeft = startScroll - dx;
        });
        const end = () => {
            if (!down) return;
            down = false;
            strip.classList.remove('dragging');
        };
        strip.addEventListener('pointerup', end);
        strip.addEventListener('pointercancel', end);
        strip.addEventListener('click', (e) => {
            if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; }
        }, true);
    }

    showProposalModal() {
        const modal = document.getElementById('proposalModal');
        modal.classList.add('active');
        modal.style.display = 'flex';
        modal.querySelector('.modal-content').scrollTop = 0; // finestra a misura fissa: si riparte dall'inizio
    }

    closeProposalChat() {
        if (this.proposalChatRef) {
            this.proposalChatRef.off('value', this.proposalChatListener);
            this.proposalChatRef = null;
            this.proposalChatListener = null;
        }
    }

    closeProposalModal() {
        this.clearFieldErrors(); // gli avvisi sui campi non restano per la prossima apertura
        const modal = document.getElementById('proposalModal');
        modal.classList.remove('active');
        modal.style.display = 'none';
        this.editingProposalId = null;

        // Chiude la chat: se è stata aperta, i messaggi contano come letti
        if (this.proposalChatRef) {
            this.proposalChatRef.off('value', this.proposalChatListener);
            this.proposalChatRef = null;
            this.proposalChatListener = null;
        }
        if (this.openProposalId && this.proposalChatSeen) {
            this.markChatAsRead(this.openProposalId);
            setTimeout(() => this.updateProposalBadges(), 300);
        }
        this.proposalChatSeen = false;
        document.getElementById('proposalChatInput').value = '';
        document.getElementById('proposalChatMessages').innerHTML = '';

        this.openProposalId = null;
    }

    showProposalPane(paneId) {
        ['proposalDatesPane', 'proposalChatPane'].forEach(id => {
            document.getElementById(id).style.display = id === paneId ? 'block' : 'none';
        });
        document.querySelectorAll('.proposal-tab').forEach(tab => {
            const active = tab.dataset.pane === paneId;
            tab.style.background = active ? 'rgba(255, 255, 255, 0.95)' : 'rgba(255, 255, 255, 0.4)';
            tab.style.color = active ? 'var(--accent)' : '#333';
        });

        if (paneId === 'proposalChatPane') {
            this.proposalChatSeen = true;
            const messagesContainer = document.getElementById('proposalChatMessages');
            messagesContainer.scrollTop = messagesContainer.scrollHeight;
            document.getElementById('proposalChatInput').focus();
        }
    }

    // Stessa chat degli eventi (eventChats/{id}): quando la data viene fissata, l'evento ha lo stesso id
    listenProposalChat(proposalId) {
        const messagesContainer = document.getElementById('proposalChatMessages');
        messagesContainer.innerHTML = '';

        if (this.proposalChatRef) {
            this.proposalChatRef.off('value', this.proposalChatListener);
        }
        this.proposalChatRef =database.ref(`eventChats/${proposalId}/messages`);
        this.proposalChatListener = this.proposalChatRef.on('value', (snapshot) => {
            if (this.openProposalId !== proposalId) return;

            const count = snapshot.exists() ? Object.keys(snapshot.val()).length : 0;
            document.getElementById('proposalChatTabBtn').textContent = count > 0 ? `💬 Chat (${count})` : '💬 Chat';

            if (!snapshot.exists()) {
                messagesContainer.innerHTML = '<div style="text-align: center; color: #999; padding: 20px;">Nessun messaggio ancora. Scrivi quando puoi esserci!</div>';
                return;
            }

            if (this.openProposalId !== proposalId) return;
            messagesContainer.innerHTML = '';
            this.renderChatInto(messagesContainer, snapshot.val(), this.getLastRead(proposalId), null, true, proposalId);
        });
    }

    async sendProposalChatMessage() {
        const proposalId = this.openProposalId;
        if (!proposalId || !this.proposals[proposalId]) return;

        const input = document.getElementById('proposalChatInput');
        const text = input.value.trim();
        if (!text) return;

        try {
            await database.ref(`eventChats/${proposalId}/messages`).push().set({
                deviceId: this.userId,
                name: this.userName,
                text: text,
                timestamp: new Date().getTime()
            });
            this.recordStat('messagesSent');
            input.value = '';
        } catch (error) {
            this.notifyWriteError('Invio del messaggio', error);
        }
    }

    // Badge dei messaggi non letti sulle card "Da fissare" (solo per chi ha votato o creato la proposta)
    updateProposalBadges() {
        document.querySelectorAll('[data-proposal-id]').forEach(card => {
            const proposal = this.proposals[card.getAttribute('data-proposal-id')];
            const badge = card.querySelector('.proposal-badge');
            if (!badge) return;
            if (!proposal || !(this.hasVotedProposal(proposal) || this.isProposalCreator(proposal))) {
                badge.style.display = 'none';
                return;
            }
            this.getUnreadMessageCount(proposal.id).then(count => {
                badge.textContent = `💬 ${count}`;
                badge.style.display = count > 0 ? 'inline-block' : 'none';
            });
        });
    }

    openProposalCreate() {
        this.trackFeature('proposal_new');
        this.openProposalId = null;
        this.editingProposalId = null;
        this.proposalFormType = 'event';
        this.showProposalFormFields('event');
        this.proposalImageRemoved = false;
        document.getElementById('proposalFirstDateSection').style.display = 'block';
        document.getElementById('proposalSubmitBtn').textContent = 'Crea proposta';
        document.getElementById('proposalImageToggleBtn').textContent = '✏️ Aggiungi immagine';
        document.getElementById('proposalCreateForm').reset(); // svuota i campi e torna a "Senza categoria"
        document.getElementById('proposalFirstDate').min = this.getTomorrowKey();
        this.setFeeInput('proposal', 0);
        this.renderProposalLink('');
        this.proposalImageData = null;
        this.setProposalCover(null);
        this.closeProposalImagePanel();
        document.getElementById('proposalImage').value = '';
        document.getElementById('proposalImageTools').style.display = 'block';
        this.resetExtraFields('proposal'); // campi della categoria vuoti (0.9.0)
        this.updateCategoryDisplay('proposalCategorySelect');
        this.closeCategorySelects();
        document.getElementById('proposalModalTitle').textContent = '🗳️ Nuovo evento senza data';
        document.getElementById('proposalCreateForm').style.display = 'block';
        document.getElementById('proposalViewSection').style.display = 'none';
        this.showProposalModal();
        document.getElementById('proposalTitle').focus();
    }

    // Modifica della proposta: solo chi l'ha creata. Stesso form della creazione, senza data/ora:
    // le date si propongono e si votano dal dettaglio
    openProposalEdit() {
        const proposal = this.proposals[this.openProposalId];
        if (!proposal || !this.canManageProposal(proposal)) return;
        if (this.isTripProposal(proposal)) return this.openTripProposalEdit(proposal); // il viaggio ha i suoi campi
        const proposalId = proposal.id;
        this.proposalFormType = 'event';
        this.showProposalFormFields('event');

        this.closeProposalChat();
        this.editingProposalId = proposalId;
        this.proposalImageData = null;
        this.proposalImageRemoved = false;

        this.proposalEditOriginal = JSON.parse(JSON.stringify(proposal)); // com'era all'apertura della modifica
        const form = document.getElementById('proposalCreateForm');
        form.reset();
        document.getElementById('proposalTitle').value = proposal.title || '';
        document.getElementById('proposalLocation').value = proposal.location || '';
        document.getElementById('proposalNotes').value = proposal.notes || '';
        this.setFeeInput('proposal', proposal.fee);
        this.renderProposalLink(proposal.link || '');
        const colorRadio = document.querySelector(`input[name="proposalColor"][data-color="${CSS.escape(proposal.color || 'color-neutral')}"]`);
        if (colorRadio) colorRadio.checked = true;
        this.resetExtraFields('proposal', proposal.extra); // campi della categoria salvati (0.9.0)
        this.updateCategoryDisplay('proposalCategorySelect');
        this.closeCategorySelects();

        document.getElementById('proposalFirstDateSection').style.display = 'none';
        document.getElementById('proposalSubmitBtn').textContent = 'Salva';
        document.getElementById('proposalImageToggleBtn').textContent = '✏️ Modifica immagine';
        document.getElementById('proposalImageTools').style.display = 'block';
        this.closeProposalImagePanel();
        document.getElementById('proposalImage').value = '';
        document.getElementById('proposalModalTitle').textContent = '✏️ Modifica proposta';
        form.style.display = 'block';
        document.getElementById('proposalViewSection').style.display = 'none';
        // La copertina resta quella attuale finché non si cambia
        this.setProposalCover(null);
        if (proposal.imageVersion) {
            this.getEventImage(proposal).then(image => {
                if (this.editingProposalId === proposalId && !this.proposalImageData && !this.proposalImageRemoved) this.setProposalCover(image);
            });
        }
        document.getElementById('proposalTitle').focus();
    }

    saveProposalEdit(title, fee, color, link, extra = null) {
        const proposalId = this.editingProposalId;
        const proposal = this.proposals[proposalId];
        if (!proposal || !this.canManageProposal(proposal)) return;

        // Solo i campi del form: date, voti e creatore non si toccano
        const fields = {
            title: title,
            location: document.getElementById('proposalLocation').value.trim(),
            notes: document.getElementById('proposalNotes').value.trim(),
            fee: fee,
            link: link !== undefined ? link : (this.currentProposalLink || ''),
            color: color
        };
        // Solo ciò che è stato cambiato in questo modulo (vedi keepChangedFields)
        const changedFields = this.keepChangedFields(fields, this.proposalEditOriginal, { fee: 0, color: 'color-neutral' });
        Object.keys(fields).forEach(key => { if (!(key in changedFields)) delete fields[key]; });
        const originalExtra = (this.proposalEditOriginal && this.proposalEditOriginal.extra) || {};
        if (extra && !this.sameExtra(extra, originalExtra)) fields.extra = Object.keys(extra).length ? extra : null;

        let imageSaved = Promise.resolve();
        if (this.proposalImageData) {
            fields.imageVersion = Date.now();
            imageSaved = this.saveEventImage(proposalId, this.proposalImageData, fields.imageVersion);
        } else if (this.proposalImageRemoved) {
            fields.imageVersion = null;
            imageSaved = this.saveEventImage(proposalId, null);
        }

        imageSaved
            .then(() => database.ref(`proposals/${proposalId}`).update(fields))
            .then(() => {
                this.editingProposalId = null;
                this.proposalImageData = null;
                this.proposalImageRemoved = false;
                this.openProposalView(proposalId);
                this.showSuccessPopup('Proposta modificata');
            })
            .catch(error => {
                this.notifyWriteError('Salvataggio della proposta', error);
            });
    }

    async createProposal(e) {
        e.preventDefault();
        if (this.proposalFormType === 'trip') return this.createTripProposal(); // viaggio senza data
        const title = document.getElementById('proposalTitle').value.trim();
        const editing = this.proposals[this.editingProposalId] || null;

        // Controllo di tutti i campi
        const required = [];
        const optional = [];
        if (!title) required.push({ id: 'proposalTitle', label: 'Nome evento', message: 'è vuoto: scrivi come si chiama l\'evento' });
        const fee = this.checkFee(document.getElementById('proposalFee').value);
        if (fee.error) optional.push({ id: 'proposalFee', label: 'Quota', message: fee.error,
            without: editing ? 'cambiare la quota (resta quella di prima)' : 'quota (sarà Gratis)' });
        const linkTyping = document.getElementById('proposalLinkInputContainer').style.display === 'flex';
        const link = this.checkLink(linkTyping ? document.getElementById('proposalLink').value : this.currentProposalLink);
        if (link.error) optional.push({
            id: 'proposalLink', anchor: 'proposalLinkInputContainer', label: 'Link', message: link.error,
            without: editing ? 'cambiare il link (resta quello di prima)' : 'link',
            show: () => {
                document.getElementById('proposalLinkContainer').style.display = 'none';
                document.getElementById('proposalLinkInputContainer').style.display = 'flex';
            }
        });
        let firstDate = editing ? '' : document.getElementById('proposalFirstDate').value;
        if (firstDate && !this.isFutureDateKey(firstDate)) {
            optional.push({ id: 'proposalFirstDate', label: 'Prima data', message: 'si possono proporre date solo da domani in poi',
                without: 'la prima data (si può proporre dopo)' });
        }
        const pendingImage = this.pendingImageUrlProblem('proposalImageUrl', 'proposalImageUrlInputContainer', 'proposalImagePanel',
            editing ? 'cambiare l\'immagine' : 'l\'immagine di quell\'indirizzo');
        if (pendingImage) optional.push(pendingImage);
        const proposalColorNow = document.querySelector('input[name="proposalColor"]:checked');
        const extra = this.readExtraFields('proposal', proposalColorNow ? proposalColorNow.dataset.color : 'color-neutral', optional,
            editing ? (editing.extra || {}) : undefined); // campi della categoria (0.9.0)
        if (!await this.checkFormFields(required, optional, editing ? 'salvare' : 'creare la proposta')) return;
        document.getElementById('proposalImageUrl').value = '';
        if (firstDate && !this.isFutureDateKey(firstDate)) firstDate = '';

        if (this.editingProposalId) {
            const editColor = document.querySelector('input[name="proposalColor"]:checked');
            this.saveProposalEdit(title, fee.error ? (editing && editing.fee) || 0 : fee.value,
                editColor ? editColor.dataset.color : 'color-neutral',
                link.error ? (editing && editing.link) || '' : link.value, extra);
            return;
        }

        const checkedColor = document.querySelector('input[name="proposalColor"]:checked');

        const id = 'evt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const proposal = {
            id: id,
            title: title,
            time: firstDate ? '' : document.getElementById('proposalTime').value.trim(),
            location: document.getElementById('proposalLocation').value.trim(),
            notes: document.getElementById('proposalNotes').value.trim(),
            fee: fee.error ? 0 : fee.value,
            link: link.error ? '' : link.value,
            color: checkedColor ? checkedColor.dataset.color : 'color-neutral',
            creatorId: this.userId,
            creatorName: (this.userName || '').slice(0, 10), // regola: al massimo 10 caratteri (i nomi vecchi possono essere più lunghi)
            createdAt: Date.now()
        };
        if (Object.keys(extra).length) proposal.extra = extra;
        // Chi crea non vota in automatico: magari non può esserci
        if (firstDate) {
            const firstKey = this.proposalOptionKey(firstDate, document.getElementById('proposalTime').value);
            proposal.dateOptions = { [firstKey]: { addedBy: this.userName || '', addedById: this.userId, createdAt: Date.now(), endAt: this.optionEndAt(firstKey) } };
        }

        const image = this.proposalImageData;
        if (image) proposal.imageVersion = Date.now();
        const imageSaved = image ? this.saveEventImage(id, image, proposal.imageVersion) : Promise.resolve();

        imageSaved
            .then(() => database.ref(`proposals/${id}`).set(proposal))
            .then(() => {
                this.recordStat('proposalsCreated');
                this.proposalImageData = null;
                this.openProposalView(id);
                this.showSuccessPopup('Proposta creata! Ora tutti possono votare le date.');
            })
            .catch(error => {
                this.notifyWriteError('Creazione della proposta', error);
            });
    }

    openProposalView(proposalId) {
        this.trackFeature('proposal_open');
        if (!this.proposals[proposalId]) return;
        this.openProposalId = proposalId;
        document.getElementById('proposalImageTools').style.display = 'none';
        document.getElementById('proposalCreateForm').style.display = 'none';
        document.getElementById('proposalViewSection').style.display = 'block';
        const newDateInput = document.getElementById('proposalNewDate');
        newDateInput.value = '';
        newDateInput.min = this.getTomorrowKey();
        document.getElementById('proposalNewTime').value = '';
        // Viaggio: si propone un periodo (partenza e ritorno)
        ['proposalNewTripDate', 'proposalNewTripEndDate'].forEach(id => {
            document.getElementById(id).value = '';
            document.getElementById(id).min = this.getTomorrowKey();
        });
        this.proposalChatSeen = false;
        this.showProposalPane('proposalDatesPane');
        this.listenProposalChat(proposalId);
        this.renderProposalView();
        this.showProposalModal();
    }

    renderProposalView() {
        const proposal = this.proposals[this.openProposalId];
        if (!proposal) return;
        this.applyCategoryTheme('proposalModal', proposal.color);

        const tripProposal = this.isTripProposal(proposal);
        document.getElementById('proposalNewDateBlock').style.display = tripProposal ? 'none' : '';
        document.getElementById('proposalNewTripBlock').style.display = tripProposal ? '' : 'none';
        document.getElementById('proposalOptionsLabel').textContent = tripProposal ? '📅 Periodi proposti' : '📅 Date proposte';
        document.querySelector('.proposal-tab[data-pane="proposalDatesPane"]').textContent = tripProposal ? '🗳️ Periodi' : '🗳️ Date';
        if (tripProposal) {
            document.getElementById('proposalModalTitle').textContent = `✈️ ${proposal.title}`;
            this.setProposalCover(BacheaCalendar.TRIP_IMAGE);
            const tripDetails = [];
            if (this.formatTripPlaces(proposal)) tripDetails.push(`📍 ${this.escapeHtml(this.formatTripPlaces(proposal))}`);
            tripDetails.push(
                `🗓️ ${proposal.days ? `${proposal.days} ${proposal.days === 1 ? 'giorno' : 'giorni'}` : 'Giorni da decidere'}`,
                `💶 Budget: ${this.formatCost(proposal.cost)}${proposal.cost ? ' a persona' : ''}`,
                `👥 ${proposal.maxParticipants ? `Al massimo ${proposal.maxParticipants} partecipanti` : 'Aperto a chiunque'}`
            );
            if (proposal.notes) tripDetails.push(`🎒 ${this.escapeHtml(proposal.notes).replace(/\n/g, '<br>')}`);
            tripDetails.push(`👤 Proposta da: ${this.escapeHtml(this.getProposalCreatorName(proposal))}`);
            document.getElementById('proposalDetails').innerHTML = tripDetails.map(d => `<div style="margin-bottom: 4px;">${d}</div>`).join('');
        }

        document.getElementById('proposalModalTitle').textContent = tripProposal ? `✈️ ${proposal.title}` : `🗳️ ${proposal.title}`;
        if (!tripProposal) this.setProposalCover(null);
        if (!tripProposal && proposal.imageVersion) {
            this.getEventImage(proposal).then(image => {
                if (this.openProposalId === proposal.id) this.setProposalCover(image);
            });
        }

        const details = [];
        if (proposal.time) details.push(`🕐 ${this.escapeHtml(proposal.time)}`);
        if (proposal.location) details.push(`📍 ${this.escapeHtml(proposal.location)}`);
        details.push(`💶 ${this.formatFee(proposal.fee)}`);
        this.getExtraLines(proposal).forEach(line => details.push(this.escapeHtml(line))); // campi della categoria (0.9.0)
        const proposalUrl = this.safeLink(proposal.link);
        if (proposalUrl) {
            details.push(`🌐 <a href="${this.escapeHtml(proposalUrl)}" target="_blank" rel="noopener noreferrer" style="color: inherit; text-decoration: underline;">Vai sul sito</a>`);
        }
        if (proposal.notes) details.push(`📝 ${this.escapeHtml(proposal.notes).replace(/\n/g, '<br>')}`);
        details.push(`👤 Proposta da: ${this.escapeHtml(this.getProposalCreatorName(proposal))}`);
        if (!tripProposal) document.getElementById('proposalDetails').innerHTML = details.map(d => `<div style="margin-bottom: 4px;">${d}</div>`).join('');

        const isCreator = this.canManageProposal(proposal);
        document.getElementById('proposalDeleteBtn').style.display = isCreator ? 'block' : 'none';
        document.getElementById('proposalEditBtn').style.display = isCreator ? 'block' : 'none';

        const listEl = document.getElementById('proposalOptionsList');
        listEl.innerHTML = '';

        const options = this.getProposalOptions(proposal);
        if (options.length === 0) {
            listEl.innerHTML = `<div style="background: rgba(255,255,255,0.15); border-radius: 8px; padding: 12px; text-align: center;">${tripProposal ? 'Ancora nessun periodo: proponine uno qui sotto 👇' : 'Ancora nessuna data: proponine una qui sotto 👇'}</div>`;
            return;
        }

        const topKeys = this.getTopProposalOptions(proposal).map(option => option.key);
        const fixableKeys = this.getFixableProposalOptions(proposal).map(option => option.key);
        const voterKey = this.getVoterKey();
        // "Fissa questa data": solo per il creatore e solo sulle date ammesse (vedi getFixableProposalOptions)
        const canFix = this.canManageProposal(proposal) && !proposal.fixedDate;

        options.forEach(option => {
            const isBest = topKeys.includes(option.key); // ⭐ su tutte le più votate (pari merito compresi)
            const mine = option.voters.some(v => v.key === voterKey);

            const row = document.createElement('div');
            row.style.cssText = `background: white; color: #333; border-radius: 8px; padding: 10px 12px; ${isBest ? 'border: 2px solid #4CAF50;' : 'border: 2px solid transparent;'} ${option.isFuture ? '' : 'opacity: 0.6;'}`;

            const names = option.voters.map(v => this.escapeHtml(v.name || 'Anonimo')).join(', ');
            row.innerHTML = `
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px;">
                    <strong>${this.escapeHtml(this.formatProposalOption(option.key))}</strong>
                    <span style="white-space: nowrap; font-weight: 600;">👍 ${option.count}</span>
                </div>
                ${isBest ? '<div style="font-size: 0.8rem; color: #4CAF50; font-weight: 600;">⭐ La più votata</div>' : ''}
                <div style="font-size: 0.8rem; color: #888; margin-top: 2px;">${names || 'Nessun voto'}</div>
                <div class="proposal-option-actions" style="display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap;"></div>
            `;

            const actions = row.querySelector('.proposal-option-actions');
            if (!option.isFuture) {
                actions.innerHTML = `<span style="font-size: 0.85rem; color: #999;">${tripProposal ? '⏳ Periodo passato' : '⏳ Data passata'}</span>`;
            } else {
                const voteBtn = document.createElement('button');
                voteBtn.type = 'button';
                voteBtn.style.cssText = `flex: 1; padding: 8px; border: none; border-radius: 6px; cursor: pointer; font-weight: 600; ${mine ? 'background: #e8f5e9; color: #2e7d32;' : 'background: var(--accent); color: white;'}`;
                voteBtn.textContent = mine ? '✓ Ci sono (togli)' : '👍 Ci sono';
                voteBtn.addEventListener('click', () => this.toggleProposalVote(option.key, mine));
                actions.appendChild(voteBtn);

                if (canFix && fixableKeys.includes(option.key)) {
                    const fixBtn = document.createElement('button');
                    fixBtn.type = 'button';
                    fixBtn.style.cssText = 'flex: 1; padding: 8px; background: #4CAF50; color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: 600;';
                    fixBtn.textContent = tripProposal ? '📅 Fissa questo periodo' : '📅 Fissa questa data';
                    fixBtn.addEventListener('click', () => this.fixProposalDate(option.key));
                    actions.appendChild(fixBtn);
                }
            }

            listEl.appendChild(row);
        });
    }

    toggleProposalVote(optionKey, alreadyVoted) {
        if (!alreadyVoted) this.trackFeature('proposal_vote');
        const proposalId = this.openProposalId;
        if (!proposalId || !this.isFutureDateKey(this.parseProposalOptionKey(optionKey).date)) return;

        const ref = database.ref(`proposals/${proposalId}/votes/${optionKey}/${this.getVoterKey()}`);
        const write = alreadyVoted
            ? ref.remove()
            : ref.set({ name: this.userName, deviceId: this.userId });
        write.catch(error => {
            this.notifyWriteError('Voto', error);
        });
    }

    addProposalDate() {
        this.trackFeature('proposal_date');
        const proposalId = this.openProposalId;
        const proposal = this.proposals[proposalId];
        if (!proposal) return;
        if (this.isTripProposal(proposal)) return this.addTripProposalPeriod(proposal);

        const input = document.getElementById('proposalNewDate');
        const timeInput = document.getElementById('proposalNewTime');
        const dateKey = input.value;
        const optionKey = this.proposalOptionKey(dateKey, timeInput.value);
        if (!dateKey) {
            this.showErrorPopup('Scegli una data');
            return;
        }
        if (!this.isFutureDateKey(dateKey)) {
            this.showErrorPopup('Puoi proporre date solo da domani in poi');
            return;
        }
        if (proposal.dateOptions && proposal.dateOptions[optionKey]) {
            this.showErrorPopup('Questa data (e ora) è già stata proposta: votala dalla lista');
            return;
        }

        // Chi propone una data la vota anche (può sempre togliere il voto)
        database.ref(`proposals/${proposalId}`).update({
            [`dateOptions/${optionKey}`]: { addedBy: this.userName || '', addedById: this.userId, createdAt: Date.now(), endAt: this.optionEndAt(optionKey) },
            [`votes/${optionKey}/${this.getVoterKey()}`]: { name: this.userName, deviceId: this.userId }
        }).then(() => {
            input.value = '';
            timeInput.value = '';
        }).catch(error => {
            this.notifyWriteError('Proposta della data', error);
        });
    }

    async fixProposalDate(optionKey) {
        this.trackFeature('proposal_fix');
        const proposalId = this.openProposalId;
        const proposal = this.proposals[proposalId];
        if (!proposal || !this.canManageProposal(proposal)) return;
        if (!this.getFixableProposalOptions(proposal).some(option => option.key === optionKey)) {
            this.showErrorPopup('Si può fissare solo una delle date più votate (tra quelle votate da chi ha creato la proposta, se ce ne sono)');
            return;
        }
        const { date: dateKey, time: optionTime, endDate: optionEndDate } = this.parseProposalOptionKey(optionKey);
        const tripProposal = this.isTripProposal(proposal);
        if (!this.isFutureDateKey(dateKey)) {
            this.showErrorPopup('Puoi fissare solo date da domani in poi');
            return;
        }

        const confirmed = await this.showConfirmDialog(tripProposal
            ? `Fissare il viaggio "${proposal.title}" ${this.formatProposalOption(optionKey).toLowerCase()}? ` +
              `Il viaggio andrà nel calendario e chi ha votato questo periodo diventerà partecipante.`
            : `Fissare "${proposal.title}" per ${this.formatProposalOption(optionKey)}? ` +
              `L'evento andrà nel calendario e chi ha votato questa data diventerà partecipante.`,
            '📅 Fissa', '#4CAF50'
        );
        if (!confirmed) return;

        const proposalRef = database.ref(`proposals/${proposalId}`);
        try {
            // 1. Blocca la proposta: se due persone fissano insieme, passa solo la prima
            const lock = await proposalRef.child('fixedDate').transaction(current => current ? undefined : optionKey);
            if (!lock.committed) {
                this.showErrorPopup('Qualcun altro ha appena fissato questa proposta');
                return;
            }

            const fresh = (await proposalRef.once('value')).val() || proposal;
            const voters = Object.values((fresh.votes || {})[optionKey] || {});
            const participants = {};
            voters.forEach(v => { if (v.deviceId) participants[v.deviceId] = true; });

            const event = tripProposal && optionEndDate ? {
                id: proposalId, // Stesso id: la chat resta collegata
                type: 'trip',
                date: dateKey,
                endDate: optionEndDate,
                title: fresh.title || proposal.title,
                origin: fresh.origin || '',
                destination: fresh.destination || '',
                cost: fresh.cost || 0,
                maxParticipants: fresh.maxParticipants || 0,
                notes: fresh.notes || '',
                color: 'color-trip',
                participants: participants,
                creatorId: fresh.creatorId || this.userId,
                createdAt: Date.now(),
                endAt: this.endAtFor(dateKey, optionEndDate)
            } : {
                id: proposalId, // Stesso id: chat e immagine restano collegate
                date: dateKey,
                title: fresh.title || proposal.title,
                time: optionTime || fresh.time || '', // L'ora dell'opzione votata, altrimenti quella generale
                location: fresh.location || '',
                notes: fresh.notes || '',
                fee: fresh.fee || 0,
                color: fresh.color || 'color-neutral',
                link: fresh.link || '',
                imageVersion: fresh.imageVersion || null, // Stesso id: eventImages/{id} resta collegata
                extra: fresh.extra || null, // campi della categoria (0.9.0)
                participants: participants,
                creatorId: fresh.creatorId || this.userId,
                createdAt: Date.now(),
                endAt: this.endAtFor(dateKey)
            };

            // 2. Crea l'evento (solo se non esiste già)
            this.closeProposalModal();
            await database.ref(`events/${proposalId}`).transaction(current => current ? undefined : event);

            // 3. La proposta non serve più
            await proposalRef.remove();
            const fixedMsg = tripProposal
                ? `Periodo fissato! Il viaggio è nel calendario: ${this.formatProposalOption(optionKey).toLowerCase()}.`
                : `Data fissata! L'evento è nel calendario per ${this.formatProposalOption(optionKey)}.`;
            // Ho votato la data fissata, quindi partecipo: una sola finestra con la proposta del calendario del telefono
            if (!(participants[this.userId] && this.calendarAdd(event, false, `✅ ${fixedMsg}`))) this.showSuccessPopup(fixedMsg);
        } catch (error) {
            this.notifyWriteError('Fissare la data', error);
            proposalRef.child('fixedDate').remove().catch(() => {});
        }
    }

    // ===== ✈️ Viaggio senza data (0.7.0) =====
    // proposals/{id} con type: 'trip', cost, maxParticipants, notes (esigenze), color 'color-trip'.
    // Le opzioni sono periodi: chiave "YYYY-MM-DD~YYYY-MM-DD" (partenza~ritorno) in dateOptions e votes.
    // Fissando un periodo diventa un viaggio (events/{stesso id}) con chi l'ha votato come partecipante.
    isTripProposal(proposal) {
        return !!proposal && proposal.type === 'trip';
    }

    tripOptionKey(start, end) {
        return `${start}~${end}`;
    }

    // Controllo di un periodo proposto: '' se va bene, altrimenti cosa non va
    checkTripRange(start, end) {
        if (!start) return 'scegli il giorno della partenza';
        if (!end) return 'scegli il giorno del ritorno';
        if (!this.isFutureDateKey(start)) return 'la partenza deve essere da domani in poi';
        if (end < start) return 'il ritorno non può essere prima della partenza';
        if (this.daysBetweenKeys(start, end) >= BacheaCalendar.MAX_TRIP_DAYS) return `un viaggio può durare al massimo ${BacheaCalendar.MAX_TRIP_DAYS} giorni`;
        return '';
    }

    // Modulo delle proposte: campi dell'evento o del viaggio
    showProposalFormFields(type) {
        const trip = type === 'trip';
        document.getElementById('proposalEventFields').style.display = trip ? 'none' : '';
        document.getElementById('proposalTripFields').style.display = trip ? '' : 'none';
    }

    // Aspetto comune del modulo del viaggio senza data (nuovo e modifica)
    prepareTripProposalForm(title, submitLabel) {
        this.proposalFormType = 'trip';
        this.showProposalFormFields('trip');
        document.getElementById('proposalSubmitBtn').textContent = submitLabel;
        document.getElementById('proposalImageTools').style.display = 'none'; // copertina fissa dell'aereo
        this.setProposalCover(BacheaCalendar.TRIP_IMAGE);
        this.applyCategoryTheme('proposalModal', 'color-trip');
        document.getElementById('proposalModalTitle').textContent = title;
        document.getElementById('proposalCreateForm').style.display = 'block';
        document.getElementById('proposalViewSection').style.display = 'none';
    }

    openTripProposalCreate() {
        this.trackFeature('trip_proposal_new');
        this.openProposalId = null;
        this.editingProposalId = null;
        ['proposalTripTitle', 'proposalTripOrigin', 'proposalTripDestination', 'proposalTripDays', 'proposalTripCost', 'proposalTripMax',
            'proposalTripNeeds', 'proposalTripFirstDate', 'proposalTripFirstEndDate'].forEach(id => {
            document.getElementById(id).value = '';
        });
        this.updateTripDaysHint('proposalTripFirst');
        document.getElementById('proposalTripFirstDate').min = this.getTomorrowKey();
        document.getElementById('proposalTripFirstEndDate').min = this.getTomorrowKey();
        delete document.getElementById('proposalTripFirstDate').dataset.previous;
        document.getElementById('proposalTripFirstSection').style.display = 'block';
        this.prepareTripProposalForm('✈️ Nuovo viaggio senza data', 'Crea proposta');
        this.showProposalModal();
        document.getElementById('proposalTripTitle').focus();
    }

    openTripProposalEdit(proposal) {
        this.closeProposalChat();
        this.editingProposalId = proposal.id;
        this.proposalEditOriginal = JSON.parse(JSON.stringify(proposal));
        document.getElementById('proposalTripTitle').value = proposal.title || '';
        document.getElementById('proposalTripOrigin').value = proposal.origin || '';
        document.getElementById('proposalTripDestination').value = proposal.destination || '';
        document.getElementById('proposalTripDays').value = proposal.days ? proposal.days : '';
        document.getElementById('proposalTripCost').value = proposal.cost ? (Number.isInteger(proposal.cost) ? String(proposal.cost) : proposal.cost.toFixed(2).replace('.', ',')) : '';
        document.getElementById('proposalTripMax').value = proposal.maxParticipants ? proposal.maxParticipants : '';
        document.getElementById('proposalTripNeeds').value = proposal.notes || '';
        document.getElementById('proposalTripFirstSection').style.display = 'none'; // i periodi si propongono dal dettaglio
        this.prepareTripProposalForm('✏️ Modifica proposta', 'Salva');
        document.getElementById('proposalTripTitle').focus();
    }

    async createTripProposal() {
        const editing = this.proposals[this.editingProposalId] || null;
        const value = id => document.getElementById(id).value;
        const required = [];
        const optional = [];
        const title = value('proposalTripTitle').trim();
        if (!title) required.push({ id: 'proposalTripTitle', label: 'Nome del viaggio', message: 'è vuoto: scrivi come si chiama il viaggio' });
        const days = this.checkTripDays(value('proposalTripDays'));
        if (days.error) optional.push({ id: 'proposalTripDays', label: 'Numero di giorni', message: days.error, without: editing ? 'cambiare i giorni (restano quelli di prima)' : 'numero di giorni (da decidere)' });
        const cost = this.checkCost(value('proposalTripCost'));
        if (cost.error) optional.push({ id: 'proposalTripCost', label: 'Budget a persona', message: cost.error, without: editing ? 'cambiare il budget (resta quello di prima)' : 'budget (sarà da definire)' });
        const max = this.checkMaxParticipants(value('proposalTripMax'));
        if (max.error) optional.push({ id: 'proposalTripMax', label: 'Max. partecipanti', message: max.error, without: editing ? 'cambiare il massimo (resta quello di prima)' : 'massimo (potrà partecipare chiunque)' });
        let start = editing ? '' : value('proposalTripFirstDate');
        let end = editing ? '' : value('proposalTripFirstEndDate');
        const rangeProblem = (start || end) ? this.checkTripRange(start, end) : '';
        if (rangeProblem) {
            const id = !start || rangeProblem.includes('partenza') ? 'proposalTripFirstDate' : 'proposalTripFirstEndDate';
            optional.push({ id, label: 'Primo periodo', message: rangeProblem, without: 'il primo periodo (si può proporre dopo)' });
        }
        if (!await this.checkFormFields(required, optional, editing ? 'salvare' : 'creare la proposta')) return;
        if (rangeProblem) start = end = '';

        const fields = {
            title,
            origin: value('proposalTripOrigin').trim(),
            destination: value('proposalTripDestination').trim(),
            days: days.error ? ((editing && editing.days) || 0) : days.value,
            cost: cost.error ? ((editing && editing.cost) || 0) : cost.value,
            maxParticipants: max.error ? ((editing && editing.maxParticipants) || 0) : max.value,
            notes: value('proposalTripNeeds').trim() // Esigenze specifiche
        };

        if (editing) {
            const proposalId = editing.id;
            const changed = this.keepChangedFields(fields, this.proposalEditOriginal, { cost: 0, maxParticipants: 0, days: 0 });
            const done = () => { this.editingProposalId = null; this.openProposalView(proposalId); };
            if (!Object.keys(changed).length) { done(); return; }
            database.ref(`proposals/${proposalId}`).update(changed)
                .then(() => { done(); this.showSuccessPopup('Proposta modificata'); })
                .catch(error => this.notifyWriteError('Salvataggio della proposta', error));
            return;
        }

        const id = 'evt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const proposal = Object.assign({ id, type: 'trip', color: 'color-trip' }, fields, {
            creatorId: this.userId,
            creatorName: (this.userName || '').slice(0, 10),
            createdAt: Date.now()
        });
        // Chi crea non vota in automatico: magari non può esserci
        if (start && end) {
            proposal.dateOptions = { [this.tripOptionKey(start, end)]: { addedBy: this.userName || '', addedById: this.userId, createdAt: Date.now(), endAt: this.endAtFor(start) } };
        }
        database.ref(`proposals/${id}`).set(proposal)
            .then(() => {
                this.recordStat('tripProposalsCreated');
                this.openProposalView(id);
                this.showSuccessPopup('Proposta creata! Ora tutti possono votare i periodi.');
            })
            .catch(error => this.notifyWriteError('Creazione della proposta', error));
    }

    addTripProposalPeriod(proposal) {
        const startInput = document.getElementById('proposalNewTripDate');
        const endInput = document.getElementById('proposalNewTripEndDate');
        const problem = this.checkTripRange(startInput.value, endInput.value);
        if (problem) {
            this.showErrorPopup(problem.charAt(0).toUpperCase() + problem.slice(1));
            return;
        }
        const optionKey = this.tripOptionKey(startInput.value, endInput.value);
        if (proposal.dateOptions && proposal.dateOptions[optionKey]) {
            this.showErrorPopup('Questo periodo è già stato proposto: votalo dalla lista');
            return;
        }
        // Chi propone un periodo lo vota anche (può sempre togliere il voto)
        database.ref(`proposals/${proposal.id}`).update({
            [`dateOptions/${optionKey}`]: { addedBy: this.userName || '', addedById: this.userId, createdAt: Date.now(), endAt: this.optionEndAt(optionKey) },
            [`votes/${optionKey}/${this.getVoterKey()}`]: { name: this.userName, deviceId: this.userId }
        }).then(() => {
            startInput.value = '';
            endInput.value = '';
            delete startInput.dataset.previous;
            this.updateTripDaysHint('proposalNewTrip');
        }).catch(error => this.notifyWriteError('Proposta del periodo', error));
    }

    async deleteProposal() {
        const proposalId = this.openProposalId;
        const proposal = this.proposals[proposalId];
        if (!proposal || !this.canManageProposal(proposal)) return;

        const confirmed = await this.showConfirmDialog(`Eliminare la proposta "${proposal.title}"?`);
        if (!confirmed) return;

        this.closeProposalModal();
        // Proposta, chat, immagine e letture in un'unica scrittura: le regole permettono di cancellare
        // una chat solo insieme alla sua proposta (o al suo evento)
        const { updates, extra } = this.buildRemovalUpdates(proposalId, { isEvent: false });
        database.ref().update(updates)
            .then(() => { this.removeOthersReads(extra); this.showSuccessPopup('Proposta eliminata'); })
            .catch(error => {
                this.notifyWriteError('Eliminazione della proposta', error);
            });
    }
}

// Valori fissi dei viaggi (0.7.0), assegnati dopo la classe: i campi "static" dentro la classe
// non funzionano sui browser vecchi (Safari prima della 14.1) e lì bloccherebbero tutta l'app
BacheaCalendar.MAX_TRIP_DAYS = 60; // un viaggio dura al massimo 60 giorni (calendario e controlli del modulo)
BacheaCalendar.TRIP_IMAGE = 'immagini/viaggio.svg'; // copertina fissa dei viaggi
// Pulizia giornaliera (0.7.2): uguali ai limiti delle regole (presence e bubbles in firebase/database.rules.json)
BacheaCalendar.PRESENCE_DEAD_MS = 60 * 60 * 1000;      // presenza senza battito da 1 ora = morta
BacheaCalendar.BUBBLE_DEAD_MS = 24 * 60 * 60 * 1000;   // nuvoletta più vecchia di 1 giorno
// 🎨 Colori principali (0.8.0): stessi valori di css/theme.css (data-accent); bar = colore della barra del telefono
BacheaCalendar.ACCENTS = [
    { id: 'viola', name: 'Viola', colors: ['#667eea', '#764ba2'], bar: '#6a5acd' },
    { id: 'blu', name: 'Blu', colors: ['#3b82f6', '#1e3a8a'], bar: '#2563eb' },
    { id: 'verde', name: 'Verde', colors: ['#26a69a', '#2e7d32'], bar: '#2e7d6f' },
    { id: 'arancio', name: 'Arancio', colors: ['#fb8c00', '#d84315'], bar: '#ef6c00' },
    { id: 'rosa', name: 'Rosa', colors: ['#ec407a', '#8e24aa'], bar: '#c2185b' },
    { id: 'notte', name: 'Notte', colors: ['#546e7a', '#263238'], bar: '#37474f' }
];
// Con il tema scuro il colore principale è solo il nero (css/theme.css, html[data-theme="dark"])
BacheaCalendar.DARK_ACCENT = { id: 'nero', name: 'Nero', colors: ['#3d4157', '#0b0c10'], bar: '#12131b' };
// 🏷️ Campi della categoria (0.9.0): tutti facoltativi. key = nome nel gruppo `extra` (solo lettere, ≤20: regola);
// type text (max caratteri, ≤200 per la regola) / number (min–max, una cifra decimale; regola: 0–99999) /
// select (options) / time (HH:MM). list = si vede anche nella vista Lista; wide = occupa tutta la riga
BacheaCalendar.EXTRA_FIELDS = (() => {
    const reserve = ['Da prenotare', 'Prenotato'];
    const tickets = ['Biglietti da prendere', 'Biglietti presi', 'Alla cassa'];
    return {
        'color-orange': [ // 🏞️ Escursioni
            { key: 'elevation', icon: '⛰️', label: 'Dislivello', type: 'number', min: 0, max: 9999, unit: 'm', placeholder: '650', list: true },
            { key: 'length', icon: '📏', label: 'Lunghezza', type: 'number', min: 0, max: 999, unit: 'km', placeholder: '12', list: true },
            { key: 'duration', icon: '⏱️', label: 'Durata', type: 'number', min: 0, max: 48, unit: 'ore', placeholder: '5' },
            { key: 'difficulty', icon: '🥾', label: 'Difficoltà', type: 'select', options: ['Facile', 'Media', 'Difficile', 'Per esperti'], list: true }
        ],
        'color-yellow': [ // 🍽️ Cena
            { key: 'cuisine', icon: '🍴', label: 'Tipo di cucina', type: 'text', max: 50, placeholder: 'Es: pizzeria, pesce', list: true },
            { key: 'booking', icon: '📞', label: 'Prenotazione', type: 'select', options: reserve, list: true },
            { key: 'bookedBy', icon: '👤', label: 'A nome di', type: 'text', max: 40, placeholder: 'Es: Rossi' },
            { key: 'menu', icon: '🥗', label: 'Menù', type: 'select', options: ['Menù fisso', 'Alla carta'] }
        ],
        'color-pink': [ // 👥 Discoteca
            { key: 'dresscode', icon: '👗', label: 'Dress code', type: 'text', max: 60, placeholder: 'Es: elegante', list: true },
            { key: 'dj', icon: '🎧', label: 'Serata / DJ', type: 'text', max: 80, placeholder: 'Es: anni 90' },
            { key: 'entry', icon: '🎫', label: 'Ingresso', type: 'select', options: ['In lista', 'Tavolo', 'Ingresso libero'], list: true },
            { key: 'entryBy', icon: '🕐', label: 'Entrare entro le', type: 'time' }
        ],
        'color-green': [ // ⛹️ Sport
            { key: 'sport', icon: '🏅', label: 'Sport', type: 'text', max: 40, placeholder: 'Es: calcetto, padel', list: true },
            { key: 'players', icon: '👥', label: 'Giocatori che servono', type: 'number', min: 1, max: 99, placeholder: '10',
              format: (text) => `servono ${text}`, list: true },
            { key: 'booking', icon: '🏟️', label: 'Campo', type: 'select', options: reserve, list: true }
        ],
        'color-blue': [ // 🎮 Cinema
            { key: 'film', icon: '🎬', label: 'Film', type: 'text', max: 80, placeholder: 'Es: titolo del film', list: true, wide: true },
            { key: 'language', icon: '🗣️', label: 'Lingua', type: 'select', options: ['Italiano', 'Originale', 'Originale con sottotitoli'] },
            { key: 'booking', icon: '🎟️', label: 'Biglietti', type: 'select', options: tickets, list: true }
        ],
        'color-purple': [ // 🎵 Concerti
            { key: 'artist', icon: '🎤', label: 'Artista', type: 'text', max: 80, placeholder: 'Es: nome della band', list: true, wide: true },
            { key: 'gates', icon: '🚪', label: 'Apertura cancelli', type: 'time' },
            { key: 'booking', icon: '🎟️', label: 'Biglietti', type: 'select', options: tickets, list: true }
        ],
        'color-teal': [ // 🎭 Teatro
            { key: 'show', icon: '🎭', label: 'Spettacolo', type: 'text', max: 80, placeholder: 'Es: titolo dello spettacolo', list: true, wide: true },
            { key: 'seats', icon: '💺', label: 'Posti', type: 'text', max: 40, placeholder: 'Es: platea, fila 5' },
            { key: 'duration', icon: '⏱️', label: 'Durata', type: 'number', min: 0, max: 12, unit: 'ore', placeholder: '2' },
            { key: 'booking', icon: '🎟️', label: 'Biglietti', type: 'select', options: tickets, list: true }
        ]
    };
})();

// Inizializza il calendario
let bacheaInstance = null;
document.addEventListener('DOMContentLoaded', () => {
    if (startupError) {
        showStartupError(startupError);
        return;
    }
    bacheaInstance = new BacheaCalendar();
});
