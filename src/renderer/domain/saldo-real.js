// src/renderer/domain/saldo-real.js
// Saldos reales de lo que está conectado: cuánta plata hay de verdad en
// Mercado Pago y de cuándo es el saldo que informa cada banco.
//
// ── Mercado Pago ──
// La API no entrega el saldo de la cuenta, pero sí dos informes:
//   · "Todas las transacciones" (settlement): todo lo que entra y sale de la
//     cuenta (cobros, transferencias recibidas, retiros, compras, préstamos).
//     La suma de sus filas es cuánto cambió el TOTAL.
//   · "Liberaciones" (release): el dinero DISPONIBLE después de cada
//     movimiento (columna BALANCE_AMOUNT). No incluye lo guardado en Reservas.
// Como total = disponible + reservas (+ por liberar), el total nunca puede
// ser menor que el disponible ni negativo. Recorriendo los dos informes se
// obtiene el total mínimo compatible con esas reglas en todo momento: es
// exacto si las Reservas llegaron a cero alguna vez dentro del período leído
// y, si no, es un piso ("tienes al menos…"). Cuando el usuario escribe el
// total que ve en su app de Mercado Pago queda exacto y desde ahí se mueve
// solo con los informes.
//
// Dos desfases que el cálculo absorbe (medidos con informes reales):
//   · Una compra con saldo sale del disponible al instante, pero su fila del
//     informe de transacciones puede llegar hasta 4 días después (cuando se
//     liquida). Se descuenta apenas aparece en el disponible ("adelanto") y
//     no se vuelve a descontar cuando llega su fila.
//   · Una devolución trae como "fecha de transacción" la de la venta
//     original (meses atrás): la plata se mueve en su fecha de liquidación.
//
// ── Bancos (Fintoc) ──
// Un Link puede dejar de actualizarse (refresh_status "interrupted") y seguir
// respondiendo con el saldo del último día que leyó. estadoBancos() dice qué
// bancos están atrasados y hasta qué día hay datos de todos.
//
// Lógica pura, sin DOM ni state global: se usa en el renderer
// (window.SaldoReal), en el main process y en pruebas (module.exports).

