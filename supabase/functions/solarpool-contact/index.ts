// Formularios de www.solarpool.com.ar (contacto y solicitar-presupuesto).
//
// Reemplaza al viejo endpoint https://api.solarpool.com.ar/near/contact, que le
// mandaba un email de respuesta automática a quien completaba el formulario.
// Acá NO se le contesta nada al cliente. Lo único que se envía es un aviso
// interno a AVISO_TO (rsarti@solarpool.com.ar) con TODOS los datos del
// formulario más el recorrido: desde qué página pidió el presupuesto, por dónde
// entró al sitio y de qué campaña viene.
//
// Además centraliza el lead en el CRM de SolarPower:
//   - public.solarpool_leads   (registro crudo, con atribución completa)
//   - public.contact_messages  (bandeja solarpool_pileta / solarpool_cobertores)
//   - public.crm_leads         (ficha comercial)
//
// El envío usa el SMTP de Amazon SES que ya vive en email_service.config.
// Supabase bloquea el puerto 587, por eso va por el 465 con TLS implícito.
import postgres from "npm:postgres@3.4.5"
import nodemailer from "npm:nodemailer@6.9.16"

const DB_URL = Deno.env.get("SUPABASE_DB_URL")!
const AVISO_TO = Deno.env.get("SOLARPOOL_NOTIFY_TO") ?? "rsarti@solarpool.com.ar"
const CRM_URL = "https://www.solarpower.com.ar"

const sql = postgres(DB_URL, { max: 1, prepare: false })

const ORIGENES_OK = [
  "https://www.solarpool.com.ar",
  "https://solarpool.com.ar",
  "http://localhost:4321",
  "http://localhost:3000",
]

// Etiquetas legibles de los campos de los dos formularios. Lo que no esté acá
// se muestra con el nombre crudo, así nunca se pierde un campo nuevo.
const ETIQUETAS: Record<string, string> = {
  name: "Nombre",
  email: "Email",
  telefono: "Teléfono",
  provincia: "Provincia",
  localidad: "Localidad",
  message: "Mensaje",
  dimensiones: "Dimensiones de la pileta",
  pendiente_techo: "Techo",
  tamano: "¿Qué panel entra en su techo?",
  uso_verano: "¿Utiliza o usará en verano?",
  potencia: "Potencia de la bomba (HP)",
  bomba: "Marca y modelo de la bomba",
  hidromasaje: "¿Tiene hidromasaje?",
  altura: "Altura de los paneles (m)",
  canerias: "Cañerías",
  sombra: "Sombra",
  otros_comentarios: "Datos adicionales",
}

// Orden de salida en el email. El resto va después, en el orden que llegó.
const ORDEN = [
  "name", "email", "telefono", "provincia", "localidad", "message",
  "dimensiones", "pendiente_techo", "tamano", "uso_verano",
  "potencia", "bomba", "hidromasaje", "altura", "canerias", "sombra",
  "otros_comentarios",
]

// Campos de control: no son datos del lead.
const IGNORAR = new Set(["captcha", "hp_expected", "form_token", "empresa_web"])

type Meta = {
  pagina?: string
  referrer?: string
  landing?: string
  landing_query?: string
  recorrido?: string[]
  utm?: Record<string, string>
  gclid?: string
  user_agent?: string
}

type Payload = {
  tipo: "presupuesto" | "contacto"
  campos: Record<string, string>
  meta: Meta
}

function cors(origin: string | null) {
  const permitido = origin && ORIGENES_OK.includes(origin) ? origin : ORIGENES_OK[0]
  return {
    "Access-Control-Allow-Origin": permitido,
    "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
  }
}

function json(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors(origin) },
  })
}

function limpiar(valor: unknown, max: number): string {
  return typeof valor === "string" ? valor.replace(/\s+/g, " ").trim().slice(0, max) : ""
}

