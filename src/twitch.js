/* Connexion Twitch : OAuth « device code » + EventSub WebSocket.

   Configuration : ?client_id=<ID d'une application Twitch de type « Public »>.
   - Première fois : l'overlay affiche un code à saisir sur twitch.tv/activate.
   - Ensuite : access token + refresh token gardés dans localStorage, renouvelés
     à chaque démarrage et avant expiration. Une application « Public » n'a pas
     de secret, il n'y a donc rien de sensible dans le code ni dans l'URL.
   Le refresh token d'une application publique expire après 30 jours sans
   usage : au-delà, l'overlay redemande simplement un code.

   ?token=<token> reste accepté (token manuel, sans renouvellement).

   Tout problème est remonté via onStatus({ level, title, detail, code })
   — level : 'ok' | 'info' | 'error' — ou onStatus(null) quand tout va bien. */

const WS_URL = 'wss://eventsub.wss.twitch.tv/ws';
const HELIX  = 'https://api.twitch.tv/helix';
const OAUTH  = 'https://id.twitch.tv/oauth2';
const SCOPES = ['moderator:read:followers', 'channel:read:subscriptions', 'bits:read'];
const STORE  = 'twitch_auth';
const REFRESH_MARGIN = 10 * 60 * 1000;   // renouveler 10 min avant expiration
const RETRY_DELAY    = 30 * 1000;        // Twitch injoignable : nouvel essai

class AuthLost extends Error {}

let auth   = null;   // { clientId, access, refresh, expiresAt }
let report = () => {};
let refreshTimer = 0;

export function initTwitch(push, onStatus) {
  report = onStatus || (() => {});
  const params   = new URLSearchParams(location.search);
  const manual   = params.get('token');
  const clientId = params.get('client_id');

  try { localStorage.removeItem('twitch_token'); } catch (_) {}   // ancien stockage

  if (manual) {
    auth = { access: manual, refresh: null };
  } else if (clientId) {
    auth = _load();
    if (auth?.clientId !== clientId) auth = null;
  } else {
    return;   // aucune connexion configurée (aperçu local)
  }
  _start(push, clientId);
}

async function _start(push, clientId) {
  try {
    if (!auth) await _deviceLogin(clientId);
    else if (auth.refresh) await _refresh();   // repartir d'un token neuf

    const me = await _validate();
    console.info('[Twitch] Connecté :', me.login);

    const missing = SCOPES.filter(s => !(me.scopes || []).includes(s));
    if (missing.length) {
      report({
        level: 'error',
        title: 'Token Twitch incomplet',
        detail: 'Permissions manquantes : ' + missing.join(', ') + '. Les alertes correspondantes ne marcheront pas.',
      });
    } else {
      report({ level: 'ok', title: 'Twitch connecté', detail: me.login });
    }
    _openWs(me.client_id, me.user_id, push);
  } catch (e) {
    if (e instanceof AuthLost) {
      if (auth?.refresh) return _relogin();
      report({ level: 'error', title: 'Token Twitch invalide ou expiré', detail: 'Les alertes sont désactivées.' });
      return;
    }
    console.warn('[Twitch]', e);
    report({ level: 'error', title: 'Twitch injoignable', detail: 'Nouvel essai dans 30 s…' });
    setTimeout(() => _start(push, clientId), RETRY_DELAY);
  }
}

/* Session perdue (refresh token expiré ou révoqué) : on oublie tout et on
   recharge, ce qui relance la demande de code. */
function _relogin() {
  try { localStorage.removeItem(STORE); } catch (_) {}
  location.reload();
}

/* ---- OAuth ------------------------------------------------------ */

function _form(path, fields) {
  return fetch(OAUTH + path, { method: 'POST', body: new URLSearchParams(fields) });
}

function _load() {
  try { return JSON.parse(localStorage.getItem(STORE)); } catch (_) { return null; }
}