(function () {
  'use strict';

  const DIA_MS = 86400000;
  // Un movimiento puede figurar en un informe unos segundos antes que en el otro.
  const GRACIA_MS = 2 * 60000;
  // Memoria de filas ya sumadas. Cubre de sobra el solape entre
  // sincronizaciones (cada una relee los últimos 7 días).
  const VISTOS_MS = 12 * DIA_MS;
  // Cuánto puede tardar una fila en llegar al informe de transacciones
  // después de verse en el disponible (lo medido: hasta 4 días).
  const REZAGO_MS = 7 * DIA_MS;
  // Diferencia tolerada (en pesos) antes de dudar del total que escribió el usuario.
  const TOL_EXACTO = 500;
  // Un banco sin actualizarse más de estos días se avisa como atrasado.
  const DIAS_ATRASO = 3;
  // Filas que deshacen una operación anterior.
  const RE_REVERSA = /REFUND|CHARGEBACK|DISPUTE|CANCEL|REVERS/;

  function num(v) {
    let s = String(v == null ? '' : v).trim().replace(/[^\d.,\-]/g, '');
    if (!s) return 0;
    if (s.includes(',') && s.includes('.')) {
      if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
      else s = s.replace(/,/g, '');
    } else if (s.includes(',')) s = s.replace(',', '.');
    const n = parseFloat(s);
    return isFinite(n) ? n : 0;
  }
  const texto = (v) => { const s = String(v === undefined || v === null ? '' : v).trim(); return s.toLowerCase() === 'null' ? '' : s; };
  const claveMonto = (src, n) => `${src}|${Math.round(n)}`;

  // ---------- Filas de los informes → forma compacta ----------
  // Informe "Todas las transacciones": [{ k, t, n, src }]
  //   k = clave única de la fila · n = neto en pesos
  //   t = instante (ms) en que se movió la plata: el de la operación, salvo
  //       devoluciones y contracargos, que valen desde su liquidación.
  function compactarTransacciones(rows) {
    const out = [];
    (rows || []).forEach(r => {
      if (!r) return;
      const moneda = texto(r.TRANSACTION_CURRENCY) || texto(r.SETTLEMENT_CURRENCY) || 'CLP';
      if (moneda !== 'CLP') return;
      const fTx = texto(r.TRANSACTION_DATE), fLiq = texto(r.SETTLEMENT_DATE);
      const tTx = Date.parse(fTx), tLiq = Date.parse(fLiq);
      const tipo = texto(r.TRANSACTION_TYPE).toUpperCase();
      const reversa = RE_REVERSA.test(tipo);
      const t = (reversa && isFinite(tLiq)) ? tLiq : (isFinite(tTx) ? tTx : tLiq);
      if (!isFinite(t)) return;
      let n = texto(r.SETTLEMENT_NET_AMOUNT) !== '' ? num(r.SETTLEMENT_NET_AMOUNT) : (num(r.TRANSACTION_AMOUNT) + num(r.FEE_AMOUNT));
      if (!n) n = num(r.TRANSACTION_AMOUNT) + num(r.FEE_AMOUNT);
      if (!n) return;
      const src = texto(r.SOURCE_ID);
      // Dos devoluciones parciales de una misma venta comparten id y fecha de
      // origen: se distinguen por su liquidación.
      const fecha = reversa ? `${fTx}>${fLiq}` : (fTx || fLiq);
      out.push({ k: `${src}|${tipo}|${n}|${fecha}`, t, n, src });
    });
    return out;
  }
  // Informe de "Liberaciones": { filas: [{ t, ta, n, src, pots, res, D }], inicial: { t, D } | null, tieneSaldo }
  //   pots = traspaso entre el disponible y una Reserva (no cambia el total)
  //   res  = bloqueo/desbloqueo momentáneo previo a un pago o retiro
  //   D    = dinero disponible después de la fila
  function compactarLiberaciones(rows) {
    const filas = [];
    let inicial = null, tieneSaldo = false;
    (rows || []).forEach(r => {
      if (!r) return;
      const tipo = texto(r.RECORD_TYPE).toLowerCase();
      const t = Date.parse(texto(r.DATE));
      const saldoTxt = texto(r.BALANCE_AMOUNT);
      const D = saldoTxt === '' ? NaN : num(saldoTxt);
      if (tipo === 'initial_available_balance') {
        // Si se juntan varios informes, vale el saldo inicial del primero.
        if (isFinite(t) && isFinite(D)) { if (!inicial || t < inicial.t) inicial = { t, D }; tieneSaldo = true; }
        return;
      }
      if (tipo !== 'release' || !isFinite(t)) return;
      if (isFinite(D)) tieneSaldo = true;
      const desc = texto(r.DESCRIPTION).toLowerCase();
      const ta = Date.parse(texto(r.TRANSACTION_APPROVAL_DATE));
      filas.push({
        t,
        ta: isFinite(ta) ? ta : t,   // cuándo ocurrió la operación (un cobro puede liberarse días después)
        n: num(r.NET_CREDIT_AMOUNT) - num(r.NET_DEBIT_AMOUNT),
        src: texto(r.SOURCE_ID),
        pots: /^POTS/i.test(texto(r.EXTERNAL_REFERENCE)),
        res: /^reserve_for_/.test(desc),
        D,
      });
    });
    return { filas, inicial, tieneSaldo };
  }
  // Une dos lecturas del informe de liberaciones (ventanas consecutivas).
  function unirLiberaciones(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const ini = [a.inicial, b.inicial].filter(Boolean).sort((x, y) => x.t - y.t)[0] || null;
    return { filas: a.filas.concat(b.filas), inicial: ini, tieneSaldo: !!(a.tieneSaldo || b.tieneSaldo) };
  }

  // ---------- Total mínimo compatible con el disponible ----------
  // T = total actual (ya incluye las filas de transacciones contadas).
  // Recorre el informe de liberaciones y devuelve:
  //   falta     = cuánto hay que subir T para que en ningún momento el total
  //               haya sido menor que el disponible informado;
  //   aparte    = movimientos del disponible que el total todavía no trae y
  //               hay que aplicarle (ver abajo); suma = su total;
  //   hastaRel  = hasta dónde quedó leído; ult = último disponible conocido.
  // Ante la duda sobre el orden de dos movimientos se elige siempre la
  // lectura que exige MENOS (un piso demasiado alto sería inventar plata):
  //   · un abono cuenta en el total desde que aparece en cualquiera de los
  //     dos informes (un cobro entra al total al aprobarse y al disponible al
  //     liberarse, que puede ser días después);
  //   · un cargo cuenta recién cuando ya figura en los dos.
  // o.desde  = solo se procesan las filas del disponible posteriores a esto.
  // o.fin    = instante hasta el que llega el informe de transacciones.
  // o.iniSet = desde cuándo hay filas de transacciones: antes de eso no se
  //   puede reconstruir el total, así que no se revisa.
  // o.ancla  = cuándo escribió el usuario su total.
  // o.adel   = adelantos ya aplicados en lecturas anteriores.
  // "Aparte" va:
  //   · adelanto: un movimiento reciente del disponible que el informe de
  //     transacciones todavía no trae (compra con saldo sin liquidar);
  //   · un cobro aprobado antes del ancla y liberado después: estaba "por
  //     liberar" y no venía en el total que escribió el usuario.
  function _calzarConDisponible(T, W, rel, o) {
    const desde = isFinite(o.desde) ? o.desde : -Infinity;
    const iniSet = isFinite(o.iniSet) ? o.iniSet : -Infinity;
    const tAncla = isFinite(o.ancla) ? o.ancla : -Infinity;
    const previos = o.adel || {};
    const filas = (rel && rel.filas) || [];
    let fin = isFinite(o.fin) ? o.fin : -Infinity;
    if (!isFinite(o.fin)) { W.forEach(w => { if (w.t > fin) fin = w.t; }); filas.forEach(f => { if (f.t > fin) fin = f.t; }); }
    // Emparejar cada movimiento del disponible con el exterior (ni reserva ni
    // bloqueo) con su fila del informe de transacciones: mismo id y monto.
    const libres = new Map();
    W.forEach((w, i) => {
      const k = claveMonto(w.src, w.n);
      if (!libres.has(k)) libres.set(k, []);
      libres.get(k).push(i);
    });
    const parDe = new Array(W.length).fill(-1);
    const aparte = [];
    const usadas = {};
    filas.forEach((f, j) => {
      if (f.res || f.pots || !f.n) return;
      const k = claveMonto(f.src, f.n);
      const lista = libres.get(k);
      if (lista && lista.length) {
        let mejor = 0;
        for (let x = 1; x < lista.length; x++) if (Math.abs(W[lista[x]].t - f.t) < Math.abs(W[lista[mejor]].t - f.t)) mejor = x;
        const i = lista.splice(mejor, 1)[0];
        parDe[i] = j;
        const w = W[i];
        if (w.n > 0 && w.t <= tAncla && f.t > tAncla && f.t > desde && f.t - w.t > GRACIA_MS) aparte.push({ j, n: w.n });
        return;
      }
      // Sin fila en transacciones. ¿Es reciente y la ventana leída la
      // habría traído si ya existiera? Entonces viene en camino.
      if (!(f.t > desde) || !(f.t > tAncla)) return;
      const origen = f.n > 0 ? f.ta : f.t;
      if (origen < iniSet || !(f.t > fin - REZAGO_MS)) return;
      if (previos[k] || usadas[k]) return;
      usadas[k] = true;
      aparte.push({ j, n: f.n, k, t: f.t });
    });
    let falta = 0, ultima = desde;
    const revisar = (D, t, k) => {
      // Lo que a este punto todavía no había pasado no estaba en el total.
      let despues = 0;
      for (let i = 0; i < W.length; i++) {
        const w = W[i], j = parDe[i];
        const liberada = j >= 0 && j <= k;
        const antes = w.n > 0 ? (liberada || w.t <= t + GRACIA_MS) : ((j < 0 || liberada) && w.t <= t);
        if (!antes) despues += w.n;
      }
      let extra = 0;
      for (const s of aparte) if (s.j <= k) extra += s.n;
      const totalEntonces = T - despues + extra;
      if (D - totalEntonces > falta) falta = D - totalEntonces;
    };
    const ini = rel && rel.inicial;
    if (ini && isFinite(ini.D) && ini.t > desde && ini.t >= iniSet) revisar(ini.D, ini.t, -1);
    let ult = (ini && isFinite(ini.D)) ? { t: ini.t, D: ini.D } : null;
    filas.forEach((f, k) => {
      if (f.t > ultima) ultima = f.t;
      if (f.res || !isFinite(f.D)) return;
      if (!ult || f.t >= ult.t) ult = { t: f.t, D: f.D };
      if (f.t > desde && f.t >= iniSet) revisar(f.D, f.t, k);
    });
    let suma = 0;
    for (const s of aparte) suma += s.n;
    return { falta, suma, aparte, hastaRel: ultima, ult, fin };
  }

  // El total tampoco pudo ser negativo en ningún momento: si salió más plata
  // de la que el cálculo creía que había, había más.
  function _faltaNoNegativo(T, W) {
    let falta = 0, despues = 0;
    for (let i = W.length - 1; i >= 0; i--) {
      const w = W[i];
      if (w.n < 0) {
        // Abonos casi simultáneos se dan por recibidos antes del cargo.
        let cerca = 0;
        for (let j = i + 1; j < W.length && W[j].t <= w.t + GRACIA_MS; j++) if (W[j].n > 0) cerca += W[j].n;
        const totalEntonces = T - despues + cerca;
        if (-totalEntonces > falta) falta = -totalEntonces;
      }
      despues += w.n;
    }
    return falta;
  }

  // ---------- Avance del saldo entre sincronizaciones ----------
  // estado = lo que la app guarda: { T, hasta, hastaRel, relAl, vistos: { k: t },
  //   adel: { k: { t, n } }, ancla: { t } | null, exacto, disponible,
  //   disponibleAt } o null.
  // set = filas compactas del informe de transacciones (la ventana leída,
  //   completa: también las filas que ya se habían contado).
  // rel = compactarLiberaciones(...) o null si esta vez no se leyó.
  // opts.finSet = instante (ms) hasta el que llega el informe de transacciones.
  // opts.iniSet = instante (ms) desde el que parte.
  // opts.finRel = instante (ms) hasta el que llega el informe de liberaciones
  //   (si no se indica, se asume que llega hasta finSet).
  // Devuelve { estado, total, disponible, reservas, minimo, delta, subio,
  //   nuevas } o null si todavía no se puede saber (primera vez sin informe
  //   de liberaciones).
  function avanzar(estado, set, rel, opts) {
    const previo = (estado && typeof estado.T === 'number' && isFinite(estado.T)) ? estado : null;
    const conRel = !!(rel && rel.tieneSaldo);
    if (!previo && !conRel) return null;
    const W = (set || []).filter(f => f && isFinite(f.t) && f.n).slice().sort((a, b) => a.t - b.t);
    const tAncla = previo && previo.ancla && isFinite(previo.ancla.t) ? previo.ancla.t : -Infinity;
    const tHasta = previo && isFinite(previo.hasta) ? previo.hasta : -Infinity;
    const vistos = Object.assign({}, previo && previo.vistos);
    const adel = Object.assign({}, previo && previo.adel);

    // 1) Filas nuevas: cambian el total (salvo las que ya se habían
    //    adelantado al verlas en el disponible).
    let delta = 0, nuevas = 0, hasta = tHasta;
    W.forEach(f => {
      if (f.t <= tAncla) return;                       // ya estaba en el total que escribió el usuario
      if (previo && f.t <= tHasta - VISTOS_MS) return; // más vieja que la memoria: ya contada
      if (vistos[f.k] !== undefined) return;
      vistos[f.k] = f.t; nuevas++;
      if (f.t > hasta) hasta = f.t;
      const ka = claveMonto(f.src, f.n);
      if (adel[ka]) { delete adel[ka]; return; }
      delta += f.n;
    });
    let T = (previo ? previo.T : 0) + delta;
    let subio = 0;
    let hastaRel = previo && isFinite(previo.hastaRel) ? previo.hastaRel : -Infinity;
    let relAl = previo && isFinite(previo.relAl) ? previo.relAl : null;
    let exacto = !!(previo && previo.exacto);
    let disponible = previo ? previo.disponible : null;
    let disponibleAt = previo ? previo.disponibleAt : null;

    // 2) El total nunca pudo ser negativo…
    const f0 = _faltaNoNegativo(T, W);
    if (f0 > 0.5) { subio += f0; T += f0; }

    // 3) …ni menor que el disponible.
    if (conRel) {
      const r = _calzarConDisponible(T, W, rel, {
        desde: previo ? hastaRel : -Infinity,
        fin: opts && isFinite(opts.finSet) ? opts.finSet : NaN,
        iniSet: opts && isFinite(opts.iniSet) ? opts.iniSet : -Infinity,
        ancla: tAncla, adel,
      });
      if (isFinite(r.hastaRel)) hastaRel = r.hastaRel;
      if (r.falta > 0.5) { subio += r.falta; T += r.falta; }
      if (r.suma) { T += r.suma; delta += r.suma; }
      r.aparte.forEach(a => { if (a.k) adel[a.k] = { t: a.t, n: a.n }; });
      if (r.ult && (disponibleAt == null || r.ult.t >= disponibleAt)) { disponible = r.ult.D; disponibleAt = r.ult.t; }
      // El disponible vale hasta donde llega el informe de liberaciones.
      const finRel = (opts && isFinite(opts.finRel)) ? Math.min(r.fin, opts.finRel) : r.fin;
      if (isFinite(finRel)) relAl = relAl === null ? finRel : Math.max(relAl, finRel);
    }
    if (exacto && subio > TOL_EXACTO) exacto = false;
    if (!previo) exacto = false;

    // Las memorias se podan: lo anterior a "hasta − 12 días" ya no se relee.
    const limite = (isFinite(hasta) ? hasta : (relAl !== null ? relAl : Date.now())) - VISTOS_MS;
    Object.keys(vistos).forEach(k => { if (vistos[k] < limite) delete vistos[k]; });
    Object.keys(adel).forEach(k => { if (!adel[k] || adel[k].t < limite) delete adel[k]; });

    const nuevo = {
      T, hasta: isFinite(hasta) ? hasta : null, hastaRel: isFinite(hastaRel) ? hastaRel : null, relAl,
      vistos, adel, ancla: previo && previo.ancla ? previo.ancla : null, exacto,
      disponible: (disponible === null || disponible === undefined) ? null : disponible, disponibleAt: disponibleAt || null,
    };
    return Object.assign({ estado: nuevo, delta, subio, nuevas }, resumen(nuevo));
  }

  // El usuario escribió el total que ve en Mercado Pago (disponible +
  // reservas): desde ese instante el total es ese y solo cuentan los
  // movimientos posteriores.
  function anclar(estado, total, ahoraMs) {
    const t = isFinite(ahoraMs) ? ahoraMs : Date.now();
    const e = estado && typeof estado === 'object' ? estado : {};
    return {
      T: Number(total) || 0, hasta: isFinite(e.hasta) ? e.hasta : null, hastaRel: isFinite(e.hastaRel) ? e.hastaRel : null,
      relAl: isFinite(e.relAl) ? e.relAl : null,
      vistos: Object.assign({}, e.vistos), adel: {}, ancla: { t }, exacto: true,
      disponible: (e.disponible === undefined ? null : e.disponible), disponibleAt: e.disponibleAt || null,
    };
  }

  // ¿El total que escribió el usuario es menor que lo que los informes
  // prueban que hay? Devuelve ese piso, o 0 si no hay contradicción.
  function pisoQueContradice(estado, total) {
    if (!estado || typeof estado.T !== 'number' || !isFinite(estado.T) || estado.exacto) return 0;
    const piso = Math.round(estado.T);
    return (Number(total) || 0) < piso - TOL_EXACTO ? piso : 0;
  }

  // Lo que se muestra: total, disponible y reservas (lo que no está
  // disponible). El detalle solo se entrega si el disponible es al menos tan
  // reciente como el último movimiento contado.
  function resumen(estado) {
    if (!estado || typeof estado.T !== 'number' || !isFinite(estado.T)) return null;
    // Un piso se redondea hacia abajo: con $0,6 disponibles, "al menos $1" no sería cierto.
    const total = Math.max(estado.exacto ? Math.round(estado.T) : Math.floor(estado.T + 1e-6), 0);
    const hayDisp = !(estado.disponible === null || estado.disponible === undefined || !isFinite(estado.disponible));
    const alDia = hayDisp && (!isFinite(estado.hasta) || (isFinite(estado.relAl) && estado.relAl >= estado.hasta - GRACIA_MS));
    const disp = alDia ? Math.min(Math.max(Math.round(estado.disponible), 0), total) : null;
    return {
      total,
      disponible: disp,
      reservas: disp === null ? null : Math.max(0, total - disp),
      minimo: !estado.exacto,
    };
  }

  // ---------- Bancos conectados ----------
  function _ymdLocal(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  // links = state.config.fintoc.links. Cada link puede traer
  //   estado: { refresh_status, last_time_refreshed }  (leído de Fintoc)
  //   cuentas[].refreshed_at                            (de cuándo es su saldo)
  // Devuelve { hay, bancos: [{ id, label, actualizado, ymd, dias, interrumpido,
  //   atrasado }], atrasados, alDia, frescoHasta } — frescoHasta es el último
  //   día (YYYY-MM-DD) del que hay datos de TODOS los bancos, o null si no
  //   se sabe.
  function estadoBancos(links, ahoraMs) {
    const ahora = isFinite(ahoraMs) ? ahoraMs : Date.now();
    const bancos = [];
    (links || []).forEach(l => {
      if (!l) return;
      const est = l.estado || {};
      const fechas = [];
      const tLink = Date.parse(est.last_time_refreshed || '');
      if (isFinite(tLink)) fechas.push(tLink);
      (l.cuentas || []).forEach(c => { const t = Date.parse((c && c.refreshed_at) || ''); if (isFinite(t)) fechas.push(t); });
      const actualizado = fechas.length ? Math.max.apply(null, fechas) : null;
      const dias = actualizado === null ? null : Math.max(0, Math.floor((ahora - actualizado) / DIA_MS));
      const interrumpido = String(est.refresh_status || '').toLowerCase() === 'interrupted' || est.active === false;
      // Sin fecha conocida no se acusa atraso (versión anterior de la app o
      // Fintoc no la informó): solo se avisa lo que se sabe.
      const atrasado = actualizado !== null && dias >= DIAS_ATRASO;
      bancos.push({ id: l.id, label: l.label || 'Banco', actualizado, ymd: actualizado === null ? null : _ymdLocal(actualizado), dias, interrumpido, atrasado });
    });
    const atrasados = bancos.filter(b => b.atrasado);
    const conFecha = bancos.filter(b => b.actualizado !== null);
    const frescoHasta = (bancos.length && conFecha.length === bancos.length)
      ? _ymdLocal(Math.min.apply(null, conFecha.map(b => b.actualizado))) : null;
    return { hay: bancos.length > 0, bancos, atrasados, alDia: atrasados.length === 0, frescoHasta };
  }

  // "16 nov" / "16 nov 2025" (si no es de este año).
  function fechaCorta(ymd, hoyYmd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
    if (!m) return '';
    const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    const base = `${Number(m[3])} ${MESES[Number(m[2]) - 1] || ''}`;
    return hoyYmd && String(hoyYmd).slice(0, 4) !== m[1] ? `${base} ${m[1]}` : base;
  }

  const api = { compactarTransacciones, compactarLiberaciones, unirLiberaciones, avanzar, anclar, pisoQueContradice, resumen, estadoBancos, fechaCorta, num, DIAS_ATRASO };
  if (typeof window !== 'undefined') window.SaldoReal = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
