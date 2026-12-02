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
