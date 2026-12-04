// src/renderer/domain/plan-financiero.js
// Diagnóstico y plan financiero personal (tarjeta "Tu salud financiera" del
// dashboard en modo personal). Funciones puras: todo lo que necesitan llega
// por parámetro, así se pueden probar con datos reales fuera de la app.
//
// API: window.PlanFinanciero = {
//   calcular(input) → { meses, ingresoMes, gastoMes, resultadoMes, liquidez,
//     tarjetas, deudas, proximos, pasos, alertasGasto, datos, indicadores,
//     score, diagnostico },
//   ingresosRegulares(state, hoy), firmaPasivos(state, saldoCuenta, saldoDeuda),
//   sumarDias(ymd, n), diasEntre(a, b)
// }
//
// input = {
//   state, hoy: 'YYYY-MM-DD',
//   saldoCuenta(id) → número          (calcularSaldoCuenta del renderer)
//   saldoDeuda(d) → número            (Deudas.saldoPendiente)
//   proximoPago(d, hoy) → 'YYYY-MM-DD' (Deudas.proximoPago)
//   ingresosPorMes: { 'YYYY-MM': monto }  (ventasPorMes del renderer)
//   cargos: CargosRegulares.detectar(state, …)  (los `vigente: false` se ignoran)
//   creditoSinCuotaPara(cargo) → deuda | null
//   patrimonio: { neto, activos, pasivos }, snaps: [{ ym, neto, firma }]
//   — opcionales (sin ellos se calcula con lo que haya) —
//   bancos: SaldoReal.estadoBancos(...)   qué bancos están atrasados y hasta
//           qué día hay datos de todos (frescoHasta)
//   noGasto(categoria) → bool             categorías que no son gasto (plata
//           que sigue siendo del usuario en otra cuenta)
//   datosDesde: 'YYYY-MM-DD'              desde cuándo hay datos de todo lo conectado
//   prestamosSinRegistrar: [{ acreedor, monto, fecha }]
//   pareceCredito(deuda) → bool           ¿es un crédito con cuota mensual?
//   snaps[].atrasado                      foto tomada con bancos atrasados
// }
//
// Regla de fondo: no afirmar lo que los datos no permiten. Un mes solo se
// promedia si está completo (terminó, hay datos de todo lo conectado desde
// su primer día y los bancos se actualizaron hasta su último día); con los
// bancos atrasados el resultado lleva `desactualizado` y es aproximado.

