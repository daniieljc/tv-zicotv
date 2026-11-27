import type { EventsResponse, EventDetailResponse, Event, SportData, FallbackSource, Stream, OwnStream, Channel } from './types'
import auth from './auth'
import { apiFetch } from './http'

// API pública oficial v1. Devuelve los eventos en plano y, en el detalle, las
// fuentes ya resueltas: la propia como página del PLAYER (iframe que firma el
// stream por dentro, sin el 403 del .m3u8 crudo) y las externas con sus streams.

// Acceso SIN anuncios a la URL del player con el código Premium del usuario.
// (Nunca un token embebido en el APK: cualquiera podría extraerlo.)
// app=1: el player no pinta su panel de servidores dentro del iframe (el mando
// no llega ahí); los publica por postMessage y se cambian con ↑/↓.
function withAccess(url: string): string {
  const params = new URLSearchParams({ app: '1' })
  const code = auth.getCode()
  if (code) params.set('code', code)
  return url + (url.includes('?') ? '&' : '?') + params.toString()
}

// ───────── Shapes crudos de v1 ─────────
interface V1Stream {
  stream_no: number
  url: string
  hd?: boolean
  language?: string
  heat_tier?: string
}
interface V1Source {
  source: string
  name?: string
  id?: string | null
  type: string
  url: string
  hd?: boolean
  language?: string
  viewers?: number
  streams?: V1Stream[]
}
interface V1Match {
  id: number
  title: string
  home_team: string | null
  away_team: string | null
  home_team_badge: string | null
  away_team_badge: string | null
  sport_category: string
  league: string
  venue: string | null
  start_time: string
  status: string
  has_stream: boolean
  /** Espectadores totales (propios + externos), como en la web. */
  viewers?: number
  is_sync?: boolean
  thumbnail_url?: string | null
  sources?: V1Source[]
}
interface V1EventsResponse {
  date: string
  total: number
  live: number
  data: V1Match[]
}

function ownViewers(m: V1Match): number {
  const own = (m.sources ?? []).find((s) => s.source === 'own')
  return own?.viewers ?? 0
}

function toEvent(m: V1Match): Event {
  return {
    id: m.id,
    title: m.title,
    league: m.league,
    start_time: m.start_time,
    // Estado real: antes todo lo que no era 'live' pasaba a 'scheduled' y un
    // partido terminado salía como "VER A LAS 21:00".
    status: (['live', 'finished', 'cancelled', 'postponed'].includes(m.status) ? m.status : 'scheduled') as Event['status'],
    sport_category: m.sport_category,
    home_team: m.home_team,
    away_team: m.away_team,
    home_team_badge: m.home_team_badge,
    away_team_badge: m.away_team_badge,
    venue: m.venue,
    thumbnail_url: m.thumbnail_url ?? null,
    has_stream: m.has_stream,
    viewers: m.viewers ?? ownViewers(m),
    is_sync: !!m.is_sync,
  }
}

/** Orden de la web: más espectadores, luego canal sincronizado ([DAZN]…), luego hora. */
export function compareLikeWeb(a: Event, b: Event): number {
  return (
    (b.viewers ?? 0) - (a.viewers ?? 0) ||
    Number(!!b.is_sync) - Number(!!a.is_sync) ||
    new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
  )
}

// Puntuación de "lo más visto": espectadores reales primero; a igualdad, los
// que están EN VIVO y con stream pesan por delante de los programados.
export function eventScore(e: Event): number {
  return (e.viewers ?? 0) * 1000 + (e.status === 'live' ? 100 : 0) + (e.has_stream ? 1 : 0)
}

