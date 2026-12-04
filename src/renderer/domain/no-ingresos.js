// src/renderer/domain/no-ingresos.js
// Plata que entra o sale de una cuenta sin ser ingreso ni gasto, y plata que
// salió y nadie contó.
//
// La app registra cada abono como ingreso y cada cargo como gasto. Eso infla
// "lo que te entra" cuando el abono es:
//   · un traspaso desde otra cuenta del mismo usuario que no está conectada,
//   · un préstamo (hay que devolverlo): de Mercado Pago, el abono de un
//     crédito del banco o un avance en efectivo de la tarjeta,
//   · la devolución de un cargo anulado (cargo + abono por el mismo monto).
// Y subestima "lo que gastas" cuando un retiro de Mercado Pago nunca llegó a
// un banco conectado: esa plata se fue (a otra persona o a una cuenta que la
// app no ve) y quedaba "en camino a tu banco" para siempre.
//
// Todo se resuelve con traspasos (state.transferencias), que en la app nunca
// cuentan como ingreso ni gasto: una punta es la cuenta real y la otra una
// pseudo-cuenta que no existe en config.cuentas, así que solo se mueve el
// saldo de la punta real. Cada traspaso creado acá lleva `auto` (por qué se
// creó) para poder explicarlo y deshacerlo.
//
// Lógica pura, sin DOM ni state global: se usa en el renderer
// (window.NoIngresos) y en pruebas (module.exports).

