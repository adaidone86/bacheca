"""Dati di prova su TEST: tre utenti (Anna, Marco, Giulia) con eventi (anche con i dettagli della categoria, 0.9.0),
viaggi, due proposte di evento e un viaggio senza data. Servono le regole della 0.9.0 pubblicate su TEST (gruppo extra).

Uso (dalla cartella bacheca, con config.js qualsiasi: si usa sempre il blocco TEST):
    $env:BACHECA_ADMIN_USER='...'; $env:BACHECA_ADMIN_PASS='...'      (account TEST con ruolo admin, serve ad approvare)
    python tests/demo_data.py config.js create     → crea utenti e dati, scrive tests/demo_users.json (username e password)
    python tests/demo_data.py config.js online     → Marco e Giulia compaiono come omini collegati
    python tests/demo_data.py config.js say        → Marco dice "Ciao! 👋"
    python tests/demo_data.py config.js offline    → Marco e Giulia escono
    python tests/demo_data.py config.js delete     → cancella tutto (dati, nomi, account) e demo_users.json

Con Anna (username e password in demo_users.json) si entra nella Bacheca come utente normale, non amministratore.
I dati hanno l'id che inizia con "claudedemo"; demo_users.json non va nel repository (.gitignore)."""
import json, os, re, secrets, sys, time, urllib.request, urllib.error
from datetime import date, datetime, timedelta
sys.stdout.reconfigure(encoding='utf-8')

if len(sys.argv) < 3:
    sys.exit(__doc__)
cfg = open(sys.argv[1], encoding='utf-8').read()
block = cfg[cfg.index('TEST: {'):cfg.index('PROD: {')]
KEY = re.search(r'apiKey:\s*"([^"]+)"', block).group(1)
DB = re.search(r'databaseURL:\s*"([^"]+)"', block).group(1)
assert 'bacheca-test' in DB, 'Non è il database di TEST!'
F = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'demo_users.json')
cmd = sys.argv[2]
now = int(time.time() * 1000)


def http(method, url, body=None):
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), method=method,
                                 headers={'Content-Type': 'application/json'})
    for attempt in range(3):  # se la connessione cade, riprova
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.loads(r.read() or 'null')
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or 'null')
        except OSError:
            time.sleep(1 + attempt)
    return 0, None


def auth(path, body):
    st, r = http('POST', f'https://identitytoolkit.googleapis.com/v1/accounts:{path}?key={KEY}', body)
    assert st == 200, (path, st, r)
    return r


def admin_token():
    user, pwd = os.environ.get('BACHECA_ADMIN_USER'), os.environ.get('BACHECA_ADMIN_PASS')
    if not (user and pwd):
        sys.exit('Servono BACHECA_ADMIN_USER e BACHECA_ADMIN_PASS (account TEST con ruolo admin).')
    email = user if '@' in user else f'{user}@bacheca.local'
    return auth('signInWithPassword', {'email': email, 'password': pwd, 'returnSecureToken': True})['idToken']


def token(u):
    return auth('signInWithPassword', {'email': u['user'] + '@bacheca.local', 'password': u['pwd'], 'returnSecureToken': True})['idToken']


def put(tok, path, val):
    st, r = http('PUT', f'{DB}/{path}.json?auth={tok}', val)
    assert st == 200, (path, st, r)


def patch(tok, val):
    st, r = http('PATCH', f'{DB}/.json?auth={tok}', val)
    assert st == 200, (st, r)


def day(n):
    """Data fra n giorni, YYYY-MM-DD"""
    return (date.today() + timedelta(days=n)).isoformat()


def end_at(n):
    """endAt (0.7.2): mezzanotte (ora del PC) dopo il giorno fra n giorni, in millisecondi"""
    d = date.today() + timedelta(days=n + 1)
    return int(datetime(d.year, d.month, d.day).timestamp() * 1000)


