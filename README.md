# 📅 Bacheca Collaborativa

Una bacheca interattiva basata su calendario dove le persone propongono eventi come post-it colorati, si iscrivono e ne parlano in una chat dedicata. I dati sono condivisi in tempo reale tramite **Firebase Realtime Database**.

## ✨ Caratteristiche

- 📱 **PWA responsive** — installabile su telefono e PC, layout dedicati sotto/sopra i 768px
- 🔐 **Accesso con username e password** (Firebase Auth); i nuovi iscritti entrano solo dopo l'approvazione dell'amministratore; ogni nome è unico
- 🔀 **Calendario o Lista** — interruttore "📅 Calendario ⚪ 📋 Lista" sotto 🔔 e ⚙️
- 🔍 **Barra filtri** sopra calendario e lista — 🙋 Partecipo, ✏️ Creati da me e le categorie, con i filtri accesi come bollini (✕ / Azzera)
- 🎨 **9 categorie colorate**, compresa ✈️ Viaggi
- ✈️ **Viaggi** su più giorni — partenza da / destinazione, date, budget a persona, numero massimo di partecipanti, esigenze specifiche; nel calendario una striscia unica col nome; **itinerario** giorno per giorno (programma, spostamento, notte e tappe con costo, totale sul budget), 2 giorni alla volta
- 🗳️ **Da fissare** — eventi senza data (si propongono e votano le date) e viaggi senza data (si propongono e votano i periodi)
- 👥 **Partecipanti** — chi crea un evento o un viaggio è già partecipante; "Voglio partecipare" / "Non posso più"
- 💬 **Chat** per ogni evento e proposta, con i messaggi non letti
- 🔔 **Notifiche** in app (campanella) e, se attivate, del telefono
- 🧍 **Omini** di chi è collegato, con nuvolette
- 🖼️ **Immagine di copertina** degli eventi — da file o URL, ritagliata (Cropper.js); i viaggi hanno una copertina fissa
- ↔️ **Trascinamento** di eventi e viaggi tra i giorni (PC)
- ⚡ **Nessuna build** — HTML, CSS e JavaScript vanilla

## 📁 Struttura progetto

```
bacheca/
├── index.html              # Markup, modal e registrazione PWA/Service Worker
├── config.js               # Scelta dell'ambiente Firebase (NONE / TEST / PROD)
├── manifest.json           # Manifest PWA
├── sw.js                   # Service Worker
├── css/
│   ├── style-desktop.css   # Stili per schermi > 768px
│   └── style-mobile.css    # Stili per schermi ≤ 768px
├── js/
│   └── script.js           # Tutta la logica (classe BacheaCalendar)
├── versione                # Versione in formato x.x.x
├── testi/                  # Testi caricati a runtime
│   ├── titolo              # 3 righe: titolo, sottotitolo, slogan
│   └── info                # Guida "📖 Modo d'uso" (una sezione per ogni riga senza rientro)
├── rilasci/                # Novità di ogni versione per gli utenti (📰 News) + elenco
├── icons/                  # Icone PWA
├── immagini/               # Immagini statiche
├── tests/                  # Prove su TEST (vedi "🧪 Prove")
└── backup/                 # Esportazioni JSON degli eventi (non usate dal codice)
```

## 🚀 Come usarla

### Localmente
Il Service Worker è registrato con scope `/bacheca/`, quindi servi il sito dalla cartella **superiore** al progetto:

```bash
python -m http.server 8000
```

e apri `http://localhost:8000/bacheca/`.

### Su GitHub Pages
1. Fai il push su `main`
2. **Impostazioni → Pages** → "Deploy from a branch" → `main`
3. La bacheca sarà su `https://tuo-username.github.io/bacheca/`

## 🧪 Prove

Tutte le prove usano **solo il database di TEST** e cancellano quello che creano. Per le prove servono le credenziali
di un account TEST con ruolo admin (per approvare gli utenti di prova):

```powershell
$env:BACHECA_ADMIN_USER='...'; $env:BACHECA_ADMIN_PASS='...'
```

| Prova | Cosa controlla | Come si lancia (dalla cartella `bacheca`) |
|---|---|---|
| `tests/rules_test.py` | Le regole di Firebase: ogni scrittura e lettura deve essere permessa o bloccata come previsto | `python tests/rules_test.py config.js` |
| `tests/ui_test.html` | L'interfaccia a misura di telefono: chi crea è partecipante, modulo dell'evento, interruttore Calendario/Lista, barra filtri, viaggio, striscia nel calendario, finestra del giorno, lista, itinerario (programma, tappe, costi, budget), viaggio senza data, proposta di evento invariata | con `config.js` su `'TEST'`, servire la cartella superiore (`python -m http.server 8000`) e aprire `http://localhost:8000/bacheca/tests/ui_test.html`; inserire username e password di un utente di prova approvato e premere ▶ Avvia |
| `tests/demo_data.py` | Non è una prova: crea utenti (Anna, Marco, Giulia) ed esempi di eventi, viaggi e proposte per guardare l'app a mano | `python tests/demo_data.py config.js create` · `online` · `say` · `offline` · `delete` |