function _save(data) {
  auth = {
    clientId:  auth.clientId,
    access:    data.access_token,
    refresh:   data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  try { localStorage.setItem(STORE, JSON.stringify(auth)); } catch (_) {}

  clearTimeout(refreshTimer);
  const wait = Math.max(60 * 1000, auth.expiresAt - Date.now() - REFRESH_MARGIN);
  refreshTimer = setTimeout(_refreshLoop, wait);
}

async function _refresh() {
  const r = await _form('/token', {
    client_id:     auth.clientId,
    grant_type:    'refresh_token',
    refresh_token: auth.refresh,
  });
  if (r.status === 400 || r.status === 401) throw new AuthLost();
  if (!r.ok) throw new Error('Renouvellement du token : HTTP ' + r.status);
  _save(await r.json());
}

async function _refreshLoop() {
  try {
    await _refresh();
  } catch (e) {
    if (e instanceof AuthLost) return _relogin();
    console.warn('[Twitch] Renouvellement échoué, nouvel essai dans 1 min :', e);
    refreshTimer = setTimeout(_refreshLoop, 60 * 1000);
  }
}

async function _validate() {
  const r = await fetch(OAUTH + '/validate', { headers: { Authorization: 'OAuth ' + auth.access } });
  if (r.status === 401) throw new AuthLost();
  if (!r.ok) throw new Error('Validation du token : HTTP ' + r.status);
  return r.json();
}

/* Flux « device code » : Twitch fournit un code court que l'on affiche ;
   on interroge Twitch jusqu'à ce que le code soit saisi et accepté. */
async function _deviceLogin(clientId) {
  auth = { clientId };
  const scopes = SCOPES.join(' ');

  for (;;) {
    const r = await _form('/device', { client_id: clientId, scopes });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      report({
        level: 'error',
        title: 'Application Twitch refusée',
        detail: (err.message || 'HTTP ' + r.status) + ' — vérifie le client_id et que l\'application est de type « Public ».',
      });
      throw new Error('device: ' + (err.message || r.status));
    }
    const d = await r.json();
    report({
      level: 'info',
      title: 'Connexion Twitch',
      detail: 'Va sur twitch.tv/activate et saisis ce code :',
      code: d.user_code,
    });

    const end = Date.now() + d.expires_in * 1000;
    let wait  = (d.interval || 5) * 1000;

    while (Date.now() < end) {
      await new Promise(ok => setTimeout(ok, wait));
      let t;
      try {
        t = await _form('/token', {
          client_id:   clientId,
          scopes,
          device_code: d.device_code,
          grant_type:  'urn:ietf:params:oauth:grant-type:device_code',
        });
      } catch (_) { continue; }   // coupure réseau passagère

      if (t.ok) { _save(await t.json()); return; }
      const err = await t.json().catch(() => ({}));
      if (err.message === 'authorization_pending') continue;
      if (err.message === 'slow_down') { wait += 5000; continue; }
      break;   // code expiré ou refusé : on en demande un nouveau
    }
  }
}

/* ---- EventSub --------------------------------------------------- */

function _openWs(clientId, userId, push, reconnectUrl) {
  const ws = new WebSocket(reconnectUrl || WS_URL);
  let done     = false;   // cette connexion a passé la main
  let watchdog = 0;
  let keepalive = 30;

  /* Twitch envoie un message au moins toutes les `keepalive` secondes.
     Au-delà, la connexion est morte même si le navigateur ne l'a pas vu. */
  const arm = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      console.warn('[Twitch] Plus de nouvelles du WebSocket — reconnexion.');
      _handOver(null, 1000);
      ws.close();
    }, (keepalive + 10) * 1000);
  };

  const _handOver = (url, delay) => {
    if (done) return;
    done = true;
    clearTimeout(watchdog);
    setTimeout(() => _openWs(clientId, userId, push, url), delay);
  };

  ws.onmessage = async ({ data }) => {
    if (done) return;
    arm();
    const msg   = JSON.parse(data);
    const mtype = msg.metadata?.message_type;

    if (mtype === 'session_welcome') {
      keepalive = msg.payload.session.keepalive_timeout_seconds || keepalive;
      arm();
      /* Sur une URL de reconnexion, Twitch conserve les abonnements. */
      if (!reconnectUrl) await _subscribeAll(clientId, userId, msg.payload.session.id);
    }

    if (mtype === 'notification') {
      _dispatch(msg.metadata.subscription_type, msg.payload.event, push);
    }

    if (mtype === 'session_reconnect') {
      _handOver(msg.payload.session.reconnect_url, 0);
    }

    if (mtype === 'revocation') {
      const sub = msg.payload.subscription;
      console.warn('[Twitch] Abonnement révoqué :', sub.type, sub.status);
      report({ level: 'error', title: 'Twitch a coupé une alerte', detail: sub.type + ' (' + sub.status + ')' });
    }
  };

  ws.onclose = () => {
    if (!done) console.info('[Twitch] WebSocket fermé — reconnexion dans 5 s…');
    _handOver(null, 5000);
  };
}