if cmd == 'create':
    if os.path.exists(F):
        sys.exit('Ci sono già dei dati di prova: prima "delete".')
    adm = admin_token()
    users = []
    for name in ['Anna', 'Marco', 'Giulia']:
        user, pwd = f'claudedemo{name.lower()}{secrets.token_hex(2)}', secrets.token_urlsafe(10)
        r = auth('signUp', {'email': f'{user}@bacheca.local', 'password': pwd, 'returnSecureToken': True})
        patch(r['idToken'], {f'users/{r["localId"]}': {'username': user, 'name': name, 'createdAt': now}, f'names/{name.lower()}': r['localId']})
        users.append({'name': name, 'user': user, 'pwd': pwd, 'uid': r['localId']})
    patch(adm, {f'approved/{u["uid"]}': True for u in users})
    anna, marco, giulia = users
    tm, tg = token(marco), token(giulia)
    data = {'users': users, 'events': [], 'proposals': []}

    # Evento di Marco con Giulia partecipante e qualche messaggio
    eid = f'claudedemo_cena_{now}'
    put(tm, f'events/{eid}', {'id': eid, 'date': day(7), 'title': 'Cena da Mario', 'time': '20:30', 'location': 'Trattoria da Mario',
                              'notes': 'Prenotato per 8 persone', 'fee': 25, 'color': 'color-yellow', 'link': 'https://www.example.com',
                              'creatorId': marco['uid'], 'createdAt': now, 'participants': {marco['uid']: True}, 'endAt': end_at(7),
                              'extra': {'cuisine': 'Romana', 'booking': 'Prenotato', 'bookedBy': 'Marco', 'menu': 'Alla carta'}})
    put(tg, f'events/{eid}/participants/{giulia["uid"]}', True)
    for i, (u, text) in enumerate([(marco, 'Ciao a tutti! Ho prenotato 🍝'), (giulia, 'Grande! Io ci sono')]):
        put(token(u), f'eventChats/{eid}/messages/m{i}', {'deviceId': u['uid'], 'name': u['name'], 'text': text, 'timestamp': now + i})
    data['events'].append(eid)

    # Evento di Giulia
    eid2 = f'claudedemo_cinema_{now}'
    put(tg, f'events/{eid2}', {'id': eid2, 'date': day(5), 'title': 'Cinema insieme', 'time': '21:15', 'location': 'Cinema Odeon',
                               'notes': '', 'fee': 9, 'color': 'color-blue', 'link': '', 'creatorId': giulia['uid'], 'createdAt': now,
                               'endAt': end_at(5), 'extra': {'film': 'Il grande viaggio', 'language': 'Italiano', 'booking': 'Biglietti presi'}})
    data['events'].append(eid2)

    # Escursione di Anna con i dettagli della categoria (0.9.0)
    eid3 = f'claudedemo_escursione_{now}'
    ta = token(anna)
    put(ta, f'events/{eid3}', {'id': eid3, 'date': day(3), 'title': 'Monte Cucco', 'time': '08:30', 'location': 'Sigillo (PG)',
                               'notes': 'Scarponi e pranzo al sacco', 'fee': 0, 'color': 'color-orange', 'link': '', 'creatorId': anna['uid'],
                               'createdAt': now, 'participants': {anna['uid']: True}, 'endAt': end_at(3),
                               'extra': {'elevation': 650, 'length': 12.5, 'duration': 5, 'difficulty': 'Media'}})
    put(tg, f'events/{eid3}/participants/{giulia["uid"]}', True)
    data['events'].append(eid3)

    # Viaggio di Marco (8 giorni, attraversa la settimana) con itinerario, e un weekend sovrapposto
    tid = f'claudedemo_trip_{now}'
    put(tm, f'events/{tid}', {'id': tid, 'type': 'trip', 'date': day(10), 'endDate': day(17), 'title': 'Settimana in Puglia',
                              'origin': 'Roma', 'destination': 'Salento', 'cost': 600, 'maxParticipants': 6, 'notes': 'Costume e crema solare',
                              'color': 'color-trip', 'creatorId': marco['uid'], 'createdAt': now, 'participants': {marco['uid']: True},
                              'endAt': end_at(17)})
    put(tm, f'itineraryDays/{tid}/0', {'plan': 'Partenza la mattina\nSera in centro a Lecce', 'travel': 'Auto Roma → Lecce, 6 ore',
                                       'sleep': 'B&B Barocco, Lecce', 'by': marco['uid'], 'at': now})
    put(tm, f'itineraries/{tid}/s1', {'day': 0, 'time': '20:30', 'place': 'Trattoria Le Zie', 'note': 'Prenotare', 'cost': 30,
                                      'by': marco['uid'], 'at': now})
    put(tm, f'itineraries/{tid}/s2', {'day': 1, 'time': '10:00', 'place': 'Otranto', 'note': '', 'cost': 15, 'by': marco['uid'], 'at': now})
    data['events'].append(tid)
    tid2 = f'claudedemo_weekend_{now}'
    put(tg, f'events/{tid2}', {'id': tid2, 'type': 'trip', 'date': day(12), 'endDate': day(13), 'title': 'Weekend a Roma',
                               'origin': 'Firenze', 'destination': 'Roma', 'cost': 150, 'maxParticipants': 0, 'notes': '',
                               'color': 'color-trip', 'creatorId': giulia['uid'], 'createdAt': now, 'endAt': end_at(13)})
    data['events'].append(tid2)

    # Proposta di evento di Giulia con date e voti
    pid = f'claudedemo_gita_{now}'
    put(tg, f'proposals/{pid}', {'id': pid, 'title': 'Gita al lago', 'time': '', 'location': 'Lago di Bracciano', 'notes': 'Pranzo al sacco',
                                 'fee': 0, 'link': '', 'color': 'color-orange', 'creatorId': giulia['uid'], 'creatorName': 'Giulia',
                                 'createdAt': now, 'extra': {'length': 8, 'difficulty': 'Facile'},
                                 'dateOptions': {day(20): {'addedBy': 'Giulia', 'addedById': giulia['uid'], 'createdAt': now, 'endAt': end_at(20)},
                                                 day(27): {'addedBy': 'Marco', 'addedById': marco['uid'], 'createdAt': now, 'endAt': end_at(27)}}})
    put(tg, f'proposals/{pid}/votes/{day(20)}/{giulia["uid"]}', {'name': 'Giulia', 'deviceId': giulia['uid']})
    put(tm, f'proposals/{pid}/votes/{day(20)}/{marco["uid"]}', {'name': 'Marco', 'deviceId': marco['uid']})
    put(tm, f'proposals/{pid}/votes/{day(27)}/{marco["uid"]}', {'name': 'Marco', 'deviceId': marco['uid']})
    data['proposals'].append(pid)

    # Seconda proposta (concerto) di Marco: la striscia delle proposte ha più schede
    pid2 = f'claudedemo_concerto_{now}'
    put(tm, f'proposals/{pid2}', {'id': pid2, 'title': 'Concerto in piazza', 'time': '21:00', 'location': 'Piazza Grande',
                                  'notes': '', 'fee': 15, 'link': '', 'color': 'color-purple', 'creatorId': marco['uid'], 'creatorName': 'Marco',
                                  'createdAt': now, 'extra': {'artist': 'I Tre Accordi', 'booking': 'Biglietti da prendere'},
                                  'dateOptions': {day(24): {'addedBy': 'Marco', 'addedById': marco['uid'], 'createdAt': now, 'endAt': end_at(24)}}})
    data['proposals'].append(pid2)

    # Viaggio senza data di Marco con due periodi
    vid = f'claudedemo_vacanza_{now}'
    k1, k2 = f'{day(30)}~{day(34)}', f'{day(40)}~{day(44)}'
    put(tm, f'proposals/{vid}', {'id': vid, 'type': 'trip', 'title': 'Vacanza in Sardegna', 'origin': 'Roma', 'destination': 'Sardegna del nord',
                                 'days': 5, 'cost': 700, 'maxParticipants': 4, 'notes': 'Carta d\'identità', 'color': 'color-trip',
                                 'creatorId': marco['uid'], 'creatorName': 'Marco', 'createdAt': now,
                                 'dateOptions': {k1: {'addedBy': 'Marco', 'addedById': marco['uid'], 'createdAt': now, 'endAt': end_at(30)}}})
    put(tg, f'proposals/{vid}/dateOptions/{k2}', {'addedBy': 'Giulia', 'addedById': giulia['uid'], 'createdAt': now, 'endAt': end_at(40)})
    put(tg, f'proposals/{vid}/votes/{k2}/{giulia["uid"]}', {'name': 'Giulia', 'deviceId': giulia['uid']})
    data['proposals'].append(vid)

    json.dump(data, open(F, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('Creati:', ', '.join(u['name'] for u in users))
    print(f'Per entrare come utente normale: {anna["user"]} (password in {F})')

elif cmd in ('online', 'offline', 'say'):
    data = json.load(open(F, encoding='utf-8'))
    for u in data['users'][1:]:
        tok = token(u)
        if cmd == 'online':
            put(tok, f'presence/{u["uid"]}/c1', {'active': True, 'at': int(time.time() * 1000)})
        elif cmd == 'offline':
            http('DELETE', f'{DB}/presence/{u["uid"]}.json?auth={tok}')
        elif cmd == 'say' and u['name'] == 'Marco':
            put(tok, f'bubbles/{u["uid"]}', {'text': 'Ciao! 👋', 'at': {'.sv': 'timestamp'}})
    print(cmd, 'ok')

elif cmd == 'delete':
    data = json.load(open(F, encoding='utf-8'))
    adm = admin_token()
    upd = {}
    for eid in data['events']:
        upd.update({f'events/{eid}': None, f'eventChats/{eid}': None, f'eventImages/{eid}': None,
                    f'itineraries/{eid}': None, f'itineraryDays/{eid}': None})
    for pid in data['proposals']:
        upd.update({f'proposals/{pid}': None, f'eventChats/{pid}': None, f'eventImages/{pid}': None})
    for u in data['users']:
        upd.update({f'approved/{u["uid"]}': None, f'names/{u["name"].lower()}': None, f'users/{u["uid"]}': None})
    patch(adm, upd)
    for u in data['users']:
        tok = token(u)
        for path in (f'presence/{u["uid"]}', f'stats/{u["uid"]}', f'chatReadStatus/{u["uid"]}', f'bubbles/{u["uid"]}', f'errors/{u["uid"]}'):
            http('DELETE', f'{DB}/{path}.json?auth={tok}')
        print(u['name'], 'account cancellato' if http('POST', f'https://identitytoolkit.googleapis.com/v1/accounts:delete?key={KEY}',
                                                       {'idToken': tok})[0] == 200 else 'account NON cancellato')
    os.remove(F)
    print('Dati di prova cancellati')

else:
    sys.exit(__doc__)