function escapar(valor: string): string {
  return valor
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

// ---------------------------------------------------------------- atribución

// Pileta (climatización solar) vs Cobertores, según por dónde anduvo.
const NO_ES_SOLARPOOL: Array<{ palabras: string[]; motivo: string }> = [
  { palabras: ["curriculum", "currículum", "cv adjunto", "busco trabajo", "postul", "enviar mi cv", "mi perfil laboral"], motivo: "CV / empleo" },
  { palabras: ["proveedor", "distribuidor", "mayorista", "fabricante", "importador", "lista de precios mayorista", "representante de la marca"], motivo: "proveedor" },
  { palabras: ["publicidad", "marketing", "posicionamiento", "seo", "agencia", "pauta", "colaboracion comercial", "colaboración comercial"], motivo: "publicidad" },
  { palabras: ["panel fotovoltaico", "paneles fotovoltaicos", "fotovoltaic", "on grid", "off grid", "ongrid", "offgrid", "inyeccion a red", "inyección a red", "factura de luz", "edenor", "edesur", "generacion distribuida", "generación distribuida", "bateria de litio", "batería de litio"], motivo: "consulta de SolarPower" },
  { palabras: ["curso", "capacitacion", "capacitación", "academia", "estudiante"], motivo: "academia" },
]

// Por el formulario de SolarPool no entra solo negocio de SolarPool: tambien
// caen proveedores, CVs, agencias y consultas de paneles que son de SolarPower.
// Esos NO se fuerzan a una bandeja de pileta: se devuelven con bandeja null
// para que el CRM los clasifique por lo que piden, como cualquier otro lead.
// La bandeja se fija solo cuando el pedido es de pileta o de cobertores.
function clasificarBandeja(meta: Meta, campos: Record<string, string>): {
  bandeja: string | null
  producto: string
} {
  // Para descartar que sea de SolarPool manda lo que escribio la persona,
  // no las paginas que miro: todo el sitio habla de piletas.
  const loQuePidio = [campos.message ?? "", campos.otros_comentarios ?? ""].join(" ").toLowerCase()
  for (const { palabras, motivo } of NO_ES_SOLARPOOL) {
    if (palabras.some((p) => loQuePidio.includes(p))) {
      return { bandeja: null, producto: `No es de SolarPool (${motivo})` }
    }
  }

  const rastro = [
    meta.pagina ?? "",
    meta.referrer ?? "",
    meta.landing ?? "",
    meta.landing_query ?? "",
    ...(meta.recorrido ?? []),
    Object.values(meta.utm ?? {}).join(" "),
    loQuePidio,
  ].join(" ").toLowerCase()

  if (rastro.includes("cobertor") || rastro.includes("manta termica") || rastro.includes("manta térmica")) {
    return { bandeja: "solarpool_cobertores", producto: "Cobertores solares térmicos" }
  }
  if (rastro.includes("bomba-de-calor") || rastro.includes("bomba de calor")) {
    return { bandeja: "solarpool_pileta", producto: "Bomba de calor" }
  }
  if (rastro.includes("calefaccion-solar") || rastro.includes("calefacción solar")) {
    return { bandeja: "solarpool_pileta", producto: "Calefacción solar de pileta" }
  }
  return { bandeja: "solarpool_pileta", producto: "Climatización de pileta" }
}

// Canal de entrada legible, para saber de un vistazo si vino de un aviso.
function clasificarOrigen(meta: Meta): string {
  const utm = meta.utm ?? {}
  const fuente = (utm.utm_source ?? "").toLowerCase()
  const medio = (utm.utm_medium ?? "").toLowerCase()
  const campana = utm.utm_campaign ?? ""

  if (meta.gclid) {
    return campana ? `Google Ads · ${campana}` : "Google Ads"
  }
  if (fuente || medio) {
    const partes = [fuente || "sin fuente", medio || "sin medio"]
    if (campana) partes.push(campana)
    return `Campaña · ${partes.join(" / ")}`
  }

  const ref = meta.referrer ?? ""
  if (!ref) return "Directo (sin referente)"
  try {
    const host = new URL(ref).hostname.replace(/^www\./, "")
    if (host.endsWith("solarpool.com.ar")) return "Navegación interna del sitio"
    if (host.includes("google")) return "Google (orgánico)"
    if (host.includes("bing")) return "Bing (orgánico)"
    if (host.includes("facebook") || host.includes("instagram")) return `Redes · ${host}`
    return `Referido · ${host}`
  } catch {
    return "Directo (sin referente)"
  }
}

function soloPath(url: string): string {
  try {
    const u = new URL(url)
    return u.pathname + u.search
  } catch {
    return url
  }
}

// ------------------------------------------------------------------- email

function fila(etiqueta: string, valor: string, destacar = false) {
  const fondo = destacar ? "background:#f0f9ff;" : ""
  return `<tr><td style="${fondo}padding:9px 12px;border-bottom:1px solid #e5edf5;color:#52708c;font-size:13px;width:190px;vertical-align:top">${etiqueta}</td><td style="${fondo}padding:9px 12px;border-bottom:1px solid #e5edf5;color:#0b2234;font-size:15px">${valor}</td></tr>`
}

function tabla(filas: string) {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 22px">${filas}</table>`
}

function titulo(texto: string) {
  return `<h2 style="margin:26px 0 10px;font-size:15px;color:#0369a1;text-transform:uppercase;letter-spacing:.06em">${texto}</h2>`
}

function layout(asunto: string, cuerpo: string) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${escapar(asunto)}</title></head>
<body style="margin:0;background:#eef6fb;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef6fb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:660px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#0b2234;padding:22px 26px">
<span style="font-size:22px;color:#ffffff;letter-spacing:-0.5px">solar</span><span style="font-size:22px;color:#38bdf8;font-weight:bold;letter-spacing:-0.5px">pool</span>
<span style="float:right;color:#9fd4ef;font-size:12px;padding-top:9px">solarpool.com.ar</span>
</td></tr>
<tr><td style="height:4px;background:#38bdf8"></td></tr>
<tr><td style="padding:24px 26px">${cuerpo}</td></tr>
<tr><td style="padding:16px 26px;background:#e3f1f9;color:#52708c;font-size:12px">Aviso automático del formulario web de SolarPool. Al cliente no se le envió ninguna respuesta automática: la primera respuesta la das vos.</td></tr>
</table></td></tr></table></body></html>`
}

function armarEmail(
  p: Payload,
  producto: string,
  bandeja: string | null,
  origen: string,
  id: number,
  cmId: number | null,
) {
  const campos = p.campos
  const claves = [
    ...ORDEN.filter((k) => claveUsable(k, campos)),
    ...Object.keys(campos).filter((k) => !ORDEN.includes(k) && claveUsable(k, campos)),
  ]

  const esPresupuesto = p.tipo === "presupuesto"
  const encabezado = esPresupuesto ? "Nueva solicitud de presupuesto" : "Nuevo mensaje de contacto"

  const filasContacto = [
    fila("Nombre", escapar(campos.name || "—"), true),
    fila("Email", campos.email ? `<a href="mailto:${escapar(campos.email)}" style="color:#0369a1">${escapar(campos.email)}</a>` : "—", true),
    fila("Teléfono", campos.telefono ? `<a href="tel:${escapar(campos.telefono.replace(/[^\d+]/g, ""))}" style="color:#0369a1">${escapar(campos.telefono)}</a>` : "—", true),
    fila("Ubicación", escapar([campos.localidad, campos.provincia].filter(Boolean).join(", ") || "—")),
  ].join("")

  const restantes = claves.filter(
    (k) => !["name", "email", "telefono", "localidad", "provincia"].includes(k),
  )
  const filasFormulario = restantes.length
    ? restantes.map((k) =>
        fila(
          escapar(ETIQUETAS[k] ?? k),
          escapar(campos[k]).replace(/\n/g, "<br>"),
        ),
      ).join("")
    : fila("—", "<em>No completó ningún campo adicional</em>")

  const meta = p.meta ?? {}
  const recorrido = (meta.recorrido ?? []).map(soloPath)
  const utm = meta.utm ?? {}
  const filasOrigen = [
    fila("Pedido desde", escapar(meta.pagina ? soloPath(meta.pagina) : "—"), true),
    fila("Página anterior", escapar(meta.referrer ? (meta.referrer.includes("solarpool.com.ar") ? soloPath(meta.referrer) : meta.referrer) : "— (entró directo al formulario)"), true),
    fila("Entró al sitio por", escapar(meta.landing ? soloPath(meta.landing) + (meta.landing_query || "") : "—"), true),
    fila("Canal", escapar(origen), true),
    fila("Producto detectado", escapar(producto)),
    fila("Bandeja del CRM", escapar(
      bandeja === "solarpool_cobertores" ? "SolarPool · Cobertores"
      : bandeja === "solarpool_pileta"   ? "SolarPool · Pileta"
      : "Sin fijar: lo clasifica el CRM por lo que pide")),
    recorrido.length
      ? fila("Recorrido", recorrido.map((r) => escapar(r)).join(" <span style=\"color:#9ab\">→</span> "))
      : "",
    Object.keys(utm).length
      ? fila("UTM", Object.entries(utm).map(([k, v]) => `${escapar(k)}=<strong>${escapar(v)}</strong>`).join("<br>"))
      : "",
    meta.gclid ? fila("gclid", escapar(meta.gclid)) : "",
  ].join("")

  const cuerpo = `<h1 style="margin:0 0 4px;font-size:23px;color:#0b2234">${encabezado}</h1>
<p style="margin:0 0 4px;color:#52708c;font-size:14px">SolarPool · lead #${id}${cmId ? ` · CRM #${cmId}` : ""} · ${new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}</p>
${titulo("Contacto")}
${tabla(filasContacto)}
${titulo(esPresupuesto ? "Datos del presupuesto" : "Consulta")}
${tabla(filasFormulario)}
${titulo("De dónde llegó")}
${tabla(filasOrigen)}
<a href="${CRM_URL}/admin/crm/leads" style="display:inline-block;background:#0ea5e9;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px">Abrir en el CRM</a>
<p style="margin:18px 0 0;color:#52708c;font-size:13px">Respondiendo este email le contestás directamente a ${escapar(campos.email || "el cliente")}.</p>`

  const textoCampos = claves.map((k) => `${ETIQUETAS[k] ?? k}: ${campos[k]}`).join("\n")
  const texto = [
    `${encabezado} — SolarPool (lead #${id})`,
    "",
    textoCampos,
    "",
    "— De dónde llegó —",
    `Pedido desde: ${meta.pagina ? soloPath(meta.pagina) : "-"}`,
    `Página anterior: ${meta.referrer || "-"}`,
    `Entró al sitio por: ${meta.landing ? soloPath(meta.landing) + (meta.landing_query || "") : "-"}`,
    `Canal: ${origen}`,
    `Producto detectado: ${producto}`,
    recorrido.length ? `Recorrido: ${recorrido.join(" -> ")}` : "",
    Object.keys(utm).length ? `UTM: ${JSON.stringify(utm)}` : "",
    meta.gclid ? `gclid: ${meta.gclid}` : "",
  ].filter(Boolean).join("\n")

  const asunto = esPresupuesto
    ? `SolarPool · Presupuesto ${producto}: ${campos.name || campos.email} (${origen})`
    : `SolarPool · Contacto: ${campos.name || campos.email} (${origen})`

  return { asunto, html: layout(asunto, cuerpo), texto }
}