`tests/demo_users.json` (username e password degli utenti di prova) non va nel repository.

## 📝 Come funziona

1. **Registrati** con username, nome e password, poi aspetta l'approvazione dell'amministratore (la pagina di attesa si apre da sola)
2. Passa da **📅 Calendario** a **📋 Lista** con l'interruttore sotto 🔔 e ⚙️
3. **Tocca un giorno** (da domani in poi) o "➕ Aggiungi evento" nella lista, poi scegli **📌 Evento** o **✈️ Viaggio**
4. Tocca un evento o un viaggio per aprirlo: dettagli, 👥 Partecipanti e chat, 🗺️ Itinerario (solo viaggi)
5. Con **🔍 Filtri** scegli cosa vedere: 🙋 Partecipo, ✏️ Creati da me, categorie

### Regole sulle date
- **Giorni passati**: sola lettura
- **Oggi**: non si aggiungono eventi, ma quelli esistenti si aprono
- **Da domani**: tutto consentito
- Pulizia giornaliera (0.7.2): il primo che apre la Bacheca ogni giorno cancella eventi e viaggi finiti (con immagine, chat, itinerario e letture), le date proposte passate con i voti, le presenze morte e le nuvolette vecchie. Le regole lo permettono solo per ciò che è scaduto (`endAt` / `at` confrontati con l'ora del server). Dalla pagina Amministrazione: 🗑️ Elimina utente e 🧹 dati rimasti di utenti che non ci sono più

### Menu ⚙️
- 👤 Utente — nome, password, esci
- 🧍 Omino — la nuvoletta del tuo omino
- 🎨 Personalizza (0.8.0) — testo grande, tema scuro, colore principale (viola, blu, verde, arancio, rosa, notte; con il tema scuro solo nero), 📅 Proponi il calendario (dopo "Voglio partecipare" o la creazione propone di aggiungere l'evento al calendario del telefono: link "TEMPLATE" di Google Calendar oppure file `.ics` per iPhone/Samsung/Outlook; niente account né permessi; scelta ricordabile in `bacheca_prefs.calendarApp`; eventi aggiunti da questo dispositivo in `localStorage.bacheca_calendar_added`, per ricordare di toglierli con "Non posso più"). Scelte del dispositivo in `localStorage.bacheca_prefs`, applicate come `data-text` / `data-theme` / `data-accent` su `<html>` e lette da `css/theme.css` (colori principali = variabili `--accent` / `--accent-2`)
- 📖 Modo d'uso — la guida scritta (`testi/info`)
- 🎄 Tema natalizio (0.9.2) — acceso/spento dall'amministratore (Amministrazione → scheda App) in `settings/christmas` (true o assente), vale per tutti: cappellino di Babbo Natale sugli omini (`.presence-hat` nello SVG, visibile con `html[data-season="christmas"]`) e neve che cade (`#snowLayer`, solo CSS, trasparente ai tocchi, spenta con "riduci movimento"); `applyChristmasTheme` in script.js
- 📘 Manuale (0.9.1, prima ℹ️ Info) — la guida a schede (`immagini/guida/`) divisa in capitoli: si apre l'indice, un tocco su un capitolo parte da lì e continua con i successivi; linguette dei capitoli sul lato sinistro (`getGuideChapters` in script.js)
- 📰 News — le novità delle ultime versioni (`rilasci/`)
- 🛠️ Amministrazione — solo per l'amministratore

## 🎨 Categorie di Eventi per Colore

| Colore | Categoria | Esempi |
|--------|-----------|--------|
| 🟣 Viola | Senza categoria | — |
| 🟨 Giallo | 🍽️ Cena | Sagre, cene, aperitivi |
| 🔴 Rosa | 👥 Discoteca | Serate, party |
| 🟩 Verde | ⛹️ Sport | Trekking, running, go kart |
| 🟦 Blu | 🎮 Cinema | Film, serie, giochi |
| 🩵 Verde acqua | 🎵 Concerti | Concerti, festival musicali |
| 🟥 Rosso | 🎭 Teatro | Spettacoli, cabaret |
| 🟧 Arancione | 🏞️ Escursioni | Gite, weekend |
| 🔵 Blu scuro | ✈️ Viaggi | Weekend fuori, vacanze (si crea con ✈️ Viaggio) |

## 💾 Dati

### Firebase (condiviso)
Le regole sono in [firebase/database.rules.json](firebase/database.rules.json): vanno pubblicate a mano sul database (TEST e PROD) ogni volta che cambiano.
```
users/{uid}: {username, name, createdAt}            names/{nome}: uid (nomi unici)
approved/{uid}: true    roles/{uid}: "admin"    blocked/{uid}: true
events/{id}: {id, date, title, time, location, notes, fee, color, link, imageVersion, creatorId, createdAt,
              participants/{uid}: true, endAt (fine, numero: pulizia giornaliera),
              extra/{chiave}: testo ≤200 o numero 0–99999 (campi della categoria, 0.9.0: elenco in
                             BacheaCalendar.EXTRA_FIELDS in script.js),
              viaggi: type: "trip", endDate, origin, destination, cost, maxParticipants}
eventImages/{id}: "data:image/jpeg;base64,..."       (copertina degli eventi)
eventChats/{id}/messages/{msg}: {deviceId, name, text, timestamp}   (eventi e proposte)
chatReadStatus/{uid}/{id}: {lastReadTimestamp}
proposals/{id}: {id, title, …, extra/{chiave}, creatorId, creatorName, createdAt,
                 dateOptions/{data | data_ora | partenza~ritorno}: {addedBy, addedById, createdAt},
                 votes/{stessa chiave}/{uid}: {name, deviceId},
                 viaggi senza data: type: "trip", origin, destination, days, cost, maxParticipants}
itineraries/{eventId}/{tappa}: {day, time, place, note, cost, by, at}
itineraryDays/{eventId}/{giorno}: {plan, travel, sleep, by, at}
presence/{uid}/{connessione}: {active, at}     bubbles/{uid}: {text, at}
settings: {announcement, title}     stats/{uid}: {…}     errors/{uid}/{id}: {msg, where, at, …}
```

### Eventi e viaggi da fissare
Un evento può essere creato **senza data** ("➕ Evento senza data") e un viaggio **senza periodo** ("✈️ Viaggio senza data"), nel riquadro 🗳️ *Da fissare*. Tutti propongono date (o periodi partenza~ritorno) e le votano; chi ha creato la proposta preme **📅 Fissa questa data** / **Fissa questo periodo**: l'evento o il viaggio va nel calendario con lo stesso id e chi ha votato diventa partecipante. Ogni proposta ha una **chat aperta a tutti** in `eventChats/{id}`, che continua nell'evento.

Gli eventi vengono letti e scritti **solo su Firebase**; i listener in tempo reale aggiornano tutti i client aperti. Le immagini stanno in `eventImages`, separate dagli eventi; nell'evento c'è solo `imageVersion`, che cambia a ogni nuova immagine.

### Browser (locale)
- `localStorage`: `bacheca_prefs` (Personalizza), `bacheca_calendar_added` (eventi aggiunti al calendario), `preferredView` (calendario o lista), `colorFilters` (categorie visibili), `eventFilters` (Partecipo, Creati da me), `APP_VERSION`, notifiche e impostazioni delle notifiche (per utente)

## 🔧 Configurazione

### Ambiente
In [config.js](config.js) imposta `ENV`:

| Valore | Database |
|--------|----------|
| `'TEST'` | `bacheca-test` — per lo sviluppo e le prove |
| `'PROD'` | `bacheca-c0441` — produzione |

Con un valore diverso l'app mostra un errore e non parte.

⚠️ In locale lascia `TEST`; nel commit che va su `main` metti `PROD`.

### Versione
Aggiorna `versione` (formato `x.x.x`) a ogni rilascio: al cambio di versione o di ambiente l'app svuota le cache e si ricarica. Un formato non valido nasconde il sito.

### Nuovo progetto Firebase
1. https://console.firebase.google.com/ → **Crea un progetto**
2. **Realtime Database** → Crea database (regione Europa)
3. **Impostazioni progetto → App → Web** → copia il `firebaseConfig`
4. Incollalo nella sezione corrispondente di `config.js`

Le API key di Firebase sono pubbliche per natura: i dati sono protetti dalle **regole di sicurezza** in [firebase/database.rules.json](firebase/database.rules.json) (solo utenti approvati e non bloccati; ognuno modifica solo ciò che gli spetta). Si provano con `tests/rules_test.py` (vedi "🧪 Prove") e si pubblicano dalla console di Firebase.

## 📄 Licenza

MIT