// Lista: v1 plano → agrupado por deporte → liga (lo que espera la UI de TV).
export async function fetchEvents(): Promise<EventsResponse> {
  const res = await apiFetch('/v1/events')
  if (!res.ok) throw new Error('Failed to fetch events')

  const payload: V1EventsResponse = await res.json()
  const matches = payload.data ?? []

  const bySport: Record<string, SportData> = {}
  for (const m of matches) {
    const sport = m.sport_category || 'Otros'
    const league = m.league || 'Otras ligas'
    if (!bySport[sport]) bySport[sport] = { total_events: 0, leagues_count: 0, leagues: {} }
    const sd = bySport[sport]
    if (!sd.leagues[league]) sd.leagues[league] = []
    sd.leagues[league].push(toEvent(m))
    sd.total_events++
  }
  // Dentro de cada liga: los más vistos primero.
  for (const sd of Object.values(bySport)) {
    sd.leagues_count = Object.keys(sd.leagues).length
    for (const league of Object.keys(sd.leagues)) {
      sd.leagues[league].sort(compareLikeWeb)
    }
  }

  // Deportes ordenados por "calor" (suma de puntuación de sus eventos): los que
  // tienen los eventos más vistos salen primero.
  const sportHeat = (sd: SportData): number =>
    Object.values(sd.leagues).flat().reduce((acc, e) => acc + eventScore(e), 0)
  const available_sports = Object.keys(bySport).sort((a, b) => sportHeat(bySport[b]) - sportHeat(bySport[a]))
  const events_by_sport: Record<string, SportData> = {}
  for (const s of available_sports) events_by_sport[s] = bySport[s]

  return {
    success: true,
    events_by_sport,
    total_events: payload.total ?? matches.length,
    live_events: payload.live ?? matches.filter((m) => m.status === 'live').length,
    available_sports,
  }
}

// Detalle: v1 sources → own_stream (página del player, iframe) + fallback con streams.
export async function fetchEvent(id: number): Promise<EventDetailResponse> {
  const res = await apiFetch(`/v1/events/${id}`)
  if (!res.ok) throw new Error('Failed to fetch event')

  const m: V1Match = (await res.json()).data
  const sources = m.sources ?? []

  // Canal propio → su URL es la PÁGINA del player (iframe), no el .m3u8.
  const own = sources.find((s) => s.source === 'own')
  const own_stream: OwnStream | null = own
    ? { name: own.name || 'Oficial', type: 'iframe', output_path: withAccess(own.url), is_streaming: true }
    : null

  // Resto de fuentes (externas + manuales) con sus streams ya resueltos por v1.
  // Si una fuente no trae streams, usamos su propia URL de embed como único stream.
  const fallback_sources: FallbackSource[] = sources
    .filter((s) => s.source !== 'own')
    .map((s, i) => {
      const streams: Stream[] =
        s.streams && s.streams.length
          ? s.streams.map((st) => ({
              embedUrl: st.url,
              hd: !!st.hd,
              language: st.language || '',
              viewers: 0,
            }))
          : [{ embedUrl: s.url, hd: !!s.hd, language: s.language || '', viewers: 0 }]
      return { id: s.id ?? `${s.source}-${i}`, source: s.source, streams }
    })

  return { success: true, event: toEvent(m), own_stream, fallback_sources }
}

// ───────── Canales 24/7 ─────────
// La lista se pide con el código de activación (POST: no queda en los logs de
// los CDN) y se guarda un minuto, así abrir un canal no la vuelve a pedir.
let channelsCache: { at: number; list: Channel[] } | null = null

export async function fetchChannels(): Promise<Channel[]> {
  if (channelsCache && Date.now() - channelsCache.at < 60_000) return channelsCache.list
  const res = await apiFetch('/v1/channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ code: auth.getCode() ?? '' }),
  })
  if (!res.ok) throw new Error('No se pudieron cargar los canales')
  const list: Channel[] = (await res.json()).data ?? []
  channelsCache = { at: Date.now(), list }
  return list
}

// Un canal como "evento" para la pantalla de reproducción: su player propio y
// ninguna fuente externa.
export async function fetchChannelAsEvent(id: number): Promise<EventDetailResponse> {
  const channel = (await fetchChannels()).find((c) => c.id === id)
  if (!channel) throw new Error('Canal no encontrado')
  return {
    success: true,
    event: {
      id: channel.id,
      title: channel.name,
      league: 'Canal 24/7',
      sport_category: channel.category || 'Canales',
      start_time: new Date().toISOString(),
      status: 'live',
      home_team: null,
      away_team: null,
      home_team_badge: null,
      away_team_badge: null,
      venue: null,
      thumbnail_url: null,
    },
    own_stream: { name: channel.name, type: 'iframe', output_path: withAccess(channel.player_url), is_streaming: channel.is_streaming },
    fallback_sources: [],
  }
}