function claveUsable(k: string, campos: Record<string, string>): boolean {
  return !IGNORAR.has(k) && typeof campos[k] === "string" && campos[k].trim() !== ""
}

async function enviarAviso(asunto: string, html: string, texto: string, responderA: string) {
  const [config] = await sql`
    select smtp_host, smtp_user, smtp_password, smtp_from from email_service.config limit 1`
  if (!config) throw new Error("Falta email_service.config")

  const transporter = nodemailer.createTransport({
    host: config.smtp_host,
    port: 465,
    secure: true,
    auth: { user: config.smtp_user, pass: config.smtp_password },
  })

  await transporter.sendMail({
    from: `"SolarPool Web" <${config.smtp_from}>`,
    to: AVISO_TO,
    replyTo: responderA || undefined,
    subject: asunto,
    html,
    text: texto,
  })
}

// --------------------------------------------------------------- verificacion

// La suma aleatoria no servia: la respuesta esperada viajaba en un input oculto
// de la misma pagina, asi que el bot la leia y la mandaba. Ahora el servidor
// emite un token firmado con HMAC, que vence, que es de un solo uso y cuyo
// secreto nunca sale del servidor. Para el visitante es invisible.
const EDAD_MINIMA_MS = 3_000        // nadie completa un formulario en 3 segundos
const EDAD_MAXIMA_MS = 12 * 60 * 60_000  // 12 h: el token es de un solo uso,
                                        // alargarlo no lo debilita y evita que venza
                                        // con la pagina abierta un rato
