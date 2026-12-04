// src/main/fintoc-api.js
// Lectura de movimientos bancarios vía Fintoc (open banking Chile).
//
// Flujo soportado (v1, el documentado públicamente y sin widget embebido):
//   1. El usuario crea el Link en el Dashboard de Fintoc (Links → Crear →
//      Chile / Banking / Individual → elige banco → claves). Al terminar,
//      el Dashboard muestra el link_token UNA sola vez.
//   2. Pega la secret key y ese link_token en Configuración de la app.
//   3. La app lista las cuentas del Link y trae movimientos por cuenta.
//
// Credenciales: NUNCA hardcodeadas. Llegan por argumento desde el renderer,
// que las guarda por negocio/perfil en localStorage (mismo patrón que Meta,
// Google y LibreDTE). Nada se loguea.
//
// Endpoints (docs.fintoc.com):
//   GET /v1/links                              → prueba la secret key
//   GET /v1/links/{link_token}                 → estado del Link: refresh_status
//        (idle | refreshing | partially_refreshing | interrupted) y
//        last_time_refreshed. "interrupted" = el banco dejó de actualizarse y
//        hay que reconectar el Link en Fintoc.
//   GET /v1/accounts?link_token=…              → cuentas del Link (refreshed_at
//        dice de cuándo es el saldo de cada una)
//   GET /v1/accounts/{id}/movements?link_token=…&since=YYYY-MM-DD&per_page=300&page=N
//        amount: entero en pesos, NEGATIVO para cargos (salidas).
//        post_date: fecha en que el banco consolidó. Paginación: header Link rel="next".
// Auth: header `Authorization: <secret key>` (sin "Bearer").

const { pedir } = require('./red');

const HOST = 'api.fintoc.com';

function getJSON(path, secretKey, { timeout = 20000 } = {}) {
  return pedir({
    hostname: HOST,
    path,
    method: 'GET',
    timeout,
    headers: {
      'Authorization': String(secretKey || '').trim(),
      'Accept': 'application/json',
      'User-Agent': 'Mipyme/1.0 (+electron)',
    },
  }).then(({ status, headers, buffer }) => {
    const raw = buffer.toString('utf8');
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch (e) { json = null; }
    return { status, headers, json, raw };
  });
}

// Detalle técnico corto de lo que respondió Fintoc (no es sensible; sirve
// para diagnosticar sin adivinar). Ej: "401 · authentication_error · Invalid API key".
function detalleFintoc(status, json, raw) {
  const e = json && json.error;
  const partes = [String(status || '')];
  if (e && e.type) partes.push(String(e.type));
  if (e && e.message) partes.push(String(e.message).slice(0, 160));
  if (!e && raw) partes.push(String(raw).replace(/\s+/g, ' ').slice(0, 120));
  return partes.filter(Boolean).join(' · ');
}

// Traduce errores HTTP a mensajes que el usuario entienda (sin jerga).
function mensajeError(status, json) {
  const detalle = json && json.error && (json.error.message || json.error.type);
  if (status === 401) return 'Fintoc no reconoce esa secret key. Revisa que sea la secret key (no la public key) y del mismo modo (live/test) que el Link.';
  if (status === 403) return 'La llave es válida pero no tiene permiso para esta consulta. Pídele a Fintoc habilitar "Movimientos" para tu cuenta.';
  if (status === 404) return 'No encontré ese Link: el link_token no es válido o ya no existe.';
  if (status === 422) return 'Fintoc rechazó la consulta' + (detalle ? `: ${detalle}` : '') + '.';
  if (status === 429) return 'Fintoc limitó las consultas por un momento. Intenta de nuevo en unos minutos.';
  if (status >= 500) return 'Fintoc tuvo un problema temporal. Intenta de nuevo más tarde.';
  return 'No pude conectar con Fintoc' + (detalle ? `: ${detalle}` : '') + '.';
}

