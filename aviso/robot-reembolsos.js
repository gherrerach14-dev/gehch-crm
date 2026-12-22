// ── Robot de reembolsos · Seguros Reservas (Just – Reembolso) ──
// Toma los reclamos de salud que los clientes envían por el portal de GEHCH (estado «Recibido», aseguradora Seguros Reservas),
// los somete en https://app.segurosreservas.com/RefundJust con la cédula del titular, guarda el número de solicitud
// en el portal (estado «Enviado a aseguradora») y avisa a Guillermo al celular con el mensaje para el cliente.
//
// Modos (variable MODO):
//   prueba → llena todo, toma una foto y NO envía. Es lo que hace «Run workflow» por defecto.
//   real   → envía. Las corridas automáticas solo envían si en GitHub la variable ROBOT_MODO = real.
//   (cualquier otro valor) → no hace nada.
// Seguridad: si algo no cuadra NO envía nada a medias: anota el motivo en el reclamo y avisa.
// Nunca reintenta un envío dudoso (para no duplicar solicitudes en Reservas).
// No imprime datos de clientes en el registro de GitHub: solo cantidades y códigos.

const admin = require("firebase-admin");
const { chromium } = require("playwright");

const VERSION = 17;   // si el robot se corrige, los reclamos que fallaron con una versión anterior se reintentan solos
const MODO = String(process.env.MODO || "").trim().toLowerCase();
const URL_JUST = process.env.JUST_URL || "https://app.segurosreservas.com/RefundJust/home/index?idnumber=";
const MAX_ARCHIVO = 5 * 1024 * 1024, MAX_TOTAL = 25 * 1024 * 1024;
const SOLO = String(process.env.SOLO_RECLAMO || "").trim();   // opcional: probar un solo reclamo por su id
// Solo reclamos creados desde esta fecha: los anteriores pudieron haberse sometido a mano y no deben duplicarse
const DESDE = Date.parse((process.env.ROBOT_DESDE || "2026-11-23") + "T00:00:00-04:00");

const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const dig = (s) => String(s || "").replace(/\D/g, "");
const tokens = (s) => norm(s).split(" ").filter(t => t.length > 1 && !["DE", "DEL", "LA", "LOS", "LAS", "Y"].includes(t));
const mon = (n, m) => (m === "USD" ? "US$ " : "RD$ ") + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fF = (s) => String(s || "").slice(0, 10).split("-").reverse().join("/");

class Alto extends Error {}   // motivo claro para no enviar
let PASO = "";   // último paso del formulario (para decir dónde falló)
// v16: BITÁCORA del proceso de cada reclamo: cada paso y cada comprobación, con la hora. Se guarda en el reclamo (Firestore, privado)
// y va en el aviso al celular cuando algo falla. NO se escribe en el registro de GitHub porque el repositorio es público.
const BIT = [];
const anota = (t) => { const d = new Date(Date.now() - 4 * 3600e3); BIT.push(d.toISOString().slice(11, 19) + " " + t); if (BIT.length > 120) BIT.shift(); };
// Clic en casillas y botones de Reservas: si Reservas los tiene ocultos (casilla con diseño propio), se pulsa por código o por su etiqueta
async function clic(page, sel) {
  try { await page.click(sel, { force: true, timeout: 5000 }); return; } catch (e) {
    const ok = await page.$eval(sel, (el) => { el.click(); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; }).catch(() => false);
    if (ok) return;
    const lab = sel.startsWith("#") ? await page.$(`label[for="${sel.slice(1)}"]`) : null;
    if (lab) { await lab.click({ force: true }); return; }
    throw e;
  }
}