const MAX_POR_IP_POR_HORA = 6

let secretoCache: string | null = null

async function secretoToken(): Promise<string> {
  if (secretoCache) return secretoCache
  const [fila] = await sql`
    select value from public.solarpool_form_config where key = 'token_secret' limit 1`
  if (!fila) throw new Error("Falta solarpool_form_config.token_secret")
  secretoCache = fila.value as string
  return secretoCache
}

async function firmar(datos: string): Promise<string> {
  const clave = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(await secretoToken()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const firma = await crypto.subtle.sign("HMAC", clave, new TextEncoder().encode(datos))
  return Array.from(new Uint8Array(firma)).map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function emitirToken(): Promise<string> {
  const ts = Date.now()
  const nonce = crypto.randomUUID()
  const datos = `${ts}.${nonce}`
  return `${datos}.${await firmar(datos)}`
}

// Comparacion en tiempo constante, para no filtrar la firma byte a byte.
function igualSeguro(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let dif = 0
  for (let i = 0; i < a.length; i++) dif |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return dif === 0
}

async function verificarToken(token: string): Promise<{ ok: true } | { ok: false; motivo: string }> {
  const partes = (token || "").split(".")
  if (partes.length !== 3) return { ok: false, motivo: "formato" }
  const [tsTexto, nonce, firma] = partes

  if (!igualSeguro(firma, await firmar(`${tsTexto}.${nonce}`))) {
    return { ok: false, motivo: "firma" }
  }

  const ts = Number(tsTexto)
  if (!Number.isFinite(ts)) return { ok: false, motivo: "ts" }
  const edad = Date.now() - ts
  if (edad < EDAD_MINIMA_MS) return { ok: false, motivo: "demasiado rapido" }
  if (edad > EDAD_MAXIMA_MS) return { ok: false, motivo: "vencido" }

  // Un solo uso: la clave primaria es la que rechaza el reenvio.
  try {
    await sql`insert into public.solarpool_form_nonces (nonce) values (${nonce})`
  } catch {
    return { ok: false, motivo: "reusado" }
  }
  return { ok: true }
}

// ------------------------------------------------------------------ handler

Deno.serve(async (req) => {
  const origin = req.headers.get("origin")

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors(origin) })
  }
  // El formulario pide un token al cargar la pagina.
  if (req.method === "GET") {
    try {
      if (Math.random() < 0.02) {
        sql`delete from public.solarpool_form_nonces where usado_at < now() - interval '24 hours'`
          .catch((err) => console.error("limpieza de nonces:", err))
      }
      return json({ token: await emitirToken() }, 200, origin)
    } catch (err) {
      console.error("no se pudo emitir el token:", err)
      return json({ error: "No se pudo iniciar el formulario." }, 500, origin)
    }
  }
  if (req.method !== "POST") {
    return json({ ok: false, error: "Método no permitido" }, 405, origin)
  }

  let bruto: Record<string, unknown>
  try {
    bruto = await req.json()
  } catch {
    return json({ ok: false, error: "Solicitud inválida." }, 400, origin)
  }

  const tipo = bruto.tipo === "presupuesto" ? "presupuesto" : "contacto"
  const camposBrutos = (bruto.campos ?? {}) as Record<string, unknown>
  const meta = (bruto.meta ?? {}) as Meta

  // Normalizar todos los campos del formulario, sin descartar ninguno.
  const campos: Record<string, string> = {}
  for (const [k, v] of Object.entries(camposBrutos)) {
    if (IGNORAR.has(k)) continue
    const valor = typeof v === "string" ? v.trim().slice(0, 2000) : ""
    if (valor) campos[k] = valor
  }
  campos.email = limpiar(campos.email, 160).toLowerCase()
  campos.name = limpiar(campos.name, 120)
  campos.telefono = limpiar(campos.telefono, 40)

  // Trampa: un campo oculto que una persona nunca ve ni completa. Si viene
  // lleno es un bot. Se responde ok para no ensenarle que lo detectamos.
  if (limpiar(camposBrutos.empresa_web, 200)) {
    console.log("descartado por honeypot:", campos.email)
    return json({ ok: true, id: 0, descartado: true }, 200, origin)
  }

  if (campos.name.length < 2) {
    return json({ ok: false, error: "Ingresá tu nombre." }, 422, origin)
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(campos.email)) {
    return json({ ok: false, error: "Ingresá un email válido." }, 422, origin)
  }

  // Token firmado por el servidor: con vencimiento y de un solo uso.
  const token = limpiar(camposBrutos.form_token, 200)
  const verificado = await verificarToken(token)
  if (!verificado.ok) {
    console.log("token rechazado:", verificado.motivo, campos.email)
    return json({
      ok: false,
      error: verificado.motivo === "demasiado rapido"
        ? "Tomate unos segundos para completar el formulario."
        : "La verificación venció. Recargá la página e intentá de nuevo.",
    }, 422, origin)
  }

  const ipCliente = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null

  // Freno por email: 3 cada 10 minutos.
  const [{ recientes }] = await sql`
    select count(*)::int as recientes from public.solarpool_leads
    where email = ${campos.email} and created_at > now() - interval '10 minutes'`
  if (recientes >= 3) {
    return json({ ok: false, error: "Ya recibimos tu consulta. Te vamos a responder a la brevedad." }, 429, origin)
  }

  // Freno por IP: sin esto, rotar el email alcanzaba para mandar cientos.
  if (ipCliente) {
    const [{ desdeIp }] = await sql`
      select count(*)::int as "desdeIp" from public.solarpool_leads
      where ip = ${ipCliente} and created_at > now() - interval '1 hour'`
    if (desdeIp >= MAX_POR_IP_POR_HORA) {
      console.log("limite por IP:", ipCliente)
      return json({ ok: false, error: "Recibimos varias consultas desde esta conexión. Probá más tarde." }, 429, origin)
    }
  }

  const { bandeja, producto } = clasificarBandeja(meta, campos)
  const origenLegible = clasificarOrigen(meta)
  const ip = ipCliente
  const userAgent = limpiar(meta.user_agent ?? req.headers.get("user-agent"), 400)

  const direccion = [campos.localidad, campos.provincia].filter(Boolean).join(", ") || null
  const mensaje = campos.message
    || campos.otros_comentarios
    || `${tipo === "presupuesto" ? "Solicitud de presupuesto" : "Consulta"} de ${producto} desde ${meta.pagina ? soloPath(meta.pagina) : "solarpool.com.ar"}`

  // Detalle completo del formulario, para que quede en el CRM y no sólo en el email.
  const detalle = Object.entries(campos)
    .map(([k, v]) => `${ETIQUETAS[k] ?? k}: ${v}`)
    .join("\n")
  const notas = [
    detalle,
    "",
    `Producto: ${producto}`,
    `Canal: ${origenLegible}`,
    `Pedido desde: ${meta.pagina ? soloPath(meta.pagina) : "-"}`,
    `Página anterior: ${meta.referrer || "-"}`,
    `Entró por: ${meta.landing ? soloPath(meta.landing) + (meta.landing_query || "") : "-"}`,
    (meta.recorrido ?? []).length ? `Recorrido: ${(meta.recorrido ?? []).map(soloPath).join(" -> ")}` : "",
    meta.gclid ? `gclid: ${meta.gclid}` : "",
  ].filter(Boolean).join("\n")

  let leadId = 0
  let cmId: number | null = null

  try {
    const res = await sql.begin(async (tx) => {
      const [lead] = await tx`
        insert into public.solarpool_leads
          (tipo, nombre, email, telefono, provincia, localidad, mensaje, campos,
           pagina_formulario, pagina_anterior, landing, recorrido, origen, utm, gclid, user_agent, ip)
        values
          (${tipo}, ${campos.name}, ${campos.email}, ${campos.telefono || null},
           ${campos.provincia || null}, ${campos.localidad || null}, ${mensaje},
           ${sql.json(campos)},
           ${meta.pagina ?? null}, ${meta.referrer ?? null},
           ${meta.landing ? (meta.landing + (meta.landing_query ?? "")) : null},
           ${(meta.recorrido ?? []) as string[]},
           ${origenLegible}, ${sql.json(meta.utm ?? {})}, ${meta.gclid ?? null},
           ${userAgent || null}, ${ip})
        returning id`

      const [cm] = await tx`
        insert into public.contact_messages
          (name, email, phone, message, type, status, created_at, updated_at,
           bandeja, bandeja_source, stage, category, subcategory, interest,
           product_interest, address, consent, external_id, last_activity_at)
        values
          (${campos.name}, ${campos.email}, ${campos.telefono || null}, ${mensaje},
           'CONTACT', 'NEW', now(), now(),
           ${bandeja}, ${bandeja ? "form" : "auto"}, 'nuevo',
           ${tipo === "presupuesto" ? "presupuesto" : "contacto"}, ${producto},
           ${tipo === "presupuesto" ? "presupuesto" : "consulta"},
           ${producto}, ${direccion}, true, ${"solarpool:" + lead.id}, now())
        returning id`

      await tx`
        insert into public.crm_leads
          (name, email, phone, status, source, product_category, priority,
           contact_message_id, city, province, address, notes,
           last_interaction_date, last_interaction_type)
        values
          (${campos.name}, ${campos.email}, ${campos.telefono || null}, 'nuevo',
           'solarpool.com.ar', ${bandeja ?? "consulta_web"}, ${tipo === "presupuesto" ? "alta" : "media"},
           ${cm.id}, ${campos.localidad || null}, ${campos.provincia || null},
           ${direccion}, ${notas}, now(), 'formulario_web')`

      return { leadId: lead.id as number, cmId: cm.id as number }
    })
    leadId = res.leadId
    cmId = res.cmId
  } catch (err) {
    console.error("no se pudo guardar el lead:", err)
    // Si falla el guardado igual intentamos avisar: el lead no se pierde.
  }

  const { asunto, html, texto } = armarEmail(
    { tipo, campos, meta },
    producto,
    bandeja,
    origenLegible,
    leadId,
    cmId,
  )

  let enviado = false
  let errorEmail: string | null = null
  try {
    await enviarAviso(asunto, html, texto, campos.email)
    enviado = true
  } catch (err) {
    errorEmail = err instanceof Error ? err.message : String(err)
    console.error("no se pudo enviar el aviso:", err)
  }

  if (leadId) {
    try {
      await sql`
        update public.solarpool_leads
        set email_enviado = ${enviado}, email_error = ${errorEmail}
        where id = ${leadId}`
    } catch (err) {
      console.error("no se pudo marcar el envío:", err)
    }
  }

  if (!leadId && !enviado) {
    return json({ ok: false, error: "No pudimos registrar tu consulta. Probá de nuevo." }, 500, origin)
  }

  return json({ ok: true, id: leadId, bandeja, aviso: enviado }, 200, origin)
})