// Limpia lo que la gente suele pegar junto con la llave: comillas, espacios,
// saltos de línea, "Authorization:" o "Bearer".
function limpiarKey(s) {
  let k = String(s || '').trim();
  k = k.replace(/^authorization\s*:\s*/i, '').replace(/^bearer\s+/i, '').trim();
  k = k.replace(/^["'`]+|["'`]+$/g, '').trim();
  return k.replace(/\s+/g, '');
}

// No imponemos un prefijo: el formato de las llaves lo decide Fintoc y la
// API responde 401 si no sirve. Solo atajamos el error clásico de pegar la
// public key (pk_…) en vez de la secret key.
function validarSK(sk) {
  const s = limpiarKey(sk);
  if (!s) return 'Falta la secret key.';
  if (/^pk_/i.test(s)) return 'Esa es la public key (pk_…). Necesitas la secret key, que está en el Dashboard de Fintoc → API Keys.';
  if (s.length < 12) return 'La secret key parece incompleta.';
  return null;
}
function esModoTest(sk) {
  return /test|sandbox/i.test(String(sk || ''));
}

// Prueba la secret key listando los Links de la cuenta Fintoc. Si eso falla
// y viene un link_token, prueba además leer las cuentas de ese Link: es lo
// que la app realmente usa, y distingue "llave mala" de "sin permiso para
// listar links".
async function test(creds) {
  const sk = limpiarKey(creds && creds.sk);
  const linkToken = limpiarKey(creds && creds.linkToken);
  const v = validarSK(sk); if (v) return { ok: false, error: v };
  try {
    const r = await getJSON('/v1/links', sk);
    if (r.status >= 200 && r.status < 300) {
      const links = Array.isArray(r.json) ? r.json : [];
      return {
        ok: true,
        modo: esModoTest(sk) ? 'test' : 'live',
        links: links.map(l => ({
          id: l.id,
          institution: l.institution && l.institution.name,
          status: l.status,
          holder_type: l.holder_type,
        })),
      };
    }
    const base = { ok: false, error: mensajeError(r.status, r.json), status: r.status, detalle: detalleFintoc(r.status, r.json, r.raw) };
    if (linkToken) {
      const a = await getJSON(`/v1/accounts?link_token=${encodeURIComponent(linkToken)}`, sk);
      if (a.status >= 200 && a.status < 300) {
        return {
          ok: true,
          modo: esModoTest(sk) ? 'test' : 'live',
          links: [],
          aviso: `La llave sirve para leer tu Link (${Array.isArray(a.json) ? a.json.length : 0} cuenta(s)), aunque no puede listar links (${base.detalle}). Puedes agregar el banco igual.`,
        };
      }
      base.detalleLink = detalleFintoc(a.status, a.json, a.raw);
    }
    return base;
  } catch (e) {
    return { ok: false, error: 'No pude conectar con Fintoc: ' + (e.message || 'error de red') };
  }
}

// Estado de un Link: ¿el banco se sigue actualizando? Fintoc deja de leer un
// banco cuando cambia la clave, vence la autorización o el banco pide
// reconectar: el Link sigue "activo" y sus cuentas siguen respondiendo, pero
// con el saldo y los movimientos del último día que sí pudo leer. Sin esto
// la app mostraría como de hoy un saldo de hace semanas.
async function link(args) {
  const sk = limpiarKey(args && args.sk), linkToken = limpiarKey(args && args.linkToken);
  const v = validarSK(sk); if (v) return { ok: false, error: v };
  if (!linkToken) return { ok: false, error: 'Falta el link_token.' };
  try {
    const r = await getJSON(`/v1/links/${encodeURIComponent(linkToken)}`, sk);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: mensajeError(r.status, r.json), status: r.status, detalle: detalleFintoc(r.status, r.json, r.raw) };
    const j = (r.json && typeof r.json === 'object') ? r.json : {};
    return {
      ok: true,
      status: j.status || '',
      active: j.active !== false,
      refresh_status: j.refresh_status || '',
      last_time_refreshed: j.last_time_refreshed || null,
      institution: (j.institution && j.institution.name) || '',
    };
  } catch (e) {
    return { ok: false, error: 'No pude conectar con Fintoc: ' + (e.message || 'error de red') };
  }
}

// Cuentas de un Link (necesita link_token).
async function accounts(args) {
  const sk = limpiarKey(args && args.sk), linkToken = limpiarKey(args && args.linkToken);
  const v = validarSK(sk); if (v) return { ok: false, error: v };
  if (!linkToken) return { ok: false, error: 'Falta el link_token.' };
  try {
    const r = await getJSON(`/v1/accounts?link_token=${encodeURIComponent(linkToken)}`, sk);
    if (r.status < 200 || r.status >= 300) return { ok: false, error: mensajeError(r.status, r.json), status: r.status, detalle: detalleFintoc(r.status, r.json, r.raw) };
    const list = Array.isArray(r.json) ? r.json : [];
    return {
      ok: true,
      accounts: list.map(a => ({
        id: a.id,
        name: a.name || a.official_name || 'Cuenta',
        official_name: a.official_name || '',
        holder_name: a.holder_name || '',
        number: a.number || '',
        type: a.type || '',
        currency: a.currency || 'CLP',
        balance: (a.balance && (a.balance.available != null ? a.balance.available : a.balance.current)) || 0,
        refreshed_at: a.refreshed_at || null,
      })),
    };
  } catch (e) {
    return { ok: false, error: 'No pude conectar con Fintoc: ' + (e.message || 'error de red') };
  }
}

// Un movimiento de Fintoc → lo que usa la app. Las transferencias suelen
// venir sin glosa, pero el banco sí sabe quién mandó o recibió la plata
// (sender_account / recipient_account): se usa para armar la descripción.
function normalizarMovimiento(m) {
  const amount = Number(m.amount || 0);
  const cp = (amount >= 0 ? m.sender_account : m.recipient_account) || null;
  const cpNombre = cp && cp.holder_name ? String(cp.holder_name).replace(/\s+/g, ' ').trim() : '';
  const cpBanco = cp && cp.institution && cp.institution.name ? String(cp.institution.name).trim() : '';
  const cpNumero = cp && cp.number ? String(cp.number).slice(-4) : '';
  let description = String(m.description || '').replace(/\s+/g, ' ').trim();
  const sinGlosa = !/[A-Za-z]{3}/.test(description.replace(/^(TRANSF\w*|TEF|ABONO|CARGO|TRASPASO|DEPOSITO)\b/i, ''));
  if (cpNombre && sinGlosa) {
    description = `${amount >= 0 ? 'Transferencia de' : 'Transferencia a'} ${cpNombre}${cpBanco ? ' · ' + cpBanco : ''}`;
  } else if (cpNombre && !description.toUpperCase().includes(cpNombre.toUpperCase().split(' ')[0])) {
    description = `${description} · ${amount >= 0 ? 'de' : 'a'} ${cpNombre}`;
  }
  return {
    id: m.id,
    amount,
    currency: m.currency || 'CLP',
    description,
    comment: m.comment ? String(m.comment).trim() : '',
    post_date: String(m.post_date || '').slice(0, 10),
    transaction_date: m.transaction_date ? String(m.transaction_date).slice(0, 10) : null,
    type: m.type || 'other',
    reference_id: m.reference_id || null,
    contraparte: cpNombre,
    contraparte_banco: cpBanco,
    contraparte_numero: cpNumero,
  };
}

// Lee el header Link y devuelve true si hay página siguiente.
function haySiguiente(headers) {
  const link = headers && (headers.link || headers.Link);
  if (!link) return false;
  return /rel="next"/.test(String(link));
}

// Movimientos de una cuenta desde `since` (YYYY-MM-DD). Pagina hasta agotar
// (cap de 40 páginas × 300 = 12.000 movimientos, más que suficiente).
async function movements(args) {
  const sk = limpiarKey(args && args.sk);
  const linkToken = limpiarKey(args && args.linkToken);
  const accountId = String((args && args.accountId) || '').trim();
  const since = String((args && args.since) || '').slice(0, 10);
  const until = String((args && args.until) || '').slice(0, 10);
  const v = validarSK(sk); if (v) return { ok: false, error: v };
  if (!linkToken) return { ok: false, error: 'Falta el link_token.' };
  if (!accountId) return { ok: false, error: 'Falta la cuenta.' };
  const out = [];
  try {
    for (let page = 1; page <= 40; page++) {
      const qs = [
        `link_token=${encodeURIComponent(linkToken)}`,
        'per_page=300',
        `page=${page}`,
        since ? `since=${encodeURIComponent(since)}` : '',
        until ? `until=${encodeURIComponent(until)}` : '',
      ].filter(Boolean).join('&');
      const r = await getJSON(`/v1/accounts/${encodeURIComponent(accountId)}/movements?${qs}`, sk);
      if (r.status < 200 || r.status >= 300) return { ok: false, error: mensajeError(r.status, r.json), status: r.status, detalle: detalleFintoc(r.status, r.json, r.raw), movements: out };
      const list = Array.isArray(r.json) ? r.json : [];
      for (const m of list) {
        if (m.status && m.status !== 'confirmed') continue;
        if (m.pending) continue;
        out.push(normalizarMovimiento(m));
      }
      if (list.length < 300 && !haySiguiente(r.headers)) break;
      if (!haySiguiente(r.headers)) break;
    }
    return { ok: true, movements: out };
  } catch (e) {
    return { ok: false, error: 'No pude conectar con Fintoc: ' + (e.message || 'error de red'), movements: out };
  }
}

module.exports = { test, link, accounts, movements, normalizarMovimiento };