// Avisos al celular: se confirma que ntfy los recibió y se reintenta hasta 4 veces (un aviso perdido = un cliente esperando)
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
async function ntfy(tema, titulo, mensaje, extra = {}) {
  const cuerpo = JSON.stringify({ topic: tema, title: titulo, message: String(mensaje).slice(0, 3800), click: "https://gherrerach14-dev.github.io/gehch-crm/ultimo.html", ...extra });
  for (let i = 1; i <= 4; i++) {
    try { const r = await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" }, body: cuerpo }); if (r.ok) { console.log(`  aviso al celular: entregado${i > 1 ? ` (intento ${i})` : ""}`); return true; } console.log(`  aviso al celular: ntfy respondió ${r.status} (intento ${i})`); }
    catch (e) { console.log(`  aviso al celular: sin conexión (intento ${i})`); }
    await esperar(5000 * i);
  }
  console.log("  ⚠️ AVISO NO ENTREGADO después de 4 intentos"); return false;
}
async function ntfyFoto(tema, nombre, png) {
  for (let i = 1; i <= 3; i++) {
    try { const r = await fetch("https://ntfy.sh/" + tema, { method: "PUT", headers: { "Filename": nombre }, body: png }); if (r.ok) return true; console.log(`  foto: ntfy respondió ${r.status} (intento ${i})`); } catch (e) { console.log(`  foto: sin conexión (intento ${i})`); }
    await esperar(5000 * i);
  }
  return false;
}
// Motivo resumido SIN datos del cliente, para el registro público de GitHub
function motivoCorto(m) {
  const t = String(m || "");
  const tabla = [[/CUENTA DIFERENTE/, "la cuenta del cliente es diferente a las varias registradas en Reservas"], [/cédula válida/, "cédula del titular inválida en el CRM"], [/no mostró pólizas/, "Just no mostró pólizas para la cédula"], [/no aparece en Just/, "la póliza no aparece en Just"],
    [/paciente/, "no se identificó al paciente en la lista de Reservas"], [/no tiene servicios|fecha válida|no tiene monto/, "servicio incompleto (fecha o monto)"], [/no existe en la lista de Reservas|lista de procedimientos/, "tipo de servicio no reconocido por Reservas"],
    [/no aceptó el servicio/, "Reservas no aceptó un servicio"], [/Forma de pago/, "Reservas no habilitó la forma de pago"], [/bancos|cuenta|banco|moneda/i, "problema con la cuenta de depósito"],
    [/documento/, "problema con los documentos"], [/MB/, "documentos muy pesados"], [/Enviar/, "Reservas no habilitó «Enviar»"], [/error técnico/, "error técnico"]];
  const f = tabla.find(([re]) => re.test(t)); return f ? f[1] : "otro motivo (ver aviso en ntfy o en el CRM)";
}

// El paciente del portal → la opción de Reservas con más palabras en común (debe ser clara, si no, se detiene)
function elegirPaciente(nombre, opciones) {
  const A = new Set(tokens(nombre)); if (!A.size) return null;
  const pts = opciones.map(o => { const B = new Set(tokens(o)); const inter = [...A].filter(t => B.has(t)).length; return { o, inter, sc: inter / Math.max(1, Math.min(A.size, B.size)) }; })
    .filter(x => x.inter >= 2 && x.sc >= 0.6).sort((a, b) => b.sc - a.sc || b.inter - a.inter);
  if (!pts.length) return null;
  if (pts.length > 1 && pts[1].sc === pts[0].sc && pts[1].inter === pts[0].inter) return null;   // empate: ambiguo
  return pts[0].o;
}
const elegirTexto = (txt, opciones) => { const t = norm(txt); return opciones.find(o => norm(o) === t) || opciones.find(o => norm(o).startsWith(t) || t.startsWith(norm(o))) || null; };

async function opcionesDe(page, sel) { return page.$$eval(`${sel} option`, os => os.map(o => ({ v: o.value, t: (o.textContent || "").trim() })).filter(o => o.v && o.v !== "value" && o.t && !/^seleccionar/i.test(o.t))); }
async function esperarOpciones(page, sel, ms = 20000) {
  const fin = Date.now() + ms;
  while (Date.now() < fin) { const o = await opcionesDe(page, sel); if (o.length) return o; await page.waitForTimeout(400); }
  return [];
}
const NOMBRES = { "#policy-affected": "Póliza", "#original-location-list": "Origen", "#customer-affected": "Paciente", "#medical-treatment-list": "Procedimiento", "#pay-method-list": "Forma de pago", "#bank-list": "Banco", "#registered-accounts": "Número de cuenta", "#account-type-list": "Tipo de cuenta", "#currency-type-list": "Moneda de la cuenta" };
async function elegir(page, sel, valor) {
  try { await page.selectOption(sel, valor, { timeout: 8000 }); }
  catch (e) { const bloq = await page.$eval(sel, el => el.disabled).catch(() => null); throw new Error(`no pude elegir en «${NOMBRES[sel] || sel}»${bloq ? " (el campo está bloqueado)" : ""}`); }
  await page.dispatchEvent(sel, "change"); await page.waitForTimeout(700);
  // v16: comprobar que el valor SE QUEDÓ guardado (Reservas a veces lo borra al recargar otra lista); un reintento
  for (let i = 0; i < 2; i++) {
    const v = await page.$eval(sel, el => el.value).catch(() => null);
    if (String(v) === String(valor)) { anota(`✓ ${NOMBRES[sel] || sel}: guardado${i ? " (al reintento)" : ""}`); return; }
    await page.selectOption(sel, valor, { timeout: 8000 }).catch(() => {}); await page.dispatchEvent(sel, "change").catch(() => {}); await page.waitForTimeout(900);
  }
  const fin = await page.$eval(sel, el => (el.options[el.selectedIndex] || {}).text || "vacío").catch(() => "vacío");
  anota(`✗ ${NOMBRES[sel] || sel}: NO se quedó guardado (quedó «${fin}»)`);
  throw new Alto(`el campo «${NOMBRES[sel] || sel}» no se quedó guardado en Reservas (quedó «${fin}»). No se envió nada`);
}

// Documentos del reclamo (el portal los guarda en trozos de texto base64)
async function archivosDe(ref) {
  const s = await ref.collection("archivos").get(); const out = [];
  for (const d of s.docs) {
    const a = d.data(); let data = a.data || "";
    for (let i = 1; i < (a.partes || 1); i++) { const p = await d.ref.collection("partes").doc(String(i)).get(); if (!p.exists) throw new Alto(`falta una parte del documento «${a.nombre || d.id}» (el cliente debe volver a subirlo)`); data += p.data().data || ""; }
    // El portal guarda el contenido en base64 puro (sin el prefijo «data:»); se aceptan ambas formas
    const m = /^data:([^;,]+)[^,]*,(.*)$/s.exec(data);
    const b64 = (m ? m[2] : data).replace(/\s/g, "");
    const buffer = Buffer.from(b64, "base64");
    const firma = buffer.slice(0, 4).toString("binary");
    const valido = buffer.length > 100 && (firma.startsWith("%PDF") || (buffer[0] === 0xFF && buffer[1] === 0xD8) || firma.startsWith("\x89PNG") || firma.startsWith("GIF8"));
    if (!valido) throw new Alto(`el documento «${a.nombre || d.id}» no se pudo leer (el cliente debe volver a subirlo)`);
    const mime = a.mime || (m && m[1]) || (firma.startsWith("%PDF") ? "application/pdf" : "image/jpeg");
    let nombre = String(a.nombre || d.id).replace(/[^\w.\-áéíóúñÁÉÍÓÚÑ ]/g, "_"); const ext = mime.includes("pdf") ? ".pdf" : mime.includes("png") ? ".png" : ".jpg";
    if (!/\.[a-z0-9]{2,4}$/i.test(nombre)) nombre += ext;
    out.push({ name: `${d.id}-${nombre}`.slice(0, 90), mimeType: mime, buffer, procIdx: a.procIdx, tipoDoc: a.tipoDoc });
  }
  return out.sort((x, y) => String(x.name).localeCompare(String(y.name)));
}


// Estado de los documentos en el Dropzone de Reservas (usa su API si existe; si no, las clases de la vista previa)
const DZ_ESTADO = () => {
  const el = [...document.querySelectorAll("*")].find(e => e.dropzone && e.dropzone.files);
  const dz = el ? el.dropzone : (window.Dropzone && window.Dropzone.instances && window.Dropzone.instances[0]);
  const ps = [...document.querySelectorAll(".dz-preview")];
  if (dz) {
    const o = dz.options || {};
    const fs = dz.files.map(f => ({ n: f.name, st: f.status, acc: f.accepted, err: f.status === "error" ? String((f.previewElement && (f.previewElement.querySelector(".dz-error-message") || {}).innerText) || "error") : "" }));
    return { api: true, auto: o.autoProcessQueue !== false, url: String(o.url || "").replace(/\?.*/, ""), multi: !!o.uploadMultiple, fs };
  }
  return { api: false, fs: ps.map(p => ({ n: ((p.querySelector(".dz-filename") || {}).innerText || "").trim(), st: p.classList.contains("dz-success") || p.classList.contains("dz-complete") ? "success" : p.classList.contains("dz-error") ? "error" : "?", acc: !p.classList.contains("dz-error"), err: p.classList.contains("dz-error") ? ((p.querySelector(".dz-error-message") || {}).innerText || "error") : "" })) };
};

// Foto y estado de los campos cuando algo falla (para corregir sin adivinar)
async function diagnostico(page) {
  const foto = await page.screenshot({ fullPage: true }).catch(() => null);
  const estado = await page.evaluate((dzSrc) => {
    const q = (s) => document.querySelector(s); const v = (s) => q(s) ? `${q(s).disabled ? "🔒" : "✏️"}${q(s).value ? "=" + String(q(s).value).slice(0, 25) : ""}` : "—";
    const D = (new Function("return (" + dzSrc + ")"))()();
    const docsTxt = D.fs.map(f => (f.st === "success" ? "✓" : D.api && !D.auto && f.st === "queued" ? "⏳ listo (se sube al Enviar)" : f.st === "error" ? "✗ " + f.err : "… [" + f.st + (f.acc === false ? ", no aceptado" : "") + "]") + " " + String(f.n).slice(0, 22)).join(", ");
    const b = q("#send-data"); const cs = b ? getComputedStyle(b) : null;
    const tec = `Técnico: dropzone ${D.api ? "API" : "sin API"}${D.api ? ` · sube ${D.auto ? "al cargar" : "al pulsar Enviar"} · url ${D.url || "—"}${D.multi ? " · múltiple" : ""}` : ""} · Enviar: disabled=${b ? b.disabled : "—"} clase="${b ? b.className : ""}" opacidad=${cs ? cs.opacity : "—"} fondo=${cs ? cs.backgroundColor : "—"} eventos=${cs ? cs.pointerEvents : "—"}`;
    return `Documentos: ${docsTxt || "ninguno"} · botón Enviar ${b ? (b.disabled ? "🔒" : "✅ habilitado") : "—"}\n${tec}\nCampos: póliza ${v("#policy-affected")} · origen ${v("#original-location-list")} · paciente ${v("#customer-affected") ? "✓" : "—"} · proc ${v("#medical-treatment-list")} · fecha ${v("#date-service")} · monto ${v("#cost")} · pago ${v("#pay-method-list")} · banco ${v("#bank-list")} · cuenta ${v("#registered-accounts")} · otra ${q("#other-account") ? (q("#other-account").checked ? "☑" : "☐") : "—"}\nBancos: ${q("#bank-list") ? [...q("#bank-list").options].map(o => o.text.trim()).slice(0, 12).join(", ") : "—"}\nCuentas guardadas: ${q("#registered-accounts") ? [...q("#registered-accounts").options].map(o => (o.text.trim() || "(vacía)").replace(/\d(?=\d{4})/g, "•")).join(", ") || "ninguna" : "—"}\nServicios añadidos: ${q("#card-container") ? q("#card-container").children.length + " → " + q("#card-container").innerText.replace(/\s+/g, " ").slice(0, 200) : "—"}${window.__redes ? "\nRed al subir: " + window.__redes : ""}`;
  }, DZ_ESTADO.toString()).catch(e => "(diagnóstico falló: " + e.message + ")");
  return { foto, estado };
}

async function someter(browser, rec, cedula, archivos, real, antesDeEnviar) {
  const ctx = await browser.newContext({ bypassCSP: true, viewport: { width: 420, height: 900 }, locale: "es-DO", timezoneId: "America/Santo_Domingo" });
  const page = await ctx.newPage(); const alertas = []; page.setDefaultTimeout(15000); let notaCuenta = "", cuentaUsada = null, cuentaNueva = null;
  if (process.env.DEBUG) { page.on("pageerror", e => console.log("  PAGEERROR", e.message)); page.on("console", m => console.log("  CONSOLE", m.text())); }
  BIT.length = 0; const t0 = Date.now(); const paso = (t) => { PASO = t; anota("▶ " + t); if (process.env.DEBUG) console.log("  ·", t, Math.round((Date.now() - t0) / 1000) + "s"); };
  page.on("dialog", async d => { alertas.push(d.message()); await d.accept().catch(() => {}); });
  try {
    await page.goto(URL_JUST + cedula, { waitUntil: "networkidle", timeout: 60000 });
    paso("póliza"); // 1. Póliza
    const pols = await esperarOpciones(page, "#policy-affected");
    if (!pols.length) throw new Alto("Just – Reembolso no mostró pólizas para la cédula del titular (¿cédula incorrecta o Reservas bloqueó el acceso?)");
    const pol = pols.find(o => dig(o.v) === dig(rec.poliza && rec.poliza.numero));
    if (!pol) throw new Alto(`la póliza ${rec.poliza && rec.poliza.numero} no aparece en Just – Reembolso (Reservas muestra: ${pols.map(o => o.t).join(", ")})`);
    await elegir(page, "#policy-affected", pol.v);
    paso("origen"); // 2. Origen
    const origen = rec.origen === "Extranjero" ? "Extranjero" : "Local";
    await elegir(page, "#original-location-list", origen);
    paso("paciente"); // 3. Paciente
    const pacs = await esperarOpciones(page, "#customer-affected");
    const pac = elegirPaciente(rec.paciente && rec.paciente.nombre, pacs.map(o => o.t));
    if (!pac) throw new Alto(`no encontré con seguridad al paciente «${rec.paciente && rec.paciente.nombre}» en la lista de Reservas (${pacs.map(o => o.t).join(" · ")}). Corrija el nombre del asegurado en el portal.`);
    await elegir(page, "#customer-affected", pacs.find(o => o.t === pac).v);
    paso("procedimientos"); // 4. Procedimientos (uno por factura)
    const procs = rec.procedimientos || [];
    if (!procs.length) throw new Alto("el reclamo no tiene servicios");
    for (let i = 0; i < procs.length; i++) {
      const p = procs[i];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.fecha || ""))) throw new Alto(`el servicio ${i + 1} no tiene fecha válida`);
      const monto = Number(p.monto); if (!(monto > 0)) throw new Alto(`el servicio ${i + 1} no tiene monto`);
      const chk = p.moneda === "USD" ? "#usd-currency" : "#dop-currency", otro = p.moneda === "USD" ? "#dop-currency" : "#usd-currency";
      // Llena el servicio como lo haría una persona (teclado y clics reales); si Reservas borra algo al cambiar otro campo, se vuelve a poner
      const llenar = async () => {
        const tr = await esperarOpciones(page, "#medical-treatment-list");
        if (!tr.length) throw new Alto("Reservas no cargó la lista de procedimientos");
        const t = elegirTexto(p.tipo, tr.map(o => o.t)); if (!t) throw new Alto(`el servicio «${p.tipo}» no existe en la lista de Reservas (${tr.map(o => o.t).join(", ")})`);
        const val = tr.find(o => o.t === t).v;
        if ((await page.$eval("#medical-treatment-list", e => e.value)) !== val) await elegir(page, "#medical-treatment-list", val);
        if ((await page.$eval("#date-service", e => e.value)) !== p.fecha) { await page.fill("#date-service", p.fecha); await page.dispatchEvent("#date-service", "change"); await page.waitForTimeout(500); }
        if (await page.isChecked(otro)) { await clic(page, otro); await page.waitForTimeout(300); }
        if (!(await page.isChecked(chk))) { await clic(page, chk); await page.waitForTimeout(500); }
        await page.waitForFunction(() => !document.querySelector("#cost").disabled, null, { timeout: 10000 }).catch(() => {});
        if (Number(String(await page.$eval("#cost", e => e.value)).replace(/[^\d.]/g, "")) !== Number(monto.toFixed(2))) {
          await page.click("#cost", { clickCount: 3 }).catch(() => {}); await page.fill("#cost", "");
          await page.type("#cost", monto.toFixed(2), { delay: 40 }); await page.press("#cost", "Tab");
        }
        return val;
      };
      const avisosPantalla = () => page.evaluate(() => [...document.querySelectorAll(".swal2-html-container,.swal2-title,.toast,.alert,[role=alert],.error,.text-danger,.invalid-feedback")].map(e => e.innerText.trim()).filter(Boolean).join(" · ").slice(0, 200)).catch(() => "");
      const antes = await page.$$eval("#card-container > *", e => e.length);
      const nAl = alertas.length; let agregado = false;
      for (let intento = 1; intento <= 3 && !agregado; intento++) {
        const val = await llenar();
        await page.waitForTimeout(400);
        // antes de pulsar, todo debe seguir puesto
        const ok = await page.evaluate(([v, f]) => document.querySelector("#medical-treatment-list").value === v && document.querySelector("#date-service").value === f && !!document.querySelector("#cost").value, [val, p.fecha]);
        if (!ok) continue;
        if (intento === 1) await page.$eval(".btn-add", b => b.click());
        else { await page.locator(".btn-add").scrollIntoViewIfNeeded().catch(() => {}); await clic(page, ".btn-add"); }
        await page.waitForFunction(n => document.querySelectorAll("#card-container > *").length > n, antes, { timeout: 8000 }).catch(() => {});
        agregado = (await page.$$eval("#card-container > *", e => e.length)) > antes;
        paso(`servicio ${i + 1}, intento ${intento}: ${agregado ? "añadido" : "no"}`);
      }
      if (!agregado) { const av = await avisosPantalla(); throw new Alto(`Reservas no aceptó el servicio ${i + 1} (${p.tipo}, ${fF(p.fecha)}, ${mon(monto, p.moneda)})${alertas.length > nAl ? ": " + alertas.slice(nAl).join(" ") : ""}${av ? " · mensaje en pantalla: " + av : ""}`); }
    }
    paso("pago"); // 5. Forma de pago
    const P = rec.pago || {};
    await page.waitForFunction(() => !document.querySelector("#pay-method-list").disabled, null, { timeout: 10000 }).catch(() => {});
    if (await page.$eval("#pay-method-list", e => e.disabled)) {
      if (real && !process.env.FORZAR) throw new Alto("después de añadir los servicios, Reservas no habilitó «Forma de pago». No se envió nada; se necesita revisar el formulario (corra el robot en modo prueba con este reclamo para ver la foto)");
      await page.$eval("#pay-method-list", e => { e.disabled = false; });   // prueba: se desbloquea para ver el resto del formulario
    }
    if (P.forma === "Cheque") await elegir(page, "#pay-method-list", "Cheque");
    else {
      await elegir(page, "#pay-method-list", "Depósito");
      const bancos = await esperarOpciones(page, "#bank-list");
      if (!bancos.length) throw new Alto("Reservas no cargó la lista de bancos");
      // 1) ¿Reservas ya tiene guardada la cuenta del titular? (pasa siempre después del primer reembolso pagado)
      //    Si el cliente dio banco y número, se busca esa cuenta en ese banco; si marcó «cuenta registrada», se busca banco por banco
      //    (primero Banco de Reservas). Con más de una cuenta guardada y sin número para distinguir, no se adivina.
      const numP = dig(P.numero); const ult4 = numP.slice(-4);
      const bancoP = P.banco ? (elegirTexto(P.banco, bancos.map(o => o.t)) || bancos.find(o => tokens(P.banco).length && tokens(P.banco).filter(t => !["BANCO"].includes(t)).every(t => norm(o.t).includes(t)))?.t
        || bancos.find(o => { const x = norm(o.t).replace(/BANCO| /g, ""), y = norm(P.banco).replace(/BANCO| /g, ""); return y.length > 2 && (x.startsWith(y) || y.startsWith(x.split(",")[0])); })?.t) : null;
      // Se revisan TODOS los bancos (primero el que dio el cliente, luego Banco de Reservas): si el titular ya tiene una cuenta
      // registrada en Seguros Reservas, se usa esa. NUNCA se registra una cuenta nueva si ya hay una registrada.
      const orden = [...bancos].sort((a, b) => ((b.t === bancoP) * 2 + /reservas/i.test(b.t)) - ((a.t === bancoP) * 2 + /reservas/i.test(a.t)));
      let hallada = null, distintas = null;
      if (await page.isChecked("#other-account")) await clic(page, "#other-account");
      const guardadas = [];   // todas las cuentas registradas que muestre Reservas (sin repetir)
      for (const b of orden) {
        await elegir(page, "#bank-list", b.v);
        const cs = await esperarOpciones(page, "#registered-accounts", 4000);
        if (!cs.length) continue;
        const c = numP && cs.find(c => dig(c.t).endsWith(ult4) || dig(c.v).endsWith(ult4));
        if (c) { hallada = { b, c }; break; }                       // la misma cuenta que dio el cliente
        cs.forEach(c => { const k = dig(c.t) || dig(c.v); if (!guardadas.some(g => g.k === k)) guardadas.push({ b, c, k }); });
        if (!numP) break;                                           // marcó «cuenta registrada»: basta con encontrarla
      }
      if (!hallada && guardadas.length === 1) {
        hallada = { b: guardadas[0].b, c: guardadas[0].c, distinta: !!numP };
        // volver a dejar en pantalla ese banco y esa cuenta (el recorrido pudo cambiarlos)
        await elegir(page, "#bank-list", hallada.b.v); await esperarOpciones(page, "#registered-accounts", 4000);
      } else if (!hallada && guardadas.length > 1) {
        distintas = { b: guardadas[0].b, cs: guardadas.map(g => g.c) };
      }
      if (hallada) {
        await page.waitForFunction(() => { const e = document.querySelector("#registered-accounts"); return e && (!e.disabled || e.value); }, null, { timeout: 6000 }).catch(() => {});
        const est = await page.$eval("#registered-accounts", e => ({ dis: e.disabled, val: e.value }));
        if (!est.dis) { if (est.val !== hallada.c.v) await elegir(page, "#registered-accounts", hallada.c.v); }
        else if (est.val !== hallada.c.v) throw new Alto(`Reservas mostró la cuenta guardada en ${hallada.b.t}, pero no la dejó elegir (campo bloqueado)`);
        cuentaUsada = { distinta: !!hallada.distinta, fallback: hallada.b.t, ult0: (dig(hallada.c.t) || dig(hallada.c.v)).slice(-4) };
        paso("cuenta guardada");
      } else if (distintas) {
        const reg = distintas.cs.map(c => "••" + (dig(c.t) || dig(c.v)).slice(-4)).join(", ");
        throw new Alto(`CUENTA DIFERENTE A LA REGISTRADA. El titular tiene varias cuentas registradas en Seguros Reservas (${reg})${numP ? ` y ninguna es la que dio el cliente (••${ult4})` : ""}. No se envió nada: confirme con el cliente cuál usar y sométalo a mano`);
      } else {
        // 2) Cuenta nueva: «Ingresar otra cuenta» primero (Reservas limpia el banco al marcarla), luego banco, número, tipo y moneda
        if (P.cuentaRegistrada && !numP) throw new Alto("el cliente marcó «cuenta registrada», pero Reservas no muestra ninguna cuenta guardada para el titular");
        if (numP.length < 6) throw new Alto("falta el número de cuenta del cliente");
        if (!bancoP) throw new Alto(`el banco «${P.banco || "(vacío)"}» no está en la lista de Reservas`);
        if (!(await page.isChecked("#other-account"))) { await clic(page, "#other-account"); await page.waitForTimeout(700); }
        await elegir(page, "#bank-list", bancos.find(o => o.t === bancoP).v);
        await page.fill("#account-number", numP);   // se escribe aquí y otra vez al final
        const tipos = await esperarOpciones(page, "#account-type-list", 8000);
        const tp = tipos.find(o => norm(o.t).includes(norm(P.tipoCuenta || "Ahorro").slice(0, 5))); if (!tp) throw new Alto(`el tipo de cuenta «${P.tipoCuenta}» no está en la lista de Reservas`);
        await elegir(page, "#account-type-list", tp.v);
        const quiere = /d[oó]lar/i.test(P.monedaCuenta || "") ? "DOL" : "PES";
        const mon0 = await page.$eval("#currency-type-list", e => ({ dis: e.disabled, t: (e.selectedOptions[0] || {}).text || "" }));
        if (!norm(mon0.t).startsWith(quiere)) {
          if (mon0.dis) throw new Alto(`la cuenta es en ${quiere === "DOL" ? "dólares" : "pesos"}, pero Reservas tiene la moneda fija en «${mon0.t}»`);
          const mons = await esperarOpciones(page, "#currency-type-list", 8000);
          const mc = mons.find(o => norm(o.t).startsWith(quiere)) || mons.find(o => norm(o.t).includes(quiere === "DOL" ? "US" : "DOP"));
          if (!mc) throw new Alto(`la moneda de cuenta «${P.monedaCuenta}» no está en la lista de Reservas`);
          await elegir(page, "#currency-type-list", mc.v);
        }
        // v16: se vuelve a escribir el número al final y se COMPRUEBA lo que de verdad quedó en el formulario de Reservas.
        // Si algo no está (casilla «otra cuenta», banco, número, tipo o moneda), NO se envía.
        await page.waitForTimeout(800);
        await page.fill("#account-number", ""); await page.type("#account-number", numP, { delay: 30 });
        await page.$eval("#account-number", (e) => { e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); e.dispatchEvent(new Event("blur", { bubbles: true })); });
        await page.waitForTimeout(800);
        const quedo = await page.evaluate(() => { const sel = (id) => { const e = document.querySelector(id); const o = e && e.options && e.options[e.selectedIndex]; return o ? o.text.trim() : ""; };
          const n = document.querySelector("#account-number"); const r = n && n.getBoundingClientRect();
          return { otra: !!(document.querySelector("#other-account") || {}).checked, banco: sel("#bank-list"), numero: n ? n.value : "", visible: !!(r && r.width > 0 && r.height > 0), tipo: sel("#account-type-list"), moneda: sel("#currency-type-list") }; });
        const faltan = [];
        if (!quedo.otra) faltan.push("la casilla «Ingresar otra cuenta» no quedó marcada");
        if (dig(quedo.numero) !== numP) faltan.push(`el número de cuenta quedó «${quedo.numero || "vacío"}» y debía ser ••${ult4}`);
        if (!quedo.visible) faltan.push("el campo del número de cuenta no está visible en el formulario");
        if (!quedo.banco || /seleccion/i.test(quedo.banco)) faltan.push("no quedó banco elegido");
        if (!quedo.tipo || /seleccion/i.test(quedo.tipo)) faltan.push("no quedó tipo de cuenta");
        if (!quedo.moneda || /seleccion/i.test(quedo.moneda)) faltan.push("no quedó moneda de la cuenta");
        anota(`cuenta nueva leída del formulario: casilla ${quedo.otra ? "✓" : "✗"} · banco ${quedo.banco ? "✓" : "✗"} · número ${dig(quedo.numero) === numP ? "✓ ••" + ult4 : "✗"} · tipo ${quedo.tipo ? "✓" : "✗"} · moneda ${quedo.moneda ? "✓" : "✗"}`);
        if (faltan.length) throw new Alto("CUENTA NUEVA INCOMPLETA en el formulario de Reservas: " + faltan.join("; ") + ". No se envió nada");
        cuentaNueva = { banco: quedo.banco, ult: dig(quedo.numero).slice(-4), tipo: quedo.tipo, moneda: quedo.moneda };
        paso("cuenta nueva (verificada)");
      }
    }
    paso("documentos"); // 6. Documentos
    if (!archivos.length) throw new Alto("el reclamo no tiene documentos");
    const grande = archivos.find(a => a.buffer.length > MAX_ARCHIVO); if (grande) throw new Alto(`un documento pesa más de 5 MB (${(grande.buffer.length / 1048576).toFixed(1)} MB), el límite de Reservas`);
    const total = archivos.reduce((s, a) => s + a.buffer.length, 0); if (total > MAX_TOTAL) throw new Alto(`los documentos suman ${(total / 1048576).toFixed(1)} MB y Reservas acepta hasta 25 MB`);
    const redes = []; const verRed = r => { if (r.method() !== "GET") redes.push(r.method() + " " + r.url().replace(/^https?:\/\/[^/]+/, "").replace(/\?.*/, "")); };
    page.on("request", verRed);
    await page.setInputFiles("input.dz-hidden-input", archivos.map(a => ({ name: a.name, mimeType: a.mimeType, buffer: a.buffer })));
    // Cada documento se sube a Reservas al momento: hay que esperar a que quede ✓ (dz-success); si alguno da error, no se envía
    // Reservas puede subir cada documento al momento (queda ✓) o guardarlo para subirlo al pulsar Enviar: se aceptan ambos casos
    const docs = await page.waitForFunction(([n, src]) => {
      const D = (new Function("return (" + src + ")"))()();
      if (D.fs.length < n) return false;
      const err = D.fs.filter(f => f.st === "error" || f.acc === false);
      if (err.length) return { ok: false, msg: err.map(f => f.err || "documento no aceptado").join(" · ") };
      if (D.fs.every(f => f.st === "success")) return { ok: true, como: "subidos" };
      if (D.api && !D.auto && D.fs.every(f => f.st === "queued" || f.st === "added")) return { ok: true, como: "listos (Reservas los sube al pulsar Enviar)" };
      return false;
    }, [archivos.length, DZ_ESTADO.toString()], { timeout: 90000, polling: 500 }).then(h => h.jsonValue()).catch(() => null);
    paso(`documentos: ${docs ? (docs.ok ? docs.como : "error " + docs.msg) : "sin confirmar"}`);
    if (docs && !docs.ok) throw new Alto(`Reservas rechazó un documento: ${docs.msg}`);
    if (!docs && real) throw new Alto("Reservas no confirmó los documentos en 90 segundos; no se envió nada");
    await page.waitForTimeout(1500);
    const enviarListo = await page.$eval("#send-data", b => !b.disabled).catch(() => false);
    if (real && !enviarListo) throw new Alto("todo quedó lleno, pero Reservas no habilitó el botón «Enviar»; no se envió nada");
    page.off("request", verRed);
    await page.evaluate(t => { window.__redes = t; }, redes.slice(0, 6).join(" · ") || "ninguna").catch(() => {});
    const foto = await page.screenshot({ fullPage: true });
    // Banco y cuenta que REALMENTE quedaron en el formulario (Reservas puede cambiar el banco solo al cargar la cuenta guardada)
    if (cuentaUsada) {
      const fin = await page.evaluate(() => { const sel = (id) => { const e = document.querySelector(id); const o = e && e.options[e.selectedIndex]; return o ? o.text.trim() : ""; }; return { banco: sel("#bank-list"), cuenta: sel("#registered-accounts") }; });
      cuentaUsada.banco = fin.banco && !/seleccion/i.test(fin.banco) ? fin.banco : cuentaUsada.fallback;
      cuentaUsada.ult = (dig(fin.cuenta) || cuentaUsada.ult0).slice(-4);
      const numC = dig(P.numero), ultC = numC.slice(-4);
      if (cuentaUsada.distinta || (ultC && cuentaUsada.ult !== ultC) || (P.banco && norm(cuentaUsada.banco).replace(/[^A-Z]/g, "").slice(0, 10) !== norm(P.banco).replace(/[^A-Z]/g, "").slice(0, 10)))
        notaCuenta = `Se usó la cuenta que el titular tiene registrada en Seguros Reservas: ${cuentaUsada.banco}, terminada en ${cuentaUsada.ult}. La que dio el cliente (${P.banco || "banco no indicado"}${ultC ? ", terminada en " + ultC : ""}) es diferente.`;
    }
    // v16: REVISIÓN FINAL, campo por campo, de lo que quedó en el formulario de Reservas. Si algo falta o no coincide, no se envía.
    paso("revisión final");
    const F = await page.evaluate(() => { const sel = (id) => { const e = document.querySelector(id); const o = e && e.options && e.options[e.selectedIndex]; return { v: e ? e.value : "", t: o ? o.text.trim() : "" }; };
      return { poliza: sel("#policy-affected"), origen: sel("#original-location-list"), paciente: sel("#customer-affected"), pago: sel("#pay-method-list"), banco: sel("#bank-list"), registrada: sel("#registered-accounts"),
        otra: !!(document.querySelector("#other-account") || {}).checked, numero: (document.querySelector("#account-number") || {}).value || "", tipo: sel("#account-type-list"), moneda: sel("#currency-type-list"),
        servicios: [...document.querySelectorAll("#card-container > *")].map(e => e.innerText.replace(/\s+/g, " ").trim()) }; });
    const malF = [];
    const vacio = (x) => !x || !x.v || /seleccion/i.test(x.t);
    if (dig(F.poliza.v) !== dig(pol.v) && dig(F.poliza.t) !== dig(rec.poliza && rec.poliza.numero)) malF.push(`póliza (quedó «${F.poliza.t || "vacía"}»)`);
    if (norm(F.origen.t || F.origen.v) !== norm(origen)) malF.push(`origen (quedó «${F.origen.t || "vacío"}», debía ser ${origen})`);
    if (norm(F.paciente.t) !== norm(pac)) malF.push(`paciente (quedó «${F.paciente.t || "vacío"}», debía ser ${pac})`);
    if (F.servicios.length !== procs.length) malF.push(`servicios (Reservas tiene ${F.servicios.length} y el reclamo trae ${procs.length})`);
    procs.forEach((x, k) => { const txt = F.servicios[k] || ""; const m = Number(x.monto).toFixed(2); const enTexto = dig(txt).includes(dig(m)) || dig(txt).includes(String(Math.trunc(Number(x.monto))));
      if (txt && !enTexto) malF.push(`monto del servicio ${k + 1} (se esperaba ${m}; Reservas muestra «${txt.slice(0, 80)}»)`); });
    if (vacio(F.pago)) malF.push("forma de pago vacía");
    else if (P.forma !== "Cheque") {
      if (vacio(F.banco)) malF.push("banco vacío");
      if (cuentaNueva) { if (!F.otra) malF.push("la casilla «Ingresar otra cuenta» se desmarcó"); if (dig(F.numero) !== dig(P.numero)) malF.push(`número de cuenta (quedó «${F.numero || "vacío"}»)`); if (vacio(F.tipo)) malF.push("tipo de cuenta vacío"); if (vacio(F.moneda)) malF.push("moneda de la cuenta vacía"); }
      else if (cuentaUsada) { if (vacio(F.registrada) && !dig(F.numero)) malF.push("no quedó elegida la cuenta registrada"); }
      else malF.push("no hay cuenta de depósito comprobada");
    }
    anota(`revisión final: póliza ${dig(F.poliza.v) === dig(pol.v) ? "✓" : "✗"} · origen ${norm(F.origen.t || F.origen.v) === norm(origen) ? "✓" : "✗"} · paciente ${norm(F.paciente.t) === norm(pac) ? "✓" : "✗"} · servicios ${F.servicios.length}/${procs.length} · pago ${vacio(F.pago) ? "✗" : "✓"} · banco ${vacio(F.banco) ? "✗" : "✓"} · cuenta ${cuentaNueva ? (dig(F.numero) === dig(P.numero) ? "✓ nueva" : "✗ nueva") : cuentaUsada ? "✓ registrada" : (P.forma === "Cheque" ? "cheque" : "✗")}`);
    if (malF.length) throw new Alto("REVISIÓN FINAL: el formulario de Reservas no quedó completo o no coincide con el reclamo → " + malF.join("; ") + ". No se envió nada");
    paso("revisión final: todo comprobado");
    if (!real) return { prueba: true, foto, estado: (notaCuenta ? "⚠️ " + notaCuenta + "\n" : "") + (await diagnostico(page)).estado };
    paso("enviar"); // 7. Enviar y leer el número de solicitud
    const nAl = alertas.length;
    await antesDeEnviar();   // queda anotado ANTES de pulsar: si algo se corta después, nunca se reintenta (no duplicar)
    await page.$eval("#send-data", b => b.click());   // clic directo al botón (sin depender de su posición en pantalla)
    let numero = null; const fin = Date.now() + 120000;
    while (Date.now() < fin && !numero) {
      const txt = (await page.evaluate(() => document.body.innerText).catch(() => "")) + " " + alertas.slice(nAl).join(" ");
      const m = /bajo el n[oº°]\.?\s*(\d{3,})/i.exec(txt); if (m) numero = m[1];
      else await page.waitForTimeout(1500);
    }
    const foto2 = await page.screenshot({ fullPage: false });
    if (!numero) return { dudoso: true, foto: foto2, motivo: alertas.slice(nAl).join(" ") || "no apareció la confirmación con el número de solicitud" };
    return { numero, foto: foto2, fotoAntes: foto, notaCuenta, cuentaUsada, cuentaNueva };
  } catch (e) { const dg = await diagnostico(page); e.foto = dg.foto; e.estado = dg.estado; throw e; }
  finally { await ctx.close().catch(() => {}); }
}