(function () {
  'use strict';

  const DIA = 86400000;
  const CAT_TARJETA = 'Pago tarjeta de crédito';
  const CAT_DEUDAS = 'Deudas / Créditos';
  const RX_CREDITO = /PRESTAMO|PRÉSTAMO|CREDITO|CRÉDITO|LINEA DE CRED|LÍNEA DE CRÉD|HIPOTEC|DIVIDENDO|AMORTIZACION/i;
  const RX_NO_CUOTA = /IMPUESTO|INTERES|INTERÉS|COMISION|COMISIÓN/i;
  // El pago de una tarjeta no es la cuota de un crédito: lo que se debe ahí
  // ya está en la tarjeta.
  const RX_PAGO_TARJETA = /\b(PAGO|ABONO)\b.{0,30}\b(TARJETA|TC\b|T\. ?CR[EÉ]D)/i;
  const LIQUIDAS = new Set(['caja', 'banco', 'webpay', 'mercadopago', 'stripe', 'otro']);

  function n(x) { const v = Number(x); return isFinite(v) ? v : 0; }
  function sumarDias(ymd, k) {
    const d = new Date(ymd + 'T12:00:00');
    d.setDate(d.getDate() + k);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function diasEntre(a, b) { return Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / DIA); }
  function sumarMes(ymd, dia) {
    const y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7)); // m: 1-12 → mes siguiente
    const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
    const ult = new Date(ny, nm, 0).getDate();
    return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(dia, ult)).padStart(2, '0')}`;
  }
  // Nombre legible de un crédito detectado por su glosa.
  function nombreCredito(c) {
    const t = `${c.glosa || ''} ${c.nombre || ''}`;
    if (/LINEA DE CRED|LÍNEA DE CRÉD/i.test(t)) return 'línea de crédito';
    if (/HIPOTEC|DIVIDENDO/i.test(t)) return 'crédito hipotecario';
    if (/PRESTAMO|PRÉSTAMO|CREDITO|CRÉDITO/i.test(t)) return 'crédito';
    return String(c.nombre || 'crédito').replace(/[:\s]+$/, '').toLowerCase();
  }
  function mediana(a) {
    const s = a.slice().sort((x, y) => x - y);
    if (!s.length) return 0;
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  const pesos = (x) => '$' + Math.round(Math.abs(n(x))).toLocaleString('es-CL');
  const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  // "16 nov" (con el año si no es el de hoy).
  function fechaCorta(ymd, hoy) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
    if (!m) return '';
    const base = `${Number(m[3])} ${MESES_CORTOS[Number(m[2]) - 1] || ''}`;
    return hoy && String(hoy).slice(0, 4) !== m[1] ? `${base} ${m[1]}` : base;
  }
  function ultimoDiaMes(ym) {
    const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
    return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  }
  function listaY(nombres) {
    const l = nombres.filter(Boolean);
    return l.length <= 1 ? (l[0] || '') : `${l.slice(0, -1).join(', ')} y ${l[l.length - 1]}`;
  }
  // Próxima fecha de algo que se repite cada mes. Si la fecha esperada ya
  // pasó hace poco (≤ 3 días) se muestra como "por estos días"; si pasó hace
  // más, se corre al mes siguiente.
  function proximaDesde(fecha, dia, hoy) {
    let f = fecha;
    let guard = 0;
    while (f && f < hoy && diasEntre(f, hoy) > 3 && guard++ < 24) f = sumarMes(f, dia || Number(f.slice(8, 10)));
    return f;
  }

  // Ingresos que se repiten cada mes (sueldo, arriendo, mesada…): monto
  // parecido (±25 %) y día del mes parecido (±6) en al menos 2 meses de los
  // últimos 4. Solo estos cuentan como "plata que va a entrar".
  function ingresosRegulares(state, hoy) {
    const limite = sumarDias(hoy, -125);
    const ingresos = (state.ventasManuales || []).filter(v => v && typeof v.fecha === 'string'
      && v.fecha >= limite && v.fecha <= hoy && n(v.monto) >= 50000 && v.tipo_ingreso !== 'negocio');
    const grupos = [];
    ingresos.slice().sort((a, b) => n(b.monto) - n(a.monto)).forEach(v => {
      const m = n(v.monto);
      const g = grupos.find(x => Math.abs(m - x.ref) <= x.ref * 0.25);
      if (g) { g.items.push(v); g.ref = mediana(g.items.map(x => n(x.monto))); }
      else grupos.push({ ref: m, items: [v] });
    });
    const out = [];
    grupos.forEach(g => {
      const porMes = {};
      g.items.forEach(v => { const ym = v.fecha.slice(0, 7); (porMes[ym] = porMes[ym] || []).push(v); });
      const meses = Object.keys(porMes);
      if (meses.length < 2) return;
      if (g.items.length > meses.length * 1.5) return; // varias veces al mes: no es un ingreso fijo
      const dias = g.items.map(v => Number(v.fecha.slice(8, 10)));
      const diaMed = Math.round(mediana(dias));
      const cerca = dias.filter(d => Math.abs(d - diaMed) <= 6).length;
      if (cerca / dias.length < 0.6) return;
      const orden = g.items.slice().sort((a, b) => a.fecha.localeCompare(b.fecha));
      const ultimo = orden[orden.length - 1];
      // Se pronostica con el nivel reciente: si los dos últimos pagos son
      // casi iguales (±5 %) vale el último; si no, la mediana de los tres
      // últimos. (Si el sueldo cambió, la mediana de todo el período miente.)
      const montos = orden.map(v => n(v.monto));
      const ult = montos[montos.length - 1], pen = montos[montos.length - 2];
      const monto = Math.round(Math.abs(ult - pen) <= Math.max(ult, pen) * 0.05 ? ult : mediana(montos.slice(-3)));
      const proxima = proximaDesde(sumarMes(ultimo.fecha, diaMed), diaMed, hoy);
      const desc = String(ultimo.descripcion || ultimo.cliente || '').replace(/^Mercado Pago · /, '').slice(0, 40);
      out.push({ monto, montoAnterior: Math.round(mediana(montos)), diaMes: diaMed, meses: meses.length, ultima: ultimo.fecha, proxima, nombre: desc || 'Ingreso que se repite', tipo: ultimo.tipo_ingreso || '' });
    });
    return out.sort((a, b) => b.monto - a.monto);
  }

  // Firma de los pasivos registrados: si cambia (registraste una deuda o una
  // tarjeta nueva), comparar el patrimonio contra una foto anterior mentiría.
  // También lleva las cuentas cuyo saldo viene de Mercado Pago ("m:"): una
  // foto tomada con el saldo calculado no se compara con una con el saldo real.
  function firmaPasivos(state, saldoCuenta, saldoDeuda) {
    const ids = [];
    (state.deudas || []).forEach(d => { if (saldoDeuda(d) > 0) ids.push('d:' + d.id); });
    ((state.config && state.config.cuentas) || []).forEach(c => {
      if (c.tipo === 'tarjeta' && !c.otra_entidad) ids.push('t:' + c.id);
      else if (c.saldo_banco_origen === 'mercadopago' && !c.otra_entidad) ids.push('m:' + c.id);
    });
    return ids.sort().join('|');
  }
  // La firma sin las marcas de saldo: solo deudas y tarjetas.
  function firmaSoloPasivos(firma) {
    return String(firma || '').split('|').filter(x => x && x.slice(0, 2) !== 'm:').join('|');
  }

  function calcular(input) {
    const st = input.state;
    const hoy = input.hoy;
    const hoyYM = hoy.slice(0, 7);
    const cfg = st.config || {};
    const cuentas = cfg.cuentas || [];
    const saldoCuenta = input.saldoCuenta;
    const saldoDeuda = input.saldoDeuda;

    // ── ¿Hasta cuándo llegan los datos? ──
    const bancos = (input.bancos && input.bancos.hay) ? input.bancos : null;
    const atrasados = bancos ? (bancos.atrasados || []) : [];
    let desactualizado = null;
    if (atrasados.length) {
      const desde = bancos.frescoHasta || atrasados.map(b => b.ymd).filter(Boolean).sort()[0] || null;
      if (desde) {
        const todos = atrasados.length === (bancos.bancos || []).length;
        const cuando = fechaCorta(desde, hoy);
        const titulo = todos ? `Tus bancos no se actualizan desde el ${cuando}`
          : `${listaY(atrasados.map(b => b.label))} no se actualiza${atrasados.length > 1 ? 'n' : ''} desde el ${cuando}`;
        desactualizado = { desde, bancos: atrasados.map(b => b.label), todos, titulo, texto: `${titulo}: lo que pasó después no está en estos números.` };
      }
    }
    const frescoHasta = (bancos && bancos.frescoHasta) || null;
    const datosDesde = input.datosDesde ? String(input.datosDesde).slice(0, 10) : null;
    const noGasto = typeof input.noGasto === 'function' ? input.noGasto : () => false;
    const pareceCredito = typeof input.pareceCredito === 'function' ? input.pareceCredito
      : (d) => RX_CREDITO.test(`${d.acreedor || ''} ${d.descripcion || ''}`) || /BANCO/i.test(d.acreedor || '');

    // ── Últimos 3 meses completos: lo que entró, lo que salió ──
    const ingPM = Object.assign({}, input.ingresosPorMes || {});
    const gasPM = {}, tarjPM = {}, catPM = {}, noGasPM = {};
    (st.gastos || []).forEach(g => {
      const ym = String(g.fecha || '').slice(0, 7);
      if (!ym) return;
      const m = n(g.monto);
      const c = g.categoria || 'Por clasificar';
      (catPM[ym] = catPM[ym] || {})[c] = (catPM[ym][c] || 0) + m;
      // Lo que pasó a otra cuenta del usuario no es gasto: se lleva aparte.
      if (noGasto(c)) { noGasPM[ym] = (noGasPM[ym] || 0) + m; return; }
      gasPM[ym] = (gasPM[ym] || 0) + m;
      if (g.categoria === CAT_TARJETA) tarjPM[ym] = (tarjPM[ym] || 0) + m;
    });
    const conIngreso = Object.keys(ingPM).filter(ym => ingPM[ym] > 0).sort();
    const primerMes = conIngreso[0] || null;
    const terminados = [...new Set([...Object.keys(ingPM), ...Object.keys(gasPM)])]
      .filter(ym => ym < hoyYM && (!primerMes || ym >= primerMes) && (n(ingPM[ym]) || n(gasPM[ym]))).sort();
    // Un mes terminado igual puede estar incompleto en los datos.
    const incompleto = (ym) => (frescoHasta && ultimoDiaMes(ym) > frescoHasta) ? 'bancos'
      : ((datosDesde && `${ym}-01` < datosDesde) ? 'historial' : null);
    const completos = terminados.filter(ym => !incompleto(ym));
    const filaMes = (ym) => ({ ym, ingreso: n(ingPM[ym]), gasto: n(gasPM[ym]), resultado: n(ingPM[ym]) - n(gasPM[ym]) });
    const meses = completos.slice(-3).map(filaMes);
    const mesesExcluidos = terminados.slice(-3).filter(ym => incompleto(ym)).map(ym => ({ ym, motivo: incompleto(ym) }));
    const prom = (f) => meses.length ? meses.reduce((s, x) => s + f(x), 0) / meses.length : 0;
    const ingresoMes = prom(x => x.ingreso);
    const gastoMes = prom(x => x.gasto);
    const resultadoMes = ingresoMes - gastoMes;
    const tarjetasMes = prom(x => n(tarjPM[x.ym]));
    const noGastoMes = prom(x => n(noGasPM[x.ym]));
    // Cómo venía antes: los (hasta) 3 meses completos anteriores a esos.
    const previos = completos.slice(0, -3).slice(-3).map(filaMes);
    const promPrev = (f) => previos.reduce((s, x) => s + f(x), 0) / previos.length;
    const cambio = (antes, ahora) => antes > 0 ? (ahora - antes) / antes : null;
    const tendencia = (meses.length && previos.length >= 2) ? {
      meses: previos.map(x => x.ym),
      gasto: { antes: promPrev(x => x.gasto), ahora: gastoMes, cambio: cambio(promPrev(x => x.gasto), gastoMes) },
      ingreso: { antes: promPrev(x => x.ingreso), ahora: ingresoMes, cambio: cambio(promPrev(x => x.ingreso), ingresoMes) },
    } : null;

    // ── Plata disponible hoy ──
    const liquidas = cuentas.filter(c => LIQUIDAS.has(c.tipo) && !c.excluir_del_total && !c.otra_entidad);
    const descuadradas = [], pisos = [];
    let disponible = 0;
    liquidas.forEach(c => {
      const s = n(saldoCuenta(c.id));
      const delBanco = c.saldo_banco !== undefined && c.saldo_banco !== null && c.saldo_banco !== '';
      // Una cuenta calculada (sin saldo del banco) no puede quedar bajo cero:
      // si pasa, el cálculo perdió algún movimiento. Cuenta como 0 y se avisa.
      if (!delBanco && s < 0) { descuadradas.push({ id: c.id, nombre: c.nombre, tipo: c.tipo, saldo: s }); return; }
      // Saldo que es un piso ("al menos"): la plata real puede ser más.
      if (c.saldo_minimo === true) pisos.push({ id: c.id, nombre: c.nombre, saldo: s });
      disponible += s;
    });
    // Plata que salió de una cuenta hacia un banco y todavía no aparece ahí.
    // Solo lo reciente: lo que salió hace más de una semana contada desde el
    // último día con datos de los bancos ya no está "en camino" (llegó y ya
    // está en el saldo, o se fue a otra parte).
    const idsLiquidas = new Set(liquidas.map(c => c.id));
    const corteCamino = sumarDias((frescoHasta && frescoHasta < hoy) ? frescoHasta : hoy, -7);
    const enCamino = (st.transferencias || []).filter(t => t && t.cuenta_destino === '__transito__' && idsLiquidas.has(t.cuenta_origen)
      && String(t.fecha || '').slice(0, 10) > corteCamino)
      .reduce((a, t) => {
        const f = String(t.fecha || '').slice(0, 10);
        return { n: a.n + 1, monto: a.monto + n(t.monto), desde: (f && (!a.desde || f < a.desde)) ? f : a.desde };
      }, { n: 0, monto: 0, desde: null });
    const diasColchon = gastoMes > 0 ? Math.max(0, disponible) / (gastoMes / 30) : null;
    const mesesColchon = gastoMes > 0 ? Math.max(0, disponible) / gastoMes : null;

    // ── Tarjetas ──
    const tarjetas = cuentas.filter(c => c.tipo === 'tarjeta' && !c.otra_entidad).map(c => {
      const deuda = Math.max(0, -n(saldoCuenta(c.id)));
      const cupo = n(c.cupo);
      const tasaM = (c.tasa_mensual !== undefined && c.tasa_mensual !== null && c.tasa_mensual !== '') ? n(c.tasa_mensual) : null;
      return { id: c.id, nombre: c.nombre, banco: c.banco || '', deuda, cupo, uso: cupo > 0 ? deuda / cupo : null, tasaM, interesMes: tasaM != null ? deuda * tasaM / 100 : null };
    });
    const conTasa = tarjetas.filter(t => t.deuda > 0).every(t => t.tasaM != null);
    const ordenTarjetas = tarjetas.filter(t => t.deuda > 0).sort((a, b) => conTasa
      ? ((b.tasaM - a.tasaM) || (a.deuda - b.deuda))
      : ((n(b.uso > 1) - n(a.uso > 1)) || (n(b.uso) - n(a.uso)) || (a.deuda - b.deuda)));
    const deudaTarjetas = tarjetas.reduce((s, t) => s + t.deuda, 0);
    const cupoConocido = tarjetas.filter(t => t.cupo > 0);
    const usoTarjetas = cupoConocido.length ? cupoConocido.reduce((s, t) => s + t.deuda, 0) / cupoConocido.reduce((s, t) => s + t.cupo, 0) : null;
    const interesTarjetasMes = conTasa && tarjetas.some(t => t.deuda > 0) ? tarjetas.reduce((s, t) => s + n(t.interesMes), 0) : null;

    // ── Créditos y cuotas ──
    const pendientes = (st.deudas || []).filter(d => saldoDeuda(d) > 0);
    // Solo los cargos que siguen corriendo: uno que dejó de cobrarse no es un pago del mes.
    const cargos = (input.cargos || []).filter(c => c && c.vigente !== false);
    const esPagoTarjeta = (c) => c.categoria === CAT_TARJETA || RX_PAGO_TARJETA.test(`${c.glosa || ''} ${c.nombre || ''}`);
    const esCredito = (c) => c.monto >= 5000 && !RX_NO_CUOTA.test(`${c.glosa || ''} ${c.nombre || ''}`) && !esPagoTarjeta(c)
      && (c.categoria === CAT_DEUDAS || RX_CREDITO.test(c.glosa || '') || RX_CREDITO.test(c.nombre || ''));
    const cubiertoPorDeuda = (c) => pendientes.some(d => n(d.cuota_mensual) > 0 && Math.abs(n(d.cuota_mensual) - c.monto) <= c.monto * 0.05);
    const creditosDet = cargos.filter(c => esCredito(c) && !cubiertoPorDeuda(c)).map(c => ({
      cargo: c, deuda: input.creditoSinCuotaPara ? input.creditoSinCuotaPara(c) : null,
    }));
    // Cada crédito recibe una sola cuota detectada (la más grande, que llega
    // primero): las demás son otros créditos todavía sin registrar.
    const deudaUsada = new Set();
    creditosDet.forEach(x => {
      if (!x.deuda) return;
      if (deudaUsada.has(x.deuda.id)) x.deuda = null; else deudaUsada.add(x.deuda.id);
    });
    const deudas = pendientes.map(d => {
      const det = creditosDet.find(x => x.deuda && x.deuda.id === d.id);
      const tasa = (d.tasa_anual !== undefined && d.tasa_anual !== null && d.tasa_anual !== '') ? n(d.tasa_anual) : null;
      return { id: d.id, acreedor: d.acreedor || 'Deuda', saldo: saldoDeuda(d), cuota: n(d.cuota_mensual), cuotaDetectada: det ? det.cargo.monto : null, diaDetectado: det ? det.cargo.diaMes : null, tasa, d };
    });
    const cuotasMes = deudas.reduce((s, x) => s + (x.cuota || x.cuotaDetectada || 0), 0)
      + creditosDet.filter(x => !x.deuda).reduce((s, x) => s + x.cargo.monto, 0);
    const deudaCreditos = deudas.reduce((s, x) => s + x.saldo, 0);
    const deudaTotal = deudaCreditos + deudaTarjetas;

    // ── Próximos 30 días: lo que vence y lo que entra ──
    const hasta = sumarDias(hoy, 30);
    const proximos = [];
    deudas.forEach(x => {
      if (!(x.cuota > 0) || !input.proximoPago) return;
      let f = input.proximoPago(x.d, hoy);
      if (!f) return;
      // Con los bancos atrasados no se sabe si una cuota que vencía después
      // del último dato ya se pagó: no se la acusa de atrasada. Si es mensual
      // y venció hace más de 3 días, se muestra la que viene (igual que los
      // cargos que se repiten): lo que pasó después del último dato no está
      // en esta cuenta, y así asignar una cuota no cambia lo que se proyecta.
      let sinConfirmar = !!(desactualizado && f < hoy && f > desactualizado.desde);
      const diaPago = Number(x.d.dia_pago) || 0;
      if (sinConfirmar && diaPago >= 1 && diaPago <= 31) { f = proximaDesde(f, diaPago, hoy); sinConfirmar = !!f && f < hoy; }
      if (!f || f > hasta) return;
      proximos.push({ fecha: f < hoy ? hoy : f, atrasada: !sinConfirmar && f < hoy && diasEntre(f, hoy) > 3, sinConfirmar, nombre: `Cuota ${x.acreedor}`, monto: -Math.min(x.cuota, x.saldo), tipo: 'cuota' });
    });
    creditosDet.forEach(x => {
      const f = proximaDesde(x.cargo.proxima, x.cargo.diaMes, hoy);
      if (!f || f > hasta) return;
      proximos.push({ fecha: f, nombre: x.deuda ? `Cuota ${x.deuda.acreedor}` : `Cuota ${nombreCredito(x.cargo)}`, monto: -x.cargo.monto, tipo: 'cuota', detectada: true });
    });
    const usados = new Set(creditosDet.map(x => x.cargo));
    cargos.filter(c => !usados.has(c) && !esCredito(c) && !esPagoTarjeta(c) && c.monto >= 1000).forEach(c => {
      const f = proximaDesde(c.proxima, c.diaMes, hoy);
      if (!f || f > hasta) return;
      proximos.push({ fecha: f, nombre: c.nombre, monto: -c.monto, tipo: 'regular', categoria: c.categoria || '' });
    });
    const ingresosReg = ingresosRegulares(st, hoy);
    ingresosReg.forEach(r => {
      if (!r.proxima || r.proxima > hasta) return;
      proximos.push({ fecha: r.proxima, nombre: r.nombre, monto: r.monto, tipo: 'ingreso', diaMes: r.diaMes });
    });
    proximos.sort((a, b) => a.fecha.localeCompare(b.fecha) || (a.monto - b.monto));
    // Saldo corrido: el punto más bajo dice si alcanza antes de que entre plata.
    let corrido = disponible, minimo = disponible, fechaMinimo = null;
    proximos.forEach(p => { corrido += p.monto; p.saldo = corrido; if (corrido < minimo) { minimo = corrido; fechaMinimo = p.fecha; } });
    const pagosFijos30 = -proximos.filter(p => p.monto < 0).reduce((s, p) => s + p.monto, 0);
    const entra30 = proximos.filter(p => p.monto > 0).reduce((s, p) => s + p.monto, 0);
    const quedaria = corrido - tarjetasMes; // y además lo que sueles pagar a tus tarjetas
    const hayAtrasadas = proximos.some(p => p.atrasada);

    // ── Dónde se te está yendo la plata este mes ──
    const alertasGasto = [];
    const ymsProm = meses.map(x => x.ym);
    // Con los bancos atrasados el mes en curso está incompleto: no se compara.
    Object.entries(desactualizado ? {} : (catPM[hoyYM] || {})).forEach(([cat, monto]) => {
      // Pagos (tarjeta, cuotas), traspasos a tus cuentas y lo sin clasificar no son "en qué gastas".
      if (cat === CAT_TARJETA || cat === CAT_DEUDAS || cat === 'Traspasos a tus otras cuentas' || cat === 'Por clasificar' || noGasto(cat)) return;
      const promCat = ymsProm.length ? ymsProm.reduce((s, ym) => s + n((catPM[ym] || {})[cat]), 0) / ymsProm.length : 0;
      if (monto > promCat * 1.5 && monto - promCat > 100000) alertasGasto.push({ categoria: cat, monto, promedio: promCat, veces: promCat > 0 ? monto / promCat : null });
    });
    alertasGasto.sort((a, b) => (b.monto - b.promedio) - (a.monto - a.promedio));

    // ── Datos que faltan para que los números sean exactos ──
    const datos = [];
    if (desactualizado) datos.push({ clave: 'bancos', titulo: desactualizado.titulo, detalle: 'Reconéctalos para que tus saldos y gastos vuelvan a estar al día.', afecta: true });
    pisos.forEach(c => datos.push({ clave: 'saldoMinimo', cuentaId: c.id, titulo: `Escribe cuánto tienes en ${c.nombre}`,
      detalle: `${c.saldo >= 1 ? `Hoy solo sé que tienes al menos ${pesos(c.saldo)}` : 'Hoy no sé cuánto tienes ahí'}. Escribe el total que ves en tu app y queda exacto.`, afecta: true }));
    (input.prestamosSinRegistrar || []).filter(x => x && n(x.monto) > 0).forEach(x => datos.push({ clave: 'prestamo', monto: n(x.monto), titulo: `Registra el préstamo de ${x.acreedor || 'tu banco'}`, detalle: `Te prestaron ${pesos(x.monto)}${x.fecha ? ` el ${fechaCorta(x.fecha, hoy)}` : ''} y no veo el pago. Agrégalo en Mis deudas para que cuente.`, afecta: true }));
    const mp = cfg.mercadopago || {};
    const hayEntidad = cuentas.some(c => c.otra_entidad);
    if (mp.token && mp.cuenta && mp.cuenta.nombre && !hayEntidad && !mp.destinoRetiros && !mp.todoPersonal) {
      datos.push({ clave: 'negocio', titulo: `¿Parte de lo que entra a Mercado Pago es de tu emprendimiento?`, detalle: `Tu Mercado Pago está a nombre de ${mp.cuenta.nombre}. Si esa plata pasa a una cuenta del negocio, créala como "de otra entidad" y deja de contarse como ingreso tuyo.`, afecta: true });
    }
    // Ya hay una cuenta "de otra entidad", pero nadie dijo a dónde va lo que
    // sale de Mercado Pago y no llega a un banco conectado: hoy cuenta como
    // gasto del usuario. Solo él sabe si es plata del negocio.
    const retirosSinDestino = (st.gastos || []).filter(g => g && g.retiro_mp && !g.no_reclasificar && (g.categoria === 'Por clasificar' || !g.categoria));
    if (mp.token && hayEntidad && !mp.destinoRetiros && !mp.todoPersonal && !mp.retirosSonGasto && retirosSinDestino.length) {
      const ents = cuentas.filter(c => c.otra_entidad);
      const totalRet = retirosSinDestino.reduce((a, g) => a + n(g.monto), 0);
      const k = retirosSinDestino.length;
      datos.push({ clave: 'retirosNegocio', cantidad: k, monto: totalRet,
        titulo: '¿Lo que sacas de Mercado Pago y no llega a tus bancos es de tu negocio?',
        detalle: `${k === 1 ? 'Es 1 transferencia' : `Son ${k} transferencias`} por ${pesos(totalRet)} que hoy ${k === 1 ? 'cuenta' : 'cuentan'} como gasto tuyo. Si ${k === 1 ? 'va' : 'van'} a ${ents.length === 1 ? ents[0].nombre : 'la cuenta de tu negocio'}, elígelo y ${k === 1 ? 'pasa' : 'pasan'} a ser plata del negocio: ni ingreso ni gasto tuyo.`,
        afecta: true });
    }
    descuadradas.forEach(c => datos.push({ clave: 'saldo', cuentaId: c.id, tipo: c.tipo, titulo: `El saldo de ${c.nombre} no calza`, detalle: `La app calcula ${Math.round(c.saldo).toLocaleString('es-CL')} pesos bajo cero. Escribe el saldo real y queda exacto.`, afecta: true }));
    deudas.filter(x => !(x.cuota > 0) && x.cuotaDetectada).forEach(x => datos.push({ clave: 'cuota', deudaId: x.id, monto: x.cuotaDetectada, dia: x.diaDetectado, titulo: `Asigna la cuota de ${x.acreedor}`, detalle: `En tus movimientos se repite un pago de ${Math.round(x.cuotaDetectada).toLocaleString('es-CL')} pesos cerca del día ${x.diaDetectado}.`, afecta: true }));
    // Un crédito con saldo y sin cuota (ni registrada ni detectada): no entra en los pagos fijos.
    deudas.filter(x => !(x.cuota > 0) && !x.cuotaDetectada && pareceCredito(x.d)).forEach(x => datos.push({ clave: 'cuotaFalta', deudaId: x.id, titulo: `Pon la cuota de ${x.acreedor}`, detalle: `Debes ${pesos(x.saldo)}, pero no sé cuánto pagas al mes: sin eso no entra en tus pagos fijos.`, afecta: true }));
    creditosDet.filter(x => !x.deuda).forEach(x => datos.push({ clave: 'credito', cargo: x.cargo, titulo: `Registra tu ${nombreCredito(x.cargo)}`, detalle: `Pagas ${Math.round(x.cargo.monto).toLocaleString('es-CL')} pesos cerca del día ${x.cargo.diaMes}, pero no sé cuánto debes ahí.`, afecta: true }));
    tarjetas.filter(t => t.deuda > 0 && !(t.cupo > 0)).forEach(t => datos.push({ clave: 'cupo', cuentaId: t.id, titulo: `Pon el cupo de ${t.nombre}`, detalle: 'Sin cupo no puedo decirte qué tan al límite está.', afecta: false }));
    const sinTasaT = tarjetas.filter(t => t.deuda > 0 && t.tasaM == null);
    if (sinTasaT.length) datos.push({ clave: 'tasaTarjeta', cuentaId: sinTasaT[0].id, titulo: `Pon el interés mensual de ${sinTasaT.length === 1 ? sinTasaT[0].nombre : `tus ${sinTasaT.length} tarjetas`}`, detalle: 'Sale en el estado de cuenta como "tasa de interés mensual". Con eso calculo cuánto te cuestan al mes y cuál pagar primero.', afecta: false });
    const sinTasaD = deudas.filter(x => x.tasa == null);
    if (sinTasaD.length) datos.push({ clave: 'tasaDeuda', titulo: `Pon el interés anual de ${sinTasaD.length === 1 ? sinTasaD[0].acreedor : `tus ${sinTasaD.length} créditos`}`, detalle: 'Sale en la hoja de tu crédito como "tasa de interés" o "CAE".', afecta: false });
    // Tarjetas sin movimientos en la app: lo que se debe es el saldo que
    // escribió el usuario, y envejece.
    const desde45 = sumarDias(hoy, -45);
    const conMovs = new Set();
    (st.gastos || []).forEach(g => { if (g && String(g.fecha || '') >= desde45) conMovs.add(g.account_id); });
    (st.ventasManuales || []).forEach(v => { if (v && String(v.fecha || '') >= desde45) conMovs.add(v.account_id); });
    (st.transferencias || []).forEach(t => { if (t && String(t.fecha || '') >= desde45) { conMovs.add(t.cuenta_origen); conMovs.add(t.cuenta_destino); } });
    const viejas = tarjetas.filter(t => t.deuda > 0 && !conMovs.has(t.id)).map(t => {
      const c = cuentas.find(x => x.id === t.id) || {};
      return { t, escrito: String(c.saldo_at || '').slice(0, 10) };
    }).filter(x => !(x.escrito && diasEntre(x.escrito, hoy) <= 30));
    if (viejas.length) {
      const una = viejas.length === 1;
      const fechas = viejas.map(x => x.escrito).filter(Boolean).sort();
      const deCuando = fechas.length === viejas.length ? `${una ? 'El saldo es' : 'Los saldos son'} del ${fechaCorta(fechas[0], hoy)}${fechas[0] !== fechas[fechas.length - 1] ? ' o después' : ''}`
        : `No sé de cuándo ${una ? 'es ese saldo' : 'son esos saldos'}`;
      datos.push({ clave: 'saldoTarjeta', cuentaId: viejas[0].t.id, cuentas: viejas.map(x => x.t.id),
        titulo: `Actualiza lo que debes en ${una ? viejas[0].t.nombre : `tus ${viejas.length} tarjetas`}`,
        detalle: `${deCuando} y la app no ve ${una ? 'las compras ni los pagos de esa tarjeta' : 'sus compras ni sus pagos'}.`, afecta: true });
    }
    const desde3 = sumarDias(hoy, -90);
    const sinClasificar = (st.gastos || []).filter(g => (g.categoria === 'Por clasificar' || !g.categoria) && String(g.fecha || '') >= desde3);
    const porClasificar = sinClasificar.length;
    const montoSinClasificar = sinClasificar.reduce((s, g) => s + n(g.monto), 0);
    const gasto90 = (st.gastos || []).filter(g => String(g.fecha || '') >= desde3 && !noGasto(g.categoria || 'Por clasificar')).reduce((s, g) => s + n(g.monto), 0);
    if (porClasificar) datos.push({ clave: 'clasificar', monto: montoSinClasificar, titulo: `${porClasificar} gasto${porClasificar === 1 ? '' : 's'} sin clasificar por ${pesos(montoSinClasificar)}`, detalle: 'Clasifícalos para saber en qué se te va la plata.', afecta: gasto90 > 0 && montoSinClasificar > gasto90 * 0.1 });
    // Primero lo que cambia los números; después lo que solo afina.
    datos.sort((a, b) => (b.afecta ? 1 : 0) - (a.afecta ? 1 : 0));

    // ── Indicadores con semáforo (puntos por indicador) ──
    const ind = {};
    if (ingresoMes > 0) {
      const r = resultadoMes / ingresoMes;
      // "Urgente" es gastar más de lo que entra. Si sobra algo, aunque sea
      // poco, es "Ojo": los puntos ya distinguen entre 5% y 15%.
      ind.resultado = { r, nivel: r >= 0.2 ? 'ok' : (r >= 0 ? 'warn' : 'bad'), pts: r >= 0.2 ? 25 : (r >= 0.1 ? 18 : (r >= 0 ? 10 : 0)), max: 25 };
    } else ind.resultado = { nivel: 'na', pts: null, max: 25 };
    if (desactualizado) {
      // El saldo de los bancos es de hace días: cuánto alcanza hoy no se sabe.
      ind.colchon = { nivel: 'na', pts: null, max: 20, motivo: 'atrasado' };
    } else if (gastoMes > 0) {
      const m = mesesColchon;
      ind.colchon = { meses: m, dias: diasColchon, nivel: m >= 3 ? 'ok' : (m >= 1 ? 'warn' : 'bad'), pts: m >= 3 ? 20 : (m >= 1 ? 12 : (m >= 0.5 ? 6 : 0)), max: 20 };
    } else ind.colchon = { nivel: 'na', pts: null, max: 20 };
    if (deudaTotal <= 0) ind.deuda = meses.length ? { nivel: 'ok', pts: 25, max: 25, carga: 0, stock: 0 } : { nivel: 'na', pts: null, max: 25 };
    else if (ingresoMes > 0) {
      const carga = cuotasMes / ingresoMes;
      const stock = deudaTotal / (ingresoMes * 12);
      const nC = carga < 0.2 ? 0 : (carga <= 0.35 ? 1 : 2);
      const nS = stock < 0.3 ? 0 : (stock < 0.6 ? 1 : 2);
      const peor = Math.max(nC, nS);
      ind.deuda = { carga, stock, nivel: ['ok', 'warn', 'bad'][peor], pts: [25, 14, 4][peor], max: 25 };
    } else ind.deuda = { nivel: 'na', pts: null, max: 25 };
    if (!tarjetas.some(t => t.deuda > 0)) ind.tarjetas = { nivel: tarjetas.length ? 'ok' : 'na', pts: tarjetas.length && meses.length ? 20 : null, max: 20, uso: 0 };
    else if (usoTarjetas == null) ind.tarjetas = { nivel: 'na', pts: null, max: 20 };
    else {
      const u = usoTarjetas;
      const sobre = tarjetas.some(t => t.uso != null && t.uso > 1);
      ind.tarjetas = { uso: u, sobre, nivel: (u >= 0.7 || sobre) ? 'bad' : (u >= 0.3 ? 'warn' : 'ok'), pts: sobre || u >= 0.9 ? 0 : (u >= 0.7 ? 5 : (u >= 0.3 ? 12 : 20)), max: 20 };
    }
    const firma = firmaPasivos(st, saldoCuenta, saldoDeuda);
    const pat = input.patrimonio || { neto: 0 };
    const prevYM = (() => { const y = Number(hoyYM.slice(0, 4)), m = Number(hoyYM.slice(5, 7)); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
    const prev = (input.snaps || []).find(s => s && s.ym === prevYM) || null;
    const neto = n(pat.neto);
    if (desactualizado) {
      // Con saldos de bancos atrasados, comparar contra el mes pasado mentiría.
      ind.patrimonio = { comparable: false, motivo: 'atrasado', neto, nivel: 'na', pts: null, max: 10 };
    } else if (prev && prev.atrasado) {
      // La foto del mes pasado se tomó con los bancos atrasados.
      ind.patrimonio = { comparable: false, motivo: 'fotoAtrasada', neto, nivel: 'na', pts: null, max: 10 };
    } else if (prev && prev.firma && prev.firma === firma) {
      const delta = neto - n(prev.neto);
      if (neto < 0) {
        // Deber más de lo que se tiene nunca es "bien": a lo más, "mejorando".
        ind.patrimonio = { delta, comparable: true, neto, nivel: delta > 0 ? 'warn' : 'bad', pts: delta > 0 ? 6 : (delta === 0 ? 2 : 0), max: 10,
          texto: delta > 0 ? `Debes más de lo que tienes, pero vas mejorando ${pesos(delta)} al mes`
            : (delta === 0 ? 'Debes más de lo que tienes y este mes no mejoró' : `Debes más de lo que tienes y este mes la diferencia creció ${pesos(delta)}`) };
      } else {
        ind.patrimonio = { delta, comparable: true, neto, nivel: delta > 0 ? 'ok' : (delta === 0 ? 'warn' : 'bad'), pts: delta > 0 ? 10 : (delta === 0 ? 6 : 2), max: 10 };
      }
    } else {
      // 'saldos': mismas deudas y tarjetas, pero cambió de dónde sale un saldo.
      const motivo = !prev ? 'sinFoto' : ((prev.firma && firmaSoloPasivos(prev.firma) === firmaSoloPasivos(firma)) ? 'saldos' : 'cambio');
      ind.patrimonio = { comparable: false, motivo, neto, nivel: 'na', pts: null, max: 10 };
    }

    const conPts = Object.values(ind).filter(i => i.pts != null);
    // Sin un mes completo con ingresos o gastos no hay diagnóstico posible.
    const score = conPts.length && meses.length ? Math.round(conPts.reduce((s, i) => s + i.pts, 0) / conPts.reduce((s, i) => s + i.max, 0) * 100) : null;
    const aprox = !!desactualizado || datos.some(x => x.afecta);

    // ── Plan paso a paso (orden clásico: no atrasarse → colchón → deuda cara → fondo → créditos) ──
    const deudaCreditosVivos = deudas.filter(x => x.saldo > 0);
    const pasos = [
      { clave: 'mes', titulo: 'Cubrir los pagos de los próximos 30 días', hecho: minimo >= 0 && !hayAtrasadas,
        detalle: minimo >= 0 ? 'Con lo que tienes y lo que te entra, alcanza para tus pagos fijos.'
          : (desactualizado ? `Con el saldo de tus bancos al ${fechaCorta(desactualizado.desde, hoy)} faltarían ${pesos(minimo)}${fechaMinimo ? ` hacia el ${Number(fechaMinimo.slice(8, 10))}` : ''}. Reconéctalos para saberlo bien.`
            : `Te faltan ${Math.round(-minimo).toLocaleString('es-CL')} pesos${fechaMinimo ? ` hacia el ${Number(fechaMinimo.slice(8, 10))}` : ''}.`) },
      // Colchón inicial chico (2 semanas de gastos): lo justo para no volver
      // a la tarjeta ante un imprevisto, y después todo a la deuda cara.
      { clave: 'colchon', titulo: 'Juntar un colchón de 2 semanas de gastos', meta: Math.round(gastoMes / 2), actual: Math.max(0, disponible), hecho: gastoMes > 0 && disponible >= gastoMes / 2 },
      { clave: 'tarjetas', titulo: 'Salir de las tarjetas', hecho: deudaTarjetas <= 0, orden: ordenTarjetas, conTasa, deuda: deudaTarjetas, interesMes: interesTarjetasMes },
      { clave: 'fondo', titulo: 'Fondo de emergencia de 3 meses', meta: Math.round(gastoMes * 3), actual: Math.max(0, disponible), hecho: gastoMes > 0 && disponible >= gastoMes * 3 },
      { clave: 'creditos', titulo: deudaCreditosVivos.length ? 'Terminar los créditos y empezar a invertir' : 'Invertir lo que te sobra', hecho: false, creditos: deudaCreditosVivos },
    ];
    const iActual = pasos.findIndex(p => !p.hecho);
    pasos.forEach((p, i) => { p.estado = p.hecho ? 'hecho' : (i === iActual ? 'ahora' : 'despues'); });

    // ── Diagnóstico en una frase ──
    const frases = [];
    let nivelDx = 'ok';
    if (minimo < 0 && !desactualizado) { frases.push(`tus pagos de los próximos 30 días superan lo que tienes y lo que te va a entrar`); nivelDx = 'bad'; }
    if (usoTarjetas != null && (usoTarjetas >= 0.9 || ind.tarjetas.sobre)) { frases.push(`tus tarjetas están al tope (${Math.round(usoTarjetas * 100)}% del cupo)`); nivelDx = 'bad'; }
    if (ind.resultado.r != null && ind.resultado.r < 0) { frases.push('gastas más de lo que te entra'); nivelDx = 'bad'; }
    if (ind.colchon.meses != null && ind.colchon.meses < 1 && frases.length < 2) { const d = Math.max(0, Math.round(diasColchon)); frases.push(`tu plata disponible alcanza para ${d} día${d === 1 ? '' : 's'} de gastos`); if (nivelDx === 'ok') nivelDx = 'warn'; }
    if (deudaTotal > 0 && ind.deuda.nivel !== 'ok' && frases.length < 2) { frases.push(`debes el equivalente a ${Math.round(ind.deuda.stock * 12 * 10) / 10} meses de lo que te entra`); if (nivelDx === 'ok') nivelDx = 'warn'; }
    const pasoActual = pasos[iActual] || null;
    const diagnostico = !meses.length
      ? { nivel: 'na', texto: 'Todavía no tengo un mes completo de datos para diagnosticarte. Conecta tus bancos o registra lo que te entra y lo que gastas.', foco: null }
      : {
        nivel: nivelDx,
        texto: frases.length ? frases.slice(0, 2).join(' y ').replace(/^./, c => c.toUpperCase()) + '.' : 'Vas bien: tus números están sanos.',
        foco: pasoActual ? pasoActual.titulo : null,
      };
    // El diagnóstico se hizo con datos viejos: se dice al lado.
    if (desactualizado) diagnostico.nota = desactualizado.texto;

    return {
      hoy, meses, mesesExcluidos, tendencia, desactualizado, ingresoMes, gastoMes, resultadoMes, tarjetasMes, noGastoMes,
      liquidez: { disponible, descuadradas, diasColchon, mesesColchon, pisos, minimo: pisos.length > 0, al: desactualizado ? desactualizado.desde : null, enCamino },
      tarjetas, ordenTarjetas, deudaTarjetas, usoTarjetas, interesTarjetasMes,
      deudas, creditosDet, cuotasMes, deudaCreditos, deudaTotal,
      proximos, minimo, fechaMinimo, pagosFijos30, entra30, quedaria, hayAtrasadas, ingresosReg,
      alertasGasto, datos, indicadores: ind, score, aprox, pasos, pasoActual, diagnostico, firma,
    };
  }

  const api = { calcular, ingresosRegulares, firmaPasivos, sumarDias, diasEntre, fechaCorta, RX_PAGO_TARJETA };
  if (typeof window !== 'undefined') window.PlanFinanciero = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
