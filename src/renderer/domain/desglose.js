// src/renderer/domain/desglose.js
// "En qué se va la plata": cascada del negocio mes a mes.
//
//   Ventas
//   − Comisiones · Publicidad · Plataformas y software · Operación · (otras)
//   = Ganancia del negocio
//   − Lo que sacaste para ti (traspasos a cuentas que no suman a la caja)
//   = Lo que quedó en la caja
//
// Cada grupo de costos se abre por proveedor y cada proveedor por sus cargos.
// Es puro: recibe state + ventasPorMes ya calculado y no toca DOM ni globals
// (salvo leer Cuentas.TIPOS_LIQUIDOS si existe).

(function () {
  'use strict';

  // Grupos fijos, en el orden en que se muestran. `siempre`: aparece aunque
  // esté en $0 (así se nota lo que todavía no se anota, como la bencina).
  const GRUPOS = [
    { key: 'comisiones', nombre: 'Comisiones', desc: 'Mercado Pago, Shopify y banco', siempre: true,
      re: /comisi|bancari|\bbanco\b/i },
    { key: 'publicidad', nombre: 'Publicidad', desc: 'Meta Ads y otros anuncios', siempre: true,
      re: /publicidad|marketing|anuncio|\bads?\b|\bmeta\b|instagram|facebook|google ads/i },
    { key: 'plataformas', nombre: 'Plataformas y software', desc: 'Tienda, servidor, apps y bots', siempre: true,
      re: /plataforma|software|\bapps?\b|suscripci|hosting|internet|telefon|dominio/i },
    { key: 'operacion', nombre: 'Operación', desc: 'Operadores, bencina, insumos, bodega, despachos', siempre: true,
      re: /operaci|transporte|bencina|combustible|movilizaci|insumo|despacho|log[ií]stic|bodega|reparaci|mantenci|inventario|mercader|proveedores|sueldo|honorario|operador|arriendo|alimentaci|servicios b[aá]sicos|courier|flete/i },
    { key: 'impuestos', nombre: 'Impuestos y contador', desc: 'IVA, SII, contador', siempre: false,
      re: /impuesto|\biva\b|contador|contab|tesorer|\bsii\b/i },
  ];

  // Orden en que se prueban las categorías: "Impuestos y contador" va antes
  // que "Operación" para que "Honorarios contador" no quede como operación.
  const ORDEN_MATCH = ['comisiones', 'publicidad', 'plataformas', 'impuestos', 'operacion']
    .map(k => GRUPOS.find(gr => gr.key === k));

  const TIPOS_LIQUIDOS_DEF = new Set(['caja', 'banco', 'webpay', 'mercadopago', 'stripe', 'otro']);

  function ymOf(f) { return String(f || '').slice(0, 7); }
  function norm(s) {
    return String(s || '').trim().toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
  }

  function grupoDeGasto(g) {
    if (g && g.auto_estimado && String(g.auto_estimado).indexOf('comision') === 0) return 'comisiones';
    if (g && g.auto_estimado === 'iva') return 'impuestos';
    const cat = String((g && g.categoria) || '');
    for (const gr of ORDEN_MATCH) if (gr.re.test(cat)) return gr.key;
    return 'cat:' + (cat.trim() || 'Sin categoría');
  }

  // Nombre del proveedor tal como se muestra. Las comisiones estimadas salen
  // separadas por pasarela con su %, para que se vea cuánto es cada una.
  function proveedorDeGasto(g) {
    const pct = String((g && g._pct) || '').split('|')[0];
    const pctTxt = pct ? ` · ${String(pct).replace('.', ',')}%` : '';
    if (g.auto_estimado === 'comision_mp') return `Mercado Pago (estimado${pctTxt})`;
    if (g.auto_estimado === 'comision_base') return `Shopify (estimado${pctTxt})`;
    if (g.auto_estimado === 'iva') return 'IVA (estimado)';
    const p = String(g.proveedor || '').trim();
    return p || 'Sin proveedor';
  }

  // Lista de meses YYYY-MM entre dos (inclusive).
  function mesesEntre(desdeYM, hastaYM) {
    const out = [];
    let y = Number(desdeYM.slice(0, 4)), m = Number(desdeYM.slice(5, 7));
    const hy = Number(hastaYM.slice(0, 4)), hm = Number(hastaYM.slice(5, 7));
    let guard = 0;
    while ((y < hy || (y === hy && m <= hm)) && guard++ < 600) {
      out.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
      m++; if (m > 12) { m = 1; y++; }
    }
    return out;
  }

  // Meses a mostrar según el modo del recuadro.
  //   modo: 'm3' | 'm4' | 'm6' | 'm12' | 'ytd' | 'all' | 'YYYY-MM'
  //   hoyYM: mes en curso. primerYM: mes más antiguo con datos (para 'all').
  function mesesDelModo(modo, hoyYM, primerYM) {
    const m = /^m(\d+)$/.exec(String(modo || ''));
    if (m) {
      const n = Math.max(1, Math.min(36, Number(m[1])));
      const d = new Date(Number(hoyYM.slice(0, 4)), Number(hoyYM.slice(5, 7)) - n, 1);
      return mesesEntre(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, hoyYM);
    }
    if (modo === 'ytd') return mesesEntre(`${hoyYM.slice(0, 4)}-01`, hoyYM);
    if (modo === 'all') {
      const d = new Date(Number(hoyYM.slice(0, 4)), Number(hoyYM.slice(5, 7)) - 120, 1);
      const piso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      let desde = /^\d{4}-\d{2}$/.test(String(primerYM || '')) && primerYM >= '2000-01' && primerYM <= hoyYM ? primerYM : hoyYM;
      if (desde < piso) desde = piso;
      return mesesEntre(desde, hoyYM);
    }
    if (/^\d{4}-\d{2}$/.test(String(modo || ''))) return [modo];
    return mesesEntre(hoyYM, hoyYM);
  }

  function vacioPorMes(meses) { const o = {}; meses.forEach(ym => { o[ym] = 0; }); return o; }
  function sumar(fila, ym, monto) {
    if (!(ym in fila.porMes)) return;
    fila.porMes[ym] += monto;
    fila.total += monto;
  }

  // ---------------------------------------------------------------------------
  // calcular({ state, ventasPorMes, meses, hoyYMD })
  // ---------------------------------------------------------------------------
  function calcular(opts) {
    const state = (opts && opts.state) || {};
    const meses = (opts && opts.meses) || [];
    const vpm = (opts && opts.ventasPorMes) || {};
    const setMeses = new Set(meses);
    // Mismo criterio que las tarjetas de Ingresos/Costos y el flujo de caja:
    // cuenta todo lo anotado en el mes, también lo fechado más adelante en el
    // mes en curso (IVA y comisiones a fin de mes, gastos recurrentes). Si se
    // cortara en "hoy" solo los costos, la ganancia del mes saldría inflada.
    // (opts.hoyYMD se acepta pero ya no filtra.)
    const dentro = (fecha) => {
      const f = String(fecha || '').slice(0, 10);
      return !!f && setMeses.has(ymOf(f));
    };
    const fila = (extra) => Object.assign({ porMes: vacioPorMes(meses), total: 0 }, extra || {});

    // ---- Ventas: tienda (Shopify) + lo anotado a mano -----------------------
    const manual = fila({ key: 'manual', nombre: 'Anotadas a mano', items: [] });
    ((state.ventasManuales) || []).forEach(v => {
      const ym = ymOf(v.fecha);
      if (!setMeses.has(ym)) return;
      const monto = Number(v.monto || 0);
      sumar(manual, ym, monto);
      manual.items.push({ fecha: String(v.fecha || '').slice(0, 10), monto, descripcion: v.descripcion || v.cliente || 'Ingreso' });
    });
    const tienda = fila({ key: 'tienda', nombre: 'Tienda (Shopify)' });
    const ventas = fila({ key: 'ventas', nombre: 'Ventas' });
    meses.forEach(ym => {
      const total = Number(vpm[ym] || 0);
      sumar(ventas, ym, total);
      sumar(tienda, ym, total - manual.porMes[ym]);
    });
    manual.items.sort((a, b) => b.fecha.localeCompare(a.fecha));
    ventas.detalle = manual.items.length ? [tienda, manual] : [tienda];

    // ---- Costos por grupo → proveedor → cargos ------------------------------
    const grupos = Object.create(null);
    GRUPOS.forEach(gr => { grupos[gr.key] = fila({ key: gr.key, nombre: gr.nombre, desc: gr.desc, siempre: gr.siempre, proveedores: Object.create(null) }); });
    ((state.gastos) || []).forEach(g => {
      if (!dentro(g.fecha)) return;
      const monto = Number(g.monto || 0);
      if (!monto) return;
      const key = grupoDeGasto(g);
      if (!grupos[key]) {
        grupos[key] = fila({ key, nombre: key.slice(4), desc: '', siempre: false, proveedores: Object.create(null) });
      }
      const gr = grupos[key];
      const nombreProv = proveedorDeGasto(g);
      const pk = norm(nombreProv);
      if (!gr.proveedores[pk]) gr.proveedores[pk] = fila({ nombre: nombreProv, categorias: Object.create(null), cargos: [] });
      const pv = gr.proveedores[pk];
      const ym = ymOf(g.fecha);
      sumar(gr, ym, monto);
      sumar(pv, ym, monto);
      if (g.categoria) pv.categorias[g.categoria] = true;
      pv.cargos.push({
        fecha: String(g.fecha).slice(0, 10), monto,
        descripcion: g.descripcion || g.proveedor || '', categoria: g.categoria || '',
        estimado: !!g.auto_estimado
      });
    });
    const fijos = GRUPOS.map(gr => grupos[gr.key]);
    const otros = Object.keys(grupos).filter(k => k.indexOf('cat:') === 0).map(k => grupos[k])
      .sort((a, b) => b.total - a.total);
    const listaGrupos = fijos.concat(otros)
      .filter(gr => gr.siempre || meses.some(ym => Math.round(gr.porMes[ym]) !== 0))
      .map(gr => {
        const provs = Object.values(gr.proveedores).sort((a, b) => b.total - a.total);
        provs.forEach(p => {
          p.cargos.sort((a, b) => b.fecha.localeCompare(a.fecha) || b.monto - a.monto);
          p.categorias = Object.keys(p.categorias);
        });
        return Object.assign({}, gr, { proveedores: provs });
      });

    const costos = fila({ key: 'costos', nombre: 'Costos' });
    listaGrupos.forEach(gr => meses.forEach(ym => sumar(costos, ym, gr.porMes[ym])));

    const ganancia = fila({ key: 'ganancia', nombre: 'Ganancia del negocio' });
    meses.forEach(ym => sumar(ganancia, ym, ventas.porMes[ym] - costos.porMes[ym]));

    // ---- Lo que sacaste: traspasos de la caja a cuentas que no suman --------
    const liquidos = (typeof window !== 'undefined' && window.Cuentas && window.Cuentas.TIPOS_LIQUIDOS) || TIPOS_LIQUIDOS_DEF;
    const cuentas = Object.create(null);
    (((state.config) || {}).cuentas || []).forEach(c => { cuentas[c.id] = c; });
    const esCaja = (c) => !!c && liquidos.has(c.tipo) && !c.excluir_del_total && !c.otra_entidad;
    const esTarjeta = (c) => !!c && c.tipo === 'tarjeta';
    const retiros = fila({ key: 'retiros', nombre: 'Lo que sacaste para ti', movimientos: [] });
    ((state.transferencias) || []).forEach(t => {
      if (!dentro(t.fecha)) return;
      const o = cuentas[t.cuenta_origen], d = cuentas[t.cuenta_destino];
      if (!o || !d) return; // cuenta borrada o "en camino": no se cuenta
      const monto = Number(t.monto || 0);
      if (!monto) return;
      let signo = 0;
      if (esCaja(o) && !esCaja(d) && !esTarjeta(d)) signo = 1;        // sacaste
      else if (!esCaja(o) && !esTarjeta(o) && esCaja(d)) signo = -1;  // pusiste
      if (!signo) return;
      sumar(retiros, ymOf(t.fecha), signo * monto);
      retiros.movimientos.push({
        fecha: String(t.fecha).slice(0, 10), monto: signo * monto,
        desde: o.nombre || '', hacia: d.nombre || '', nota: t.nota || ''
      });
    });
    retiros.movimientos.sort((a, b) => b.fecha.localeCompare(a.fecha));

    const quedo = fila({ key: 'quedo', nombre: 'Lo que quedó en la caja' });
    meses.forEach(ym => sumar(quedo, ym, ganancia.porMes[ym] - retiros.porMes[ym]));

    return { meses, ventas, grupos: listaGrupos, costos, ganancia, retiros, quedo };
  }

  window.Desglose = { GRUPOS, calcular, mesesDelModo, mesesEntre, grupoDeGasto, proveedorDeGasto };
})();