async function main() {
  if (!["prueba", "real"].includes(MODO)) { console.log(`Robot en pausa (MODO=${MODO || "vacío"}). Para activarlo: en GitHub, Settings → Variables → ROBOT_MODO = real.`); return; }
  if (!process.env.FIREBASE_CRM || !process.env.FIREBASE_RECLAMOS) throw new Error("Faltan los secretos FIREBASE_CRM o FIREBASE_RECLAMOS");
  const crm = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_CRM)) }, "crm").firestore();
  const rc = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_RECLAMOS)) }, "rc").firestore();
  const leer = async (k, def) => { const s = await crm.collection("gehch").doc(k).get(); if(!s.exists) return def; const d = s.data(); let t = d.data; for(let i=1;i<(d.partes||1);i++){ const p = await crm.collection("gehch").doc(k+"__parte"+i).get(); t += p.data().data; } return JSON.parse(t); }; // los datos grandes se guardan en partes
  const config = await leer("gehch2:config", {}); const tema = process.env.NTFY_TEMA || config.ntfyTema;
  const clientes = await leer("gehch2:clientes", []);

  const snap = await rc.collectionGroup("reclamos").get();
  const cand = snap.docs.filter(d => {
    const r = d.data(); if (SOLO && d.id !== SOLO) return false;
    if (r.estado !== "Recibido" || !/reservas/i.test(String(r.poliza && r.poliza.aseguradora || ""))) return false;
    if (MODO === "real" && !(Number(r.creadoMs || 0) >= DESDE) && !SOLO) return false;
    if (MODO === "real" && /\bprueba\b/i.test(String(r.comentario || ""))) return false;   // reclamos de prueba: nunca se envían (la prueba sí los revisa)
    const R = r.robot || {};
    if (["dudoso", "enviado", "enviando"].includes(R.estado)) return false;                                   // nunca repetir
    if (R.estado === "error" && (R.version || 1) === VERSION && !(Number(r.actualizado || 0) > Number(R.fecha || 0)) && !SOLO) return false; // espera a que se corrija
    if (MODO === "prueba" && R.prueba && !SOLO) return false;                                              // una sola prueba por reclamo
    return true;
  });
  console.log(`Modo ${MODO}. Reclamos de Reservas por someter: ${cand.length}.`);
  // ⏰ Alarma: reclamos de Reservas que siguen en «Recibido» más de 30 minutos sin someterse (se recuerda cada 2 horas, de 7 a. m. a 9 p. m.)
  if (MODO === "real") {
    const hora = Number(new Date(Date.now() - 4 * 3600e3).toISOString().slice(11, 13));
    const atascados = snap.docs.filter((d) => { const r = d.data(), R = r.robot || {};
      return r.estado === "Recibido" && /reservas/i.test(String(r.poliza && r.poliza.aseguradora || "")) && Number(r.creadoMs || 0) >= DESDE && !/\bprueba\b/i.test(String(r.comentario || ""))
        && Date.now() - Number(r.creadoMs || 0) > 30 * 60e3 && R.estado !== "enviado" && Date.now() - Number(R.recordado || 0) > 2 * 3600e3; });
    if (atascados.length && hora >= 7 && hora < 21) {
      const lineas = atascados.map((d) => { const r = d.data(), R = r.robot || {}; const min = Math.round((Date.now() - Number(r.creadoMs)) / 60e3);
        return `• ${r.clienteNombre || d.id} (${d.id}) · ${min >= 120 ? Math.round(min / 60) + " h" : min + " min"} · ${R.estado === "error" ? "motivo: " + R.motivo : R.estado === "dudoso" ? "REVISAR en Reservas si entró: " + (R.motivo || "") : "el robot aún no lo ha podido someter"}`; });
      const ok = await ntfy(tema, `⏰ ${atascados.length} reclamo(s) de Reservas sin someter`, `${lineas.join("\n")}\n\nCorrija el reclamo en el portal (el robot lo reintenta solo) o sométalo a mano en Just y ponga el número en el CRM. Le recuerdo cada 2 horas hasta que se resuelva.`, { tags: ["alarm_clock"], priority: 5 });
      if (ok) for (const d of atascados) await d.ref.update({ "robot.recordado": Date.now() }).catch(() => {});
      console.log(`Alarma: ${atascados.length} reclamo(s) llevan más de 30 min sin someter.`);
    }
  }
  if (!cand.length) { if (MODO === "prueba") await ntfy(tema, "🧪 Prueba del robot de reembolsos", "El robot corrió bien, pero no hay reclamos de Seguros Reservas en «Recibido» para probar. Envíe uno de prueba desde su portal (escriba PRUEBA en el comentario) y vuelva a correrlo.", { tags: ["test_tube"] }); return; }
  const browser = await chromium.launch();
  let ok = 0, mal = 0;
  try {
    for (const d of cand) {
      const r = d.data(); const ref = d.ref; const ahora = Date.now();
      const cliRC = (await ref.parent.parent.get()).data() || {};
      const cliCRM = clientes.find(c => String(c.id) === String(r.crmId || cliRC.crmId));
      const nomCli = r.clienteNombre || cliRC.nombre || (cliCRM ? `${cliCRM.nombre || ""} ${cliCRM.apellido || ""}`.trim() : "cliente");
      const totales = {}; (r.procedimientos || []).forEach(p => { totales[p.moneda] = (totales[p.moneda] || 0) + Number(p.monto || 0); });
      const totTxt = Object.entries(totales).map(([m, v]) => mon(v, m)).join(" + ");
      if (MODO === "real" && !(r.robot && r.robot.acuse)) {   // acuse: el robot ya lo vio (si este aviso no llega, algo anda mal)
        await ntfy(tema, `📥 Reclamo recibido: ${nomCli}`, `${d.id} · ${(r.procedimientos || []).length} servicio(s) · ${totTxt}\nLo estoy sometiendo en Seguros Reservas. En unos minutos le aviso el resultado.`, { tags: ["inbox_tray"], priority: 2 });
        const ac = Date.now(); await ref.update({ "robot.acuse": ac }).catch(() => {}); r.robot = { ...(r.robot || {}), acuse: ac };
      }
      console.log(`Reclamo ${d.id}: sometiendo…`);
      try {
        const cedula = dig(cliCRM && cliCRM.documento);
        if (cedula.length !== 11) throw new Alto("el titular no tiene cédula válida en el CRM (se necesita para entrar a Just – Reembolso)");
        const archivos = await archivosDe(ref);
        let pulsado = false;
        const res = await someter(browser, r, cedula, archivos, MODO === "real", async () => { pulsado = true; await ref.update({ robot: { ...(r.robot || {}), estado: "enviando", fecha: Date.now() } }); }).catch(e => { e.pulsado = pulsado; throw e; });
        if (res.prueba) {
          await ref.update({ "robot.prueba": ahora });
          await ntfy(tema, `🧪 Prueba del robot: reclamo ${d.id}`, `${nomCli} · ${r.paciente && r.paciente.nombre}\n${(r.procedimientos || []).length} servicio(s) · ${totTxt} · ${archivos.length} documento(s)\n\nSe llenó todo en Just – Reembolso SIN enviar. Revise la foto que llega a continuación.\n\n${res.estado || ""}`, { tags: ["test_tube"] });
          await ntfyFoto(tema, `prueba-${d.id}.png`, res.foto); ok++;
        } else if (res.numero) {
          // Dónde se paga, SIEMPRE (el mensaje que copia el CRM para el cliente sale de aquí)
          const pg = r.pago || {};
          const bonito = (b) => String(b || "").toLowerCase().replace(/(^|\s)(\S)/g, (m, e, l) => e + l.toUpperCase()).replace(/\b(De|Del|La|Y)\b/g, (w) => w.toLowerCase()).replace(/\bS\.?a\.?$/i, "S.A.").replace(/\bBhd\b/, "BHD");
          const delBanco = (b) => { const n = bonito(b); return /^banco/i.test(n) ? "del " + n : /^asociaci/i.test(n) ? "de la " + n : "de " + n; };
          const cuentaTxt = res.cuentaUsada ? `su cuenta ${delBanco(res.cuentaUsada.banco)} terminada en ${res.cuentaUsada.ult}, registrada en Seguros Reservas`
            : res.cuentaNueva ? `su cuenta ${delBanco(res.cuentaNueva.banco)} terminada en ${res.cuentaNueva.ult} (cuenta nueva que se registró en Seguros Reservas con este reclamo)`
            : "";   // sin cuenta comprobada en el formulario no se le promete al cliente ninguna cuenta
          const pagoTxt = pg.forma === "Cheque" ? " El pago se hará por cheque." : cuentaTxt ? ` El pago se depositará en ${cuentaTxt}.` : "";
          const nota = `Número de solicitud en Seguros Reservas: ${res.numero}.${pagoTxt}`;
          await ref.update({ estado: "Enviado a aseguradora", liquidacion: { numeroAseg: res.numero }, notaAdmin: nota, actualizado: ahora,
            historial: admin.firestore.FieldValue.arrayUnion({ estado: "Enviado a aseguradora", nota, fecha: ahora }), robot: { ...(r.robot || {}), bitacora: BIT.slice(), estado: "enviado", numero: res.numero, fecha: ahora } });
          const nombrePila = String(nomCli).split(" ")[0];
          // Plazo según Reservas: menos de RD$15,000 → 24 a 48 horas laborables; desde RD$15,000 → 5 a 7 días laborables
          const tasaUSD = Number(config.cobros && config.cobros.tasa) || 60;
          const enPesos = Number(totales.DOP || 0) + Number(totales.USD || 0) * tasaUSD;
          const plazo = enPesos < 15000 ? "Reservas responde normalmente en 24 a 48 horas laborables" : "Por el monto, Reservas responde normalmente en 5 a 7 días laborables";
          const cuentaCli = pagoTxt;
          const msgCli = `Hola, ${nombrePila}. Su reclamo de reembolso fue sometido a Seguros Reservas con la solicitud No. ${res.numero} (${totTxt}). ${plazo}; le avisamos en cuanto lo aprueben.${cuentaCli} También puede ver el estado en su portal de GEHCH.`;
          await ntfy(tema, `✅ Reembolso sometido a Reservas · No. ${res.numero}`, `${nomCli} · paciente ${r.paciente && r.paciente.nombre}\n${(r.procedimientos || []).length} servicio(s) · ${totTxt}${res.notaCuenta ? "\n\n🏦 " + res.notaCuenta : res.cuentaUsada ? `\n\n🏦 Depósito en: ${res.cuentaUsada.banco} ••${res.cuentaUsada.ult} (cuenta registrada en Reservas${r.pago && dig(r.pago.numero) ? ", la misma que dio el cliente" : ""})` : r.pago && r.pago.forma === "Cheque" ? "\n\n🏦 Pago por cheque" : r.pago && r.pago.numero ? `\n\n🏦 Depósito en: ${r.pago.banco} ••${dig(r.pago.numero).slice(-4)} (cuenta nueva, quedó registrada en Reservas)` : ""}\n\nMensaje para el cliente (WhatsApp):\n${msgCli}`, { tags: ["white_check_mark"] });
          if (res.fotoAntes) await ntfyFoto(tema, `enviado-${d.id}.png`, res.fotoAntes);   // v16: foto del formulario tal como se envió (prueba de lo que recibió Reservas)
          ok++; console.log(`Reclamo ${d.id}: sometido.`);
        } else {
          await ref.update({ robot: { ...(r.robot || {}), bitacora: BIT.slice(), estado: "dudoso", motivo: res.motivo, fecha: ahora } });
          await ntfy(tema, `⚠️ Reembolso de ${nomCli}: revisar en Reservas`, `El robot pulsó «Enviar» pero no vio el número de solicitud (${res.motivo}).\n\nNO se reintenta para no duplicarlo. Revise en Reservas si entró; si entró, ponga el número en el CRM; si no, sométalo a mano.`, { tags: ["warning"], priority: 4 });
          await ntfyFoto(tema, `dudoso-${d.id}.png`, res.foto); mal++;
        }
      } catch (e) {
        const motivo = e instanceof Alto ? e.message : `error técnico del robot${PASO ? " (paso: " + PASO + ")" : ""}: ` + String(e.message || e).split("\n")[0].slice(0, 200);
        if (e.pulsado) {   // ya se había pulsado «Enviar»: no se sabe si entró → dudoso, sin reintento
          await ref.update({ robot: { ...(r.robot || {}), bitacora: BIT.slice(), estado: "dudoso", motivo, fecha: ahora } }).catch(() => {});
          await ntfy(tema, `⚠️ Reembolso de ${nomCli}: revisar en Reservas`, `El robot pulsó «Enviar» y luego falló (${motivo}).\n\nNO se reintenta para no duplicarlo. Revise en Reservas si entró; si entró, ponga el número en el CRM; si no, sométalo a mano.`, { tags: ["warning"], priority: 4 });
          mal++; continue;
        }
        if (MODO === "real") await ref.update({ robot: { ...(r.robot || {}), bitacora: BIT.slice(), estado: "error", motivo, fecha: ahora, version: VERSION } }).catch(() => {});
        if (e.foto) await ntfyFoto(tema, `error-${d.id}.png`, e.foto);
        await ntfy(tema, `🤖 No sometí el reembolso de ${nomCli}`, `${MODO === "prueba" ? "(Prueba) " : ""}Motivo: ${motivo}${e.estado ? "\n\n" + e.estado : ""}\n\nNo se envió nada a Reservas. El reclamo sigue en «Recibido» en el CRM: corríjalo o sométalo a mano. Si lo corrige en el portal, el robot lo vuelve a intentar solo.${BIT.length ? "\n\n📋 Bitácora (últimos pasos):\n" + BIT.slice(-15).join("\n") : ""}`, { tags: ["robot"], priority: 4 });
        mal++; console.log(`Reclamo ${d.id}: no enviado. Motivo: ${motivoCorto(motivo)}.`);
      }
    }
  } finally { await browser.close(); }
  console.log(`Listo: ${ok} correcto(s), ${mal} con aviso.`);
}
main().catch(e => { console.error("Error:", e.message); process.exit(1); });