async function _subscribeAll(clientId, userId, sessionId) {
  const subs = [
    ['channel.follow',               '2', { broadcaster_user_id: userId, moderator_user_id: userId }],
    ['channel.subscribe',            '1', { broadcaster_user_id: userId }],
    ['channel.subscription.message', '1', { broadcaster_user_id: userId }],
    ['channel.subscription.gift',    '1', { broadcaster_user_id: userId }],
    ['channel.cheer',                '1', { broadcaster_user_id: userId }],
    ['channel.raid',                 '1', { to_broadcaster_user_id: userId }],
  ];
  const results = await Promise.all(subs.map(([type, version, condition]) =>
    _sub(clientId, sessionId, type, version, condition)));
  const failed = results.filter(Boolean);
  if (failed.length) {
    report({ level: 'error', title: 'Alertes refusées par Twitch', detail: failed.join(' · ') });
  }
}

/* Renvoie null si l'abonnement est accepté, sinon un court message d'erreur. */
async function _sub(clientId, sessionId, type, version, condition) {
  try {
    const r = await fetch(HELIX + '/eventsub/subscriptions', {
      method: 'POST',
      headers: {
        Authorization:  'Bearer ' + auth.access,
        'Client-Id':    clientId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type, version, condition,
        transport: { method: 'websocket', session_id: sessionId },
      }),
    });
    if (r.ok) return null;
    const err = await r.json().catch(() => ({}));
    console.warn('[Twitch] Subscription échouée :', type, '—', err.message || JSON.stringify(err));
    return type + ' : ' + (err.message || 'HTTP ' + r.status);
  } catch (e) {
    return type + ' : ' + e.message;
  }
}

function _dispatch(type, ev, push) {
  switch (type) {
    case 'channel.follow':
      push({ type: 'follow', user: ev.user_name });
      break;

    case 'channel.subscribe':
      if (!ev.is_gift) {
        push({ type: 'sub', user: ev.user_name, tier: _tier(ev.tier) });
      }
      break;

    case 'channel.subscription.message':
      push({
        type: 'sub',
        user: ev.user_name,
        tier: _tier(ev.tier),
        months: ev.cumulative_months,
        message: ev.message?.text || '',
      });
      break;

    case 'channel.subscription.gift':
      push({
        type: 'gift',
        user: ev.is_anonymous ? 'Anonyme' : ev.user_name,
        count: ev.total,
        tier: _tier(ev.tier),
      });
      break;

    case 'channel.cheer':
      push({
        type: 'bits',
        user: ev.is_anonymous ? 'Anonyme' : ev.user_name,
        amount: ev.bits,
        message: _cheerText(ev.message),
      });
      break;

    case 'channel.raid':
      push({ type: 'raid', user: ev.from_broadcaster_user_name, viewers: ev.viewers });
      break;
  }
}

function _tier(raw) {
  return Math.round(Number(raw) / 1000) || 1;
}

/* Le message d'un cheer contient les codes de cheermotes mêlés au texte
   ("Cheer100 bravo ! uni500"). On retire ces jetons mot+nombre pour ne
   garder que ce que le viewer a réellement écrit. */
function _cheerText(raw) {
  return String(raw || '')
    .replace(/\b[A-Za-z]+\d+\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