(function () {
  'use strict';

  const EXTERNA = '__externa__';
  const PRESTAMO = '__prestamo__';
  const ANULADO = '__reverso__';
  const TRANSITO = '__transito__';
  const NOMBRES = {};
  NOMBRES[EXTERNA] = 'Otra cuenta tuya (no conectada)';
  NOMBRES[PRESTAMO] = 'Préstamo';
  NOMBRES[ANULADO] = 'Movimiento anulado';
  NOMBRES[TRANSITO] = 'En camino a tu banco';

  const CAT_SIN = 'Por clasificar';
  const CAT_TARJETA = 'Pago tarjeta de crédito';
  const CAT_DEUDAS = 'Deudas / Créditos';
  const CAT_PROPIAS = 'Traspasos a tus otras cuentas';
  const CAT_INTERES = 'Comisiones e intereses bancarios';
  const DESC_RETIRO = 'Transferencia desde Mercado Pago';
  const DESC_INTERES = 'Interés del préstamo de Mercado Pago';
  const DESC_PRESTAMO = 'Préstamo de Mercado Pago';
  const DESC_PAGO_PRESTAMO = 'Pago de préstamo de Mercado Pago';

  const RE_MP = /MERCADO ?PAGO|MERCADOPAGO|MERPAGO|MPAGO/i;
  // Otra institución nombrada en la glosa: ese abono no salió de Mercado Pago.
  const RE_OTRA_INST = /\bBANCO\b|SANTANDER|\bBICE\b|\bBCI\b|ITA[UÚ]|SCOTIA|BANCOESTADO|FALABELLA|RIPLEY|SECURITY|CONSORCIO|COOPEUCH|TENPO|\bMACH\b|\bTAPP\b|\bCHEK\b|PREPAGO|LOS H[EÉ]ROES|GLOBAL ?66|FINTUAL|RACIONAL/i;
  const RE_ANULA = /DEVOLUCI[OÓ]N|\bDEVOL\b|REVERS|ANULA|EXTORNO|CONTRACARGO/i;
  // Plata que presta un banco: el abono de un crédito ("Abonos por
  // créditos", "Otorgamiento de crédito"…) o un avance en efectivo de la
  // tarjeta de crédito depositado en la cuenta.
  const RE_CREDITO_BANCO = /\bABONOS? POR CR[EÉ]DITOS?\b|\b(OTORGAMIENTO|CURSE|DESEMBOLSO|LIQUIDACI[OÓ]N)\s+(DE\s+|DEL\s+)?(CR[EÉ]DITO|PR[EÉ]STAMO)|\bCR[EÉ]DITO DE CONSUMO\b|\bAVANCE\b.{0,40}\bTARJETA\b|\bAVANCE (EN )?EFECTIVO\b|\bS[UÚ]PER ?AVANCE\b/i;
  // Las glosas de Mercado Pago las arma la propia app: "Mercado Pago · <qué fue> · <id> · …".
  const RE_PRESTAMO_MP = /^Mercado Pago · (CREDIT|Pr[eé]stamo de Mercado Pago)(\s·|$)/i;
  const RE_PAGO_PRESTAMO_MP = /^Mercado Pago · (CREDIT|Pago de pr[eé]stamo de Mercado Pago)(\s·|$)/i;
  const RE_PAGO_SALDO_MP = /^Mercado Pago · Pago con saldo de Mercado Pago/i;
  const RE_DEVOL_CLIENTE = /^Mercado Pago · Devoluci[oó]n a cliente/i;

  // Un préstamo se da por pagado con un solo pago de entre 1 y 1,2 veces lo
  // prestado (capital + interés) hecho hasta 70 días después.
  const PAGO_DIAS_MAX = 70;
  const PAGO_TOPE = 1.2;
  // El abono de un retiro llega el mismo día o hasta 6 después (a veces 1-2 antes).
  const RETIRO_ANTES = 2;
  const RETIRO_DESPUES = 7;

  const n = (x) => { const v = Number(x); return isFinite(v) ? v : 0; };
  const dia = (f) => String(f || '').slice(0, 10);
  function diasEntre(a, b) {
    return Math.round((new Date(dia(b) + 'T12:00:00') - new Date(dia(a) + 'T12:00:00')) / 86400000);
  }
  function sumarDias(ymd, k) {
    const d = new Date(dia(ymd) + 'T12:00:00');
    d.setDate(d.getDate() + k);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const glosa = (x) => String((x && (x.descripcion || x.concepto || x.proveedor)) || '');
  const sinGlosa = (t) => !/[A-Za-z]{3}/.test(String(t || ''));
  // Tercer tramo de una glosa de Mercado Pago: el id de la operación.
  const idMP = (t) => String(String(t || '').split(' · ')[2] || '').trim();

  function nombreCuenta(id) { return NOMBRES[id] || null; }
  function esVirtual(id) { return Object.prototype.hasOwnProperty.call(NOMBRES, id); }

  // Préstamos recibidos (traspasos desde PRESTAMO) y cuánto queda de cada
  // uno después de los pagos ya reconocidos. → [{ id, fecha, cuenta, monto, queda, acreedor }]
  function saldosPrestamos(state) {
    const trs = (state && state.transferencias) || [];
    const prestamos = trs.filter(t => t && t.cuenta_origen === PRESTAMO && t.auto === 'prestamo')
      .sort((a, b) => dia(a.fecha).localeCompare(dia(b.fecha)))
      .map(t => ({ id: t.id, fecha: dia(t.fecha), cuenta: t.cuenta_destino, monto: n(t.monto), queda: n(t.monto), acreedor: t.acreedor || 'Mercado Pago' }));
    trs.filter(t => t && t.cuenta_destino === PRESTAMO && t.auto === 'pago_prestamo')
      .sort((a, b) => dia(a.fecha).localeCompare(dia(b.fecha)))
      .forEach(p => {
        let resto = n(p.monto);
        const propio = prestamos.find(x => x.id === p.prestamo_id);
        const orden = (propio ? [propio] : []).concat(prestamos.filter(x => x !== propio && x.cuenta === p.cuenta_origen && x.fecha <= dia(p.fecha)));
        orden.forEach(x => { const q = Math.min(x.queda, resto); x.queda -= q; resto -= q; });
      });
    return prestamos;
  }
  function prestamosPendientes(state) {
    return saldosPrestamos(state).filter(x => x.queda > 0.5).map(x => ({ acreedor: x.acreedor, monto: Math.round(x.queda), fecha: x.fecha }));
  }

  // ctx = {
  //   uid()                          generador de ids de la app
  //   esNombrePropio(texto) → bool   ¿la glosa nombra al propio usuario?
  //   mpCuentaId                     cuenta de la app que es Mercado Pago (o null)
  //   bancos: { desde, hasta } | null  días (YYYY-MM-DD) entre los que hay
  //       movimientos de TODOS los bancos conectados. Sin esto no se puede
  //       afirmar que un retiro no llegó: los retiros siguen "en camino".
  //   destinoRetiros                 true si el usuario eligió que los retiros
  //       que no llegan a sus bancos son plata de su negocio (los maneja la app)
  //   pistasMP: { [mp_id]: rubro }   rubro informado por Mercado Pago para los
  //       pagos con saldo de esta sesión ('' = sin rubro: no fue una compra)
  //   catInteres, catDeudas          categorías del perfil para intereses y deudas
  // }
  // Devuelve cuántas cosas cambió de cada tipo (y `total`). Se puede llamar
  // todas las veces que se quiera: lo ya convertido no se vuelve a tocar.
  function reclasificar(state, ctx) {
    const o = ctx || {};
    const out = { reparados: 0, propios: 0, prestamos: 0, creditos: 0, pagosPrestamo: 0, anulados: 0, retirosDevueltos: 0, retirosLigados: 0, retirosAGasto: 0, total: 0 };
    if (!state || !state.config) return out;
    ['gastos', 'ventasManuales', 'transferencias', 'conciliaciones'].forEach(k => { if (!Array.isArray(state[k])) state[k] = []; });
    const uid = typeof o.uid === 'function' ? o.uid : (() => 'ni' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    const cuentas = state.config.cuentas || [];
    const esReal = (id) => cuentas.some(c => c.id === id && !c.otra_entidad);
    const esPropio = typeof o.esNombrePropio === 'function' ? o.esNombrePropio : (() => false);
    const cats = state.config.categorias || [];
    const catInteres = o.catInteres || (cats.includes(CAT_INTERES) ? CAT_INTERES : CAT_SIN);
    const catDeudas = o.catDeudas || (cats.includes(CAT_DEUDAS) ? CAT_DEUDAS : CAT_SIN);
    const mpId = o.mpCuentaId || null;

    const quitarGasto = (id) => { state.gastos = state.gastos.filter(g => g.id !== id); };
    const quitarVenta = (id) => { state.ventasManuales = state.ventasManuales.filter(v => v.id !== id); };
    const quitarTraspaso = (id) => { state.transferencias = state.transferencias.filter(t => t.id !== id); };
    const repuntar = (tipo, id, aTipo, aId, extra) => {
      state.conciliaciones.forEach(c => { if (c.ref_type === tipo && c.ref_id === id) { c.ref_type = aTipo; c.ref_id = aId; if (extra) Object.assign(c, extra); } });
    };
    // El mismo movimiento de cartola queda respaldando dos registros (p. ej.
    // capital + interés): al retirar esa cartola se van los dos.
    const clonarConc = (tipo, id, aTipo, aId) => {
      state.conciliaciones.filter(c => c.ref_type === tipo && c.ref_id === id)
        .forEach(c => state.conciliaciones.push(Object.assign({}, c, { id: uid(), ref_type: aTipo, ref_id: aId })));
    };
    const traspaso = (campos) => {
      const t = Object.assign({ id: uid(), lote: null }, campos);
      t.fecha = dia(t.fecha);
      t.monto = Math.abs(Math.round(n(t.monto)));
      t.nota = String(t.nota || '').slice(0, 120);
      state.transferencias.push(t);
      return t;
    };
    // Registros que la app o el usuario amarraron a otra cosa: no se tocan.
    const intocable = (x) => !x || x.no_reclasificar || x.auto_estimado || x.recurring_id;
    const esPagoDeuda = (g) => !!g.deuda_id || g.categoria === CAT_TARJETA || g.categoria === CAT_DEUDAS;
    // En bancos el tipo de ingreso lo elige el usuario: si dijo que es sueldo
    // u otro ingreso, se le cree. (En Mercado Pago lo sugiere la app.)
    const ingresoElegido = (v) => v.origen !== 'mercadopago' && !!v.tipo_ingreso && v.tipo_ingreso !== 'transferencia';
    // Un abono con el nombre del usuario que viene de la institución de una
    // cuenta "de otra entidad" (p. ej. la cuenta de su negocio, que también
    // está a su nombre) no es un traspaso entre cuentas suyas: es plata que
    // le llega del negocio y sigue siendo ingreso. Solo si esa institución no
    // es además el banco de una cuenta propia (ahí no se puede distinguir).
    const normInst = (t) => String(t || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const instPropias = new Set(cuentas.filter(c => !c.otra_entidad && c.banco).map(c => normInst(c.banco)));
    const instEntidad = cuentas.filter(c => c.otra_entidad && c.banco).map(c => normInst(c.banco)).filter(i => i.length >= 3 && !instPropias.has(i));
    const desdeEntidad = (texto) => { if (!instEntidad.length) return false; const t = ` ${normInst(texto)} `; return instEntidad.some(i => t.includes(` ${i} `)); };

    // 0) Un traspaso "desde otra cuenta tuya" cuya otra punta ahora sí está
    //    en la app (se conectó esa cuenta o se cargó su historial).
    state.transferencias.filter(t => t.auto === 'externa' && t.cuenta_origen === EXTERNA).forEach(t => {
      const g = state.gastos.filter(x => !intocable(x) && !x.deuda_id && x.categoria !== CAT_TARJETA && x.categoria !== CAT_DEUDAS
        && x.account_id && x.account_id !== t.cuenta_destino && esReal(x.account_id)
        && Math.abs(n(x.monto) - n(t.monto)) <= 1 && Math.abs(diasEntre(t.fecha, x.fecha)) <= 3
        && (esPropio(glosa(x)) || x.categoria === CAT_PROPIAS))
        .sort((a, b) => Math.abs(diasEntre(t.fecha, a.fecha)) - Math.abs(diasEntre(t.fecha, b.fecha)))[0];
      if (!g) return;
      t.cuenta_origen = g.account_id;
      delete t.auto;
      repuntar('gasto', g.id, 'transferencia', t.id);
      quitarGasto(g.id);
      out.reparados++;
    });

    // 1) Abonos con el propio nombre del usuario que no calzan con ninguna
    //    cuenta conectada: vienen de otra cuenta suya. No son ingreso.
    state.ventasManuales.slice().forEach(v => {
      if (intocable(v) || !(n(v.monto) > 0) || v.origen === 'mercadopago' || v.entidad_id || ingresoElegido(v)) return;
      if (!esReal(v.account_id) || !esPropio(glosa(v)) || desdeEntidad(glosa(v))) return;
      const t = traspaso({ fecha: v.fecha, monto: v.monto, cuenta_origen: EXTERNA, cuenta_destino: v.account_id, nota: glosa(v) || 'Desde otra cuenta tuya', auto: 'externa' });
      repuntar('venta', v.id, 'transferencia', t.id);
      quitarVenta(v.id);
      out.propios++;
    });

    // 1b) Un retiro de Mercado Pago "en camino" y un abono "desde otra
    //     cuenta tuya" por el mismo monto en esos días son el mismo
    //     movimiento visto por los dos lados: queda un solo traspaso
    //     Mercado Pago → banco. (Pasa cuando el historial de Mercado Pago se
    //     carga después que el del banco.)
    const retirosMP = Array.isArray(state.mpRetiros) ? state.mpRetiros : [];
    // ¿Este traspaso "desde otra cuenta tuya" puede ser el abono de un retiro del día f?
    const externaDeRetiro = (f, monto, usadas) => state.transferencias.filter(e => e.auto === 'externa' && e.cuenta_origen === EXTERNA
      && !usadas.has(e.id) && e.cuenta_destino !== mpId && esReal(e.cuenta_destino) && Math.abs(n(e.monto) - n(monto)) <= 1
      && diasEntre(f, e.fecha) >= -RETIRO_ANTES && diasEntre(f, e.fecha) <= RETIRO_DESPUES - 1
      && (RE_MP.test(e.nota || '') || !RE_OTRA_INST.test(e.nota || '')))
      .sort((a, b) => Math.abs(diasEntre(f, a.fecha)) - Math.abs(diasEntre(f, b.fecha)))[0];
    if (mpId && esReal(mpId)) {
      const usadas = new Set();
      state.transferencias.filter(t => t.cuenta_origen === mpId && t.cuenta_destino === TRANSITO)
        .sort((a, b) => dia(a.fecha).localeCompare(dia(b.fecha))).forEach(t => {
          const e = externaDeRetiro(dia(t.fecha), t.monto, usadas);
          if (!e) return;
          usadas.add(e.id);
          t.cuenta_destino = e.cuenta_destino;
          t.nota = String(e.nota || 'Retiro de Mercado Pago').slice(0, 120);
          // Si se retira esa cartola del banco, el retiro vuelve a "en camino".
          repuntar('transferencia', e.id, 'transferencia', t.id, { completa_transito: true });
          const r = retirosMP.find(x => x.transferencia_id === t.id);
          if (r) r.usado = true;
          quitarTraspaso(e.id);
          out.retirosDevueltos++;
        });
    }

    // 2) Préstamos de Mercado Pago: lo que prestan no es ingreso…
    state.ventasManuales.slice().forEach(v => {
      if (intocable(v) || !(n(v.monto) > 0) || v.origen !== 'mercadopago' || !esReal(v.account_id) || !RE_PRESTAMO_MP.test(glosa(v))) return;
      const t = traspaso({ fecha: v.fecha, monto: v.monto, cuenta_origen: PRESTAMO, cuenta_destino: v.account_id, nota: DESC_PRESTAMO, auto: 'prestamo', acreedor: 'Mercado Pago', mp_id: v.mp_id || null });
      repuntar('venta', v.id, 'transferencia', t.id);
      quitarVenta(v.id);
      out.prestamos++;
    });
    //    …y devolverlo no es gasto, salvo el interés.
    const pagar = (g, partes) => {
      // partes = [{ prestamo, monto }]: capital que este cargo devuelve.
      let capital = 0, primero = null;
      partes.forEach(p => {
        const t = traspaso({ fecha: g.fecha, monto: p.monto, cuenta_origen: g.account_id, cuenta_destino: PRESTAMO, nota: DESC_PAGO_PRESTAMO, auto: 'pago_prestamo', prestamo_id: p.prestamo.id, mp_id: g.mp_id || null });
        p.prestamo.queda -= p.monto;
        capital += p.monto;
        if (!primero) primero = t; else clonarConc('gasto', g.id, 'transferencia', t.id);
      });
      const interes = Math.round(n(g.monto) - capital);
      if (interes > 0) {
        clonarConc('gasto', g.id, 'transferencia', primero.id);
        g.monto = interes; g.categoria = catInteres; g.descripcion = DESC_INTERES; g.proveedor = 'Mercado Pago';
      } else {
        repuntar('gasto', g.id, 'transferencia', primero.id);
        quitarGasto(g.id);
      }
      out.pagosPrestamo++;
    };
    const prestamos = saldosPrestamos(state);
    const gastosMP = () => state.gastos.filter(g => !intocable(g) && !g.deuda_id && g.origen === 'mercadopago' && esReal(g.account_id) && n(g.monto) > 0)
      .sort((a, b) => dia(a.fecha).localeCompare(dia(b.fecha)));
    // a) Fila de pago que el propio informe marca como del crédito.
    gastosMP().filter(g => RE_PAGO_PRESTAMO_MP.test(glosa(g))).forEach(g => {
      let resto = n(g.monto);
      const partes = [];
      prestamos.filter(p => p.cuenta === g.account_id && p.queda > 0.5 && p.fecha <= dia(g.fecha)).forEach(p => {
        const q = Math.min(p.queda, resto);
        if (q > 0.5) { partes.push({ prestamo: p, monto: q }); resto -= q; }
      });
      if (partes.length) pagar(g, partes);
      else if (g.categoria === CAT_SIN || !g.categoria) g.categoria = catDeudas; // paga un crédito anterior a los datos
    });
    // b) Pago con saldo, sin rubro, por lo prestado más un poco: es el pago.
    prestamos.filter(p => p.queda > 0.5 && Math.abs(p.queda - p.monto) < 1).forEach(p => {
      const g = gastosMP().find(x => x.account_id === p.cuenta && (x.categoria === CAT_SIN || !x.categoria) && RE_PAGO_SALDO_MP.test(glosa(x))
        && !(o.pistasMP && x.mp_id && Object.prototype.hasOwnProperty.call(o.pistasMP, x.mp_id) && o.pistasMP[x.mp_id])
        && dia(x.fecha) >= p.fecha && diasEntre(p.fecha, x.fecha) <= PAGO_DIAS_MAX
        && n(x.monto) >= p.queda && n(x.monto) <= p.queda * PAGO_TOPE);
      if (g) pagar(g, [{ prestamo: p, monto: p.queda }]);
    });

    // 2c) Lo que presta un banco tampoco es ingreso: el abono de un crédito
    //     o un avance de la tarjeta. Solo movimientos leídos del banco, y
    //     solo si el usuario no dijo qué tipo de ingreso es. (Cuánto se debe
    //     lo lleva el usuario en Mis deudas o en su tarjeta.)
    state.ventasManuales.slice().forEach(v => {
      if (intocable(v) || !(n(v.monto) > 0) || v.origen !== 'banco' || v.entidad_id || ingresoElegido(v) || !esReal(v.account_id)) return;
      if (!RE_CREDITO_BANCO.test(glosa(v))) return;
      const t = traspaso({ fecha: v.fecha, monto: v.monto, cuenta_origen: PRESTAMO, cuenta_destino: v.account_id, nota: glosa(v) || 'Crédito del banco', auto: 'credito_banco' });
      repuntar('venta', v.id, 'transferencia', t.id);
      quitarVenta(v.id);
      out.creditos++;
    });

    // 3) Cargo anulado: un abono de devolución y, hasta 10 días antes, un
    //    cargo por el mismo monto en la misma cuenta. Ninguno de los dos pasó.
    const anular = (g, v) => {
      const a = traspaso({ fecha: g.fecha, monto: g.monto, cuenta_origen: g.account_id, cuenta_destino: ANULADO, nota: glosa(g) || 'Cargo anulado', auto: 'anulado' });
      const b = traspaso({ fecha: v.fecha, monto: v.monto, cuenta_origen: ANULADO, cuenta_destino: v.account_id, nota: glosa(v) || 'Devolución', auto: 'anulado', par: a.id });
      a.par = b.id;
      repuntar('gasto', g.id, 'transferencia', a.id);
      repuntar('venta', v.id, 'transferencia', b.id);
      quitarGasto(g.id); quitarVenta(v.id);
      out.anulados++;
    };
    state.ventasManuales.slice().forEach(v => {
      if (intocable(v) || !(n(v.monto) > 0) || v.entidad_id || ingresoElegido(v) || !esReal(v.account_id) || !RE_ANULA.test(glosa(v))) return;
      const g = state.gastos.filter(x => !intocable(x) && !x.deuda_id && !x.retiro_mp && x.account_id === v.account_id
        && Math.abs(n(x.monto) - n(v.monto)) <= 1 && diasEntre(x.fecha, v.fecha) >= 0 && diasEntre(x.fecha, v.fecha) <= 10)
        .sort((a, b) => diasEntre(a.fecha, v.fecha) - diasEntre(b.fecha, v.fecha))[0];
      if (g) anular(g, v);
    });
    //    Lo mismo al revés: una venta por Mercado Pago que se le devolvió al cliente.
    state.gastos.slice().forEach(g => {
      if (intocable(g) || g.deuda_id || g.origen !== 'mercadopago' || !esReal(g.account_id) || !RE_DEVOL_CLIENTE.test(glosa(g))) return;
      const id = idMP(glosa(g));
      const v = state.ventasManuales.filter(x => !intocable(x) && !x.entidad_id && x.origen === 'mercadopago' && x.account_id === g.account_id
        && Math.abs(n(x.monto) - n(g.monto)) <= 1 && diasEntre(x.fecha, g.fecha) >= 0
        && ((id && idMP(glosa(x)) === id && diasEntre(x.fecha, g.fecha) <= 200) || diasEntre(x.fecha, g.fecha) <= 10))
        .sort((a, b) => diasEntre(a.fecha, g.fecha) - diasEntre(b.fecha, g.fecha))[0];
      if (v) anular(g, v);
    });

    // 4) Retiros de Mercado Pago.
    if (mpId && esReal(mpId)) {
      const retiros = Array.isArray(state.mpRetiros) ? state.mpRetiros : [];
      // a) Un retiro que se había dado por gasto y cuyo abono apareció después
      //    en un banco conectado: era un traspaso. Solo si nadie lo clasificó.
      state.gastos.filter(g => g.retiro_mp && !intocable(g) && g.account_id === mpId && (g.categoria === CAT_SIN || !g.categoria)).forEach(g => {
        const v = state.ventasManuales.filter(x => !intocable(x) && n(x.monto) > 0 && x.origen !== 'mercadopago' && !x.entidad_id && !ingresoElegido(x)
          && x.account_id && x.account_id !== mpId && esReal(x.account_id) && Math.abs(n(x.monto) - n(g.monto)) <= 1
          && diasEntre(g.fecha, x.fecha) >= -RETIRO_ANTES && diasEntre(g.fecha, x.fecha) <= RETIRO_DESPUES - 1
          && (sinGlosa(glosa(x)) || RE_MP.test(glosa(x)) || (esPropio(glosa(x)) && !RE_OTRA_INST.test(glosa(x)))))
          .sort((a, b) => Math.abs(diasEntre(g.fecha, a.fecha)) - Math.abs(diasEntre(g.fecha, b.fecha)))[0];
        if (!v) {
          // …o el abono ya estaba como traspaso "desde otra cuenta tuya".
          const e = externaDeRetiro(dia(g.fecha), g.monto, new Set());
          if (!e) return;
          e.cuenta_origen = mpId;
          e.fecha = dia(g.fecha);
          e.mp_retiro = g.mp_id || null;
          delete e.auto;
          state.conciliaciones.forEach(c => { if (c.ref_type === 'transferencia' && c.ref_id === e.id) c.completa_transito = true; });
          repuntar('gasto', g.id, 'transferencia', e.id);
          const r = retiros.find(x => x.gasto_id === g.id || (g.mp_id && x.mp_id === g.mp_id));
          if (r) { r.usado = true; r.transferencia_id = e.id; delete r.gasto_id; }
          quitarGasto(g.id);
          out.retirosDevueltos++;
          return;
        }
        const t = traspaso({ fecha: g.fecha, monto: g.monto, cuenta_origen: mpId, cuenta_destino: v.account_id, nota: glosa(v) || 'Retiro de Mercado Pago', mp_retiro: g.mp_id || null });
        repuntar('gasto', g.id, 'transferencia', t.id);
        repuntar('venta', v.id, 'transferencia', t.id, { completa_transito: true });
        const r = retiros.find(x => x.gasto_id === g.id || (g.mp_id && x.mp_id === g.mp_id));
        if (r) { r.usado = true; r.transferencia_id = t.id; delete r.gasto_id; }
        quitarGasto(g.id); quitarVenta(v.id);
        out.retirosDevueltos++;
      });
      // b) Un retiro "en camino" que, con los bancos al día en esas fechas,
      //    no llegó a ninguno: la plata salió de las cuentas del usuario.
      const cob = o.bancos && o.bancos.desde && o.bancos.hasta ? o.bancos : null;
      if (cob && !o.destinoRetiros) {
        state.transferencias.filter(t => t.cuenta_origen === mpId && t.cuenta_destino === TRANSITO).slice().forEach(t => {
          const f = dia(t.fecha);
          // Hacia atrás basta con que el día del retiro esté cubierto (el
          // abono casi nunca aparece antes): con margen, los retiros de los
          // primeros días del historial quedarían "en camino" para siempre.
          if (!f || f < cob.desde || sumarDias(f, RETIRO_DESPUES) > cob.hasta) return;
          const r = retiros.find(x => x.transferencia_id === t.id);
          const idRetiro = t.mp_retiro || (r && r.mp_id) || null;
          // ¿El usuario ya lo había anotado a mano (p. ej. el pago de una deuda)?
          const conciliados = new Set(state.conciliaciones.filter(c => c.ref_type === 'gasto').map(c => c.ref_id));
          // (El pago de una deuda suele anotarse unos días después de hacerlo.)
          const manual = state.gastos.filter(g => g.account_id === mpId && !g.mp_id && !g.retiro_mp && !g.auto_estimado && !conciliados.has(g.id)
            && Math.abs(n(g.monto) - n(t.monto)) <= 1 && Math.abs(diasEntre(f, g.fecha)) <= (g.deuda_id ? 5 : 2))
            .sort((a, b) => Math.abs(diasEntre(f, a.fecha)) - Math.abs(diasEntre(f, b.fecha)))[0];
          let g = manual;
          if (manual) {
            if (idRetiro) manual.mp_id = idRetiro;
            // El gasto es del usuario: si se retira la cartola, solo se desliga.
            repuntar('transferencia', t.id, 'gasto', manual.id, { auto_creado: false });
            out.retirosLigados++;
          } else {
            g = { id: uid(), fecha: f, monto: Math.abs(Math.round(n(t.monto))), categoria: CAT_SIN, proveedor: DESC_RETIRO, descripcion: DESC_RETIRO, metodo: 'Mercado Pago', account_id: mpId, origen: 'mercadopago', retiro_mp: true };
            if (idRetiro) g.mp_id = idRetiro;
            state.gastos.push(g);
            repuntar('transferencia', t.id, 'gasto', g.id);
            out.retirosAGasto++;
          }
          if (r) { r.usado = true; r.transferencia_id = null; r.gasto_id = g.id; }
          quitarTraspaso(t.id);
        });
      }
    }

    out.total = out.reparados + out.propios + out.prestamos + out.creditos + out.pagosPrestamo + out.anulados + out.retirosDevueltos + out.retirosLigados + out.retirosAGasto;
    return out;
  }

  // El usuario corrige a mano: "esto sí fue un ingreso" / "esto sí fue un
  // gasto". El registro queda marcado para que no se vuelva a convertir.
  function aIngreso(state, transferId, uid) {
    const t = ((state && state.transferencias) || []).find(x => x.id === transferId);
    if (!t || !esVirtual(t.cuenta_origen) || esVirtual(t.cuenta_destino)) return null;
    const v = {
      id: uid(), fecha: dia(t.fecha), monto: Math.abs(Math.round(n(t.monto))), canal: 'transferencia',
      concepto: t.nota || 'Ingreso', descripcion: t.nota || 'Ingreso', cliente: '',
      metodo: t.mp_id ? 'Mercado Pago' : 'Transferencia', origen: t.mp_id ? 'mercadopago' : 'banco',
      tipo_ingreso: 'otro', account_id: t.cuenta_destino, no_reclasificar: true, created_at: new Date().toISOString(),
    };
    if (t.mp_id) v.mp_id = t.mp_id;
    if (!Array.isArray(state.ventasManuales)) state.ventasManuales = [];
    state.ventasManuales.push(v);
    (state.conciliaciones || []).forEach(c => { if (c.ref_type === 'transferencia' && c.ref_id === t.id) { c.ref_type = 'venta'; c.ref_id = v.id; } });
    state.transferencias = state.transferencias.filter(x => x.id !== t.id);
    return v;
  }
  function aGasto(state, transferId, uid) {
    const t = ((state && state.transferencias) || []).find(x => x.id === transferId);
    if (!t || !esVirtual(t.cuenta_destino) || esVirtual(t.cuenta_origen)) return null;
    const retiro = t.cuenta_destino === TRANSITO;
    const texto = retiro ? DESC_RETIRO : (t.nota || 'Gasto');
    const g = {
      id: uid(), fecha: dia(t.fecha), monto: Math.abs(Math.round(n(t.monto))), categoria: CAT_SIN,
      proveedor: texto, descripcion: texto, metodo: (retiro || t.mp_id) ? 'Mercado Pago' : 'Transferencia',
      account_id: t.cuenta_origen, no_reclasificar: true,
    };
    const idMov = t.mp_retiro || t.mp_id || null;
    if (idMov) { g.mp_id = idMov; g.origen = 'mercadopago'; }
    if (retiro) {
      g.retiro_mp = true;
      const r = (Array.isArray(state.mpRetiros) ? state.mpRetiros : []).find(x => x.transferencia_id === t.id);
      if (r) { r.usado = true; r.transferencia_id = null; r.gasto_id = g.id; }
    }
    if (!Array.isArray(state.gastos)) state.gastos = [];
    state.gastos.push(g);
    (state.conciliaciones || []).forEach(c => { if (c.ref_type === 'transferencia' && c.ref_id === t.id) { c.ref_type = 'gasto'; c.ref_id = g.id; } });
    state.transferencias = state.transferencias.filter(x => x.id !== t.id);
    return g;
  }

  const api = { EXTERNA, PRESTAMO, ANULADO, TRANSITO, nombreCuenta, esVirtual, reclasificar, saldosPrestamos, prestamosPendientes, aIngreso, aGasto };
  if (typeof window !== 'undefined') window.NoIngresos = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
