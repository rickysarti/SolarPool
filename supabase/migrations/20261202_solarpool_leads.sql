-- Leads de los formularios de www.solarpool.com.ar.
-- Los inserta la edge function solarpool-contact. Al cliente NO se le responde
-- nada automáticamente: el único envío es el aviso a rsarti@solarpool.com.ar.
create table if not exists public.solarpool_leads (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  tipo text not null,
  nombre text,
  email text,
  telefono text,
  provincia text,
  localidad text,
  mensaje text,
  campos jsonb not null default '{}'::jsonb,
  pagina_formulario text,
  pagina_anterior text,
  landing text,
  recorrido text[],
  origen text,
  utm jsonb not null default '{}'::jsonb,
  gclid text,
  user_agent text,
  ip text,
  email_enviado boolean not null default false,
  email_error text
);

create index if not exists solarpool_leads_created_at_idx on public.solarpool_leads (created_at desc);
create index if not exists solarpool_leads_email_idx on public.solarpool_leads (email);

alter table public.solarpool_leads enable row level security;

comment on table public.solarpool_leads is 'Leads de los formularios de www.solarpool.com.ar. Los inserta la edge function solarpool-contact. No se le responde nada al cliente: solo se avisa a rsarti@solarpool.com.ar.';
comment on column public.solarpool_leads.recorrido is 'Paths visitados en la sesion, en orden, hasta enviar el formulario.';
comment on column public.solarpool_leads.origen is 'Clasificacion legible del canal de entrada (Google Ads, Google organico, Directo, etc).';

-- Bandejas nuevas del CRM: los leads de SolarPool se centralizan ahí.
alter table public.contact_messages drop constraint if exists contact_messages_bandeja_check;
alter table public.contact_messages add constraint contact_messages_bandeja_check
  check (bandeja = any (array[
    'ventas', 'solarpool_pileta', 'solarpool_cobertores', 'ingenieria',
    'administracion', 'academia', 'rrhh', 'proveedores_arg',
    'proveedores_offshore', 'publicidad'
  ]::text[]));

alter table public.chatbot_wa_contacts drop constraint if exists chatbot_wa_contacts_bandeja_check;
alter table public.chatbot_wa_contacts add constraint chatbot_wa_contacts_bandeja_check
  check (bandeja = any (array[
    'ventas', 'solarpool_pileta', 'solarpool_cobertores', 'ingenieria',
    'administracion', 'academia', 'rrhh', 'proveedores_arg',
    'proveedores_offshore', 'publicidad'
  ]::text[]));

-- Las bandejas de SolarPool usan el mismo funnel comercial que Ventas, así que
-- conservan stage (nuevo, pendiente_presupuesto, calificado, ... cerrado).
create or replace function public.fn_ensure_commercial_lead_stage()
returns trigger
language plpgsql
set search_path to ''
as $function$
begin
  if coalesce(new.bandeja, 'ventas') in ('ventas', 'solarpool_pileta', 'solarpool_cobertores') then
    if new.stage is null then
      new.stage := 'nuevo';
    end if;
  else
    new.stage := null;
  end if;
  return new;
end;
$function$;

-- ── Verificación de los formularios (reemplaza la suma aleatoria) ────────────
-- La suma no protegía nada: la respuesta esperada viajaba en un input oculto de
-- la misma página, así que el bot la leía y la mandaba. Ahora el servidor emite
-- un token firmado (HMAC) con vencimiento y de un solo uso.
create table if not exists public.solarpool_form_config (
  key text primary key,
  value text not null
);
alter table public.solarpool_form_config enable row level security;

insert into public.solarpool_form_config (key, value)
values ('token_secret', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (key) do nothing;

create table if not exists public.solarpool_form_nonces (
  nonce text primary key,
  usado_at timestamptz not null default now()
);
create index if not exists solarpool_form_nonces_usado_at_idx
  on public.solarpool_form_nonces (usado_at);
alter table public.solarpool_form_nonces enable row level security;

comment on table public.solarpool_form_nonces is 'Tokens de formulario ya usados. Impide reenviar el mismo token. Se pueden borrar los de mas de 2 horas.';

-- Para el límite por IP.
create index if not exists solarpool_leads_ip_created_idx
  on public.solarpool_leads (ip, created_at desc);
