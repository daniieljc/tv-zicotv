'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { setFocus, useFocusable, useFocusedId } from '@/hooks/use-tv-navigation'
import { cn } from '@/lib/utils'
import { ProxyImage } from './proxy-image'
import type { OwnStream, FallbackSource } from '@/lib/types'
import { apiFetch } from '@/lib/http'

interface VideoPlayerProps {
  ownStream: OwnStream | null
  fallbackSources: FallbackSource[]
  thumbnail?: string
  chromeVisible?: boolean
  /** Avisa cuando empieza/deja de reproducirse (la página oculta su ficha grande). */
  onPlayingChange?: (playing: boolean) => void
}

interface Stream {
  embedUrl: string
  hd: boolean
  language: string
  viewers: number
}

type SourceStatus = 'idle' | 'loading' | 'active' | 'error'

/** Servidor (CDN) del reproductor propio, publicado por el player con postMessage. */
interface PlayerServer {
  index: number
  label: string
  premium: boolean
  locked: boolean
  viewers: number | null
}

// Nombre visible de una fuente. Las que no tienen nombre propio (las "manual"
// de los scrapers) se numeran: "Opción 3" se entiende mejor que "manual" x7.
// position = posición de la fuente en la lista completa (1 = la primera).
function getSourceLabel(source: string, position: number): string {
  const labels: Record<string, string> = {
    alpha: 'Alpha', delta: 'Delta', echo: 'Echo', golf: 'Golf', admin: 'Premium'
  }
  const key = source?.toLowerCase() ?? ''
  if (labels[key]) return labels[key]
  if (!key || key === 'manual') return `Opción ${position}`
  return source.charAt(0).toUpperCase() + source.slice(1)
}

function getSourceQuality(source: string): string {
  const quality: Record<string, string> = {
    alpha: 'HD', delta: 'FHD', echo: 'HD', golf: 'SD', admin: '4K'
  }
  return quality[source?.toLowerCase()] ?? 'HD'
}

declare global {
  interface Window {
    /** Puente nativo (MainActivity.TvBridge): un toque en el centro del WebView. */
    ZicoTv?: { tapCenter: () => void }
  }
}

/** El foco se quedó dentro del iframe (tras un toque): vuelve a la página, o el mando deja de mandar aquí. */
function takeFocusBack() {
  const el = document.activeElement
  if (el instanceof HTMLIFrameElement) el.blur()
  window.focus()
}

function isDirectStream(url: string): boolean {
  if (!url) return false
  return /\.(m3u8|mp4|webm|ogg|ts)(\?.*)?$/i.test(url) || url.includes('/proxy?url=')
}

export function VideoPlayer({ ownStream, fallbackSources, thumbnail, chromeVisible = true, onPlayingChange }: VideoPlayerProps) {
  const [hasInteracted, setHasInteracted] = useState(false)
  const [activeUrl, setActiveUrl] = useState<string | null>(null)
  const [activeSource, setActiveSource] = useState<'own' | number | null>(null)
  const [activeStreamIdx, setActiveStreamIdx] = useState(0)
  const [playerLoading, setPlayerLoading] = useState(false)
  const [playerError, setPlayerError] = useState(false)
  const [resolvedSources, setResolvedSources] = useState<Record<number, Stream[]>>({})
  const [sourceStatuses, setSourceStatuses] = useState<Record<string, SourceStatus>>({})
  const [focusedSourceIdx, setFocusedSourceIdx] = useState(0)
  // Servidores del canal oficial. El selector va dentro del iframe del player y
  // el mando no llega ahí (otro origen): el player los publica (?app=1) y aquí se
  // cambian con ↑/↓.
  const [servers, setServers] = useState<PlayerServer[]>([])
  const [activeServer, setActiveServer] = useState(0)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const usableServers = servers.filter((s) => !s.locked)

  const playing = hasInteracted && !!activeUrl && !playerLoading && !playerError
  useEffect(() => {
    onPlayingChange?.(playing)
  }, [playing, onPlayingChange])

  useEffect(() => {
    setServers([])
    setActiveServer(0)
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow) return
      const d = ev.data as { type?: string; active?: number; servers?: PlayerServer[] }
      if (d?.type === 'zt:servers' && Array.isArray(d.servers)) {
        setServers(d.servers)
        setActiveServer(d.active ?? 0)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [activeUrl])

  const switchServer = useCallback((direction: 1 | -1) => {
    if (usableServers.length < 2) return
    const pos = Math.max(0, usableServers.findIndex((s) => s.index === activeServer))
    const next = usableServers[(pos + direction + usableServers.length) % usableServers.length]
    iframeRef.current?.contentWindow?.postMessage({ type: 'zt:set-server', index: next.index }, '*')
    setActiveServer(next.index)
  }, [usableServers, activeServer])
  // Si el foco está en "Volver", OK/←/→ son para ese botón, no para el reproductor.
  const navFocusedId = useFocusedId()
  const backFocused = navFocusedId === 'back-btn'
  // Zona del reproductor como destino de foco (fila 0): desde "Volver" (fila -1)
  // se vuelve aquí con ↓ aunque ya no exista el botón de Play.
  const { ref: areaRef } = useFocusable({ focusKey: 'player-area', row: 0, col: 1 })

  const totalSources = (ownStream ? 1 : 0) + (fallbackSources?.length || 0)
  const externalIframe = activeSource !== null && activeSource !== 'own' && !!activeUrl && !isDirectStream(activeUrl)

  // v1 ya trae los streams resueltos dentro de cada fuente, así que los sembramos
  // directamente (sin pedir /api/streams aparte).
  useEffect(() => {
    const seed: Record<number, Stream[]> = {}
    fallbackSources?.forEach((s, i) => {
      if (s.streams?.length) seed[i] = s.streams
    })
    if (Object.keys(seed).length) setResolvedSources(seed)
  }, [fallbackSources])

  const setStatus = useCallback((key: string, status: SourceStatus) => {
    setSourceStatuses(prev => ({ ...prev, [key]: status }))
  }, [])

  const handleStartStream = async (type: 'own' | number, streamIdx = 0) => {
    setHasInteracted(true)
    setPlayerLoading(true)
    setPlayerError(false)

    if (activeSource !== null) {
      setStatus(activeSource === 'own' ? 'own' : String(activeSource), 'idle')
    }

    try {
      if (type === 'own' && ownStream) {
        const url = ownStream.output_path
        setActiveUrl(url)
        setActiveSource('own')
        setActiveStreamIdx(0)
        setStatus('own', 'active')
      } else if (typeof type === 'number') {
        setStatus(String(type), 'loading')
        let streams = resolvedSources[type]

        if (!streams?.length && fallbackSources?.[type]) {
          // Preferimos los streams inline de v1; si no hubiera, resolvemos por API.
          const inline = fallbackSources[type].streams
          if (inline?.length) {
            streams = inline
          } else {
            const res = await apiFetch(`/streams/${fallbackSources[type].source}/${fallbackSources[type].id}`)
            const data = await res.json()
            streams = data.available ? data.streams : []
          }
          setResolvedSources(prev => ({ ...prev, [type]: streams }))
        }

        if (streams?.length > 0) {
          const idx = Math.min(streamIdx, streams.length - 1)
          setActiveUrl(streams[idx].embedUrl)
          setActiveSource(type)
          setActiveStreamIdx(idx)
          setStatus(String(type), 'active')
        } else {
          setPlayerError(true)
          setStatus(String(type), 'error')
        }
      }
    } catch {
      setPlayerError(true)
      if (type !== 'own') setStatus(String(type), 'error')
    } finally {
      setPlayerLoading(false)
    }
  }

  const handleSwitchStream = (streamIdx: number) => {
    if (activeSource === null || activeSource === 'own') return
    const streams = resolvedSources[activeSource as number]
    if (!streams?.[streamIdx]) return
    setActiveUrl(streams[streamIdx].embedUrl)
    setActiveStreamIdx(streamIdx)
  }

  // Keyboard navigation for TV
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (backFocused) return
      if (!hasInteracted) {
        // Before interaction - navigate sources
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          setFocusedSourceIdx(prev => Math.max(0, prev - 1))
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          setFocusedSourceIdx(prev => Math.min(totalSources - 1, prev + 1))
        } else if (e.key === 'Enter') {
          e.preventDefault()
          const isOwn = ownStream && focusedSourceIdx === 0
          if (isOwn) {
            handleStartStream('own')
          } else {
            const idx = ownStream ? focusedSourceIdx - 1 : focusedSourceIdx
            handleStartStream(idx)
          }
        }
      } else {
        // Reproductor externo (iframe de otro origen): no arranca solo y sus
        // botones no se pueden pulsar con el mando. OK = un toque en el centro.
        if (e.key === 'Enter' && externalIframe && window.ZicoTv) {
          e.preventDefault()
          window.ZicoTv.tapCenter()
          setTimeout(takeFocusBack, 500)
          return
        }
        // After interaction - switch sources/streams
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const direction = e.key === 'ArrowLeft' ? -1 : 1
          const currentIdx = activeSource === 'own' ? 0 : (ownStream ? (activeSource as number) + 1 : activeSource as number)
          const newIdx = Math.max(0, Math.min(totalSources - 1, currentIdx + direction))

          const isOwn = ownStream && newIdx === 0
          if (isOwn) {
            handleStartStream('own')
          } else {
            const idx = ownStream ? newIdx - 1 : newIdx
            handleStartStream(idx)
          }
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          // Canal oficial: ↑/↓ cambian de servidor (CDN).
          if (activeSource === 'own' && usableServers.length > 1) {
            e.preventDefault()
            switchServer(e.key === 'ArrowUp' ? -1 : 1)
            return
          }
          // Switch streams within same source
          if (activeSource !== null && activeSource !== 'own') {
            const streams = resolvedSources[activeSource]
            if (streams && streams.length > 1) {
              e.preventDefault()
              const direction = e.key === 'ArrowUp' ? -1 : 1
              const newIdx = Math.max(0, Math.min(streams.length - 1, activeStreamIdx + direction))
              handleSwitchStream(newIdx)
            }
          }
        }
      }
    }

    // En captura: el reproductor decide antes que la navegación global, que
    // ignora las teclas a las que aquí se les hace preventDefault.
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [hasInteracted, focusedSourceIdx, activeSource, activeStreamIdx, totalSources, ownStream, resolvedSources, backFocused, usableServers.length, switchServer, externalIframe])

  // Si el foco entra en el iframe (un toque, un clic), se devuelve a la página:
  // dentro del iframe las flechas del mando ya no cambiarían de fuente.
  useEffect(() => {
    if (!activeUrl) return
    const onBlur = () => setTimeout(takeFocusBack, 300)
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [activeUrl])

  return (
      <div ref={areaRef} className="absolute inset-0 bg-black">
        {/* Player Area */}
        {!hasInteracted ? (
            <PlayScreen
                thumbnail={thumbnail}
                totalSources={totalSources}
                selectedIdx={focusedSourceIdx}
                selectedLabel={
                  ownStream && focusedSourceIdx === 0
                      ? (ownStream.name || 'Oficial')
                      : getSourceLabel(fallbackSources?.[ownStream ? focusedSourceIdx - 1 : focusedSourceIdx]?.source ?? '', focusedSourceIdx + 1)
                }
                onPlay={() => {
                  const isOwn = ownStream && focusedSourceIdx === 0
                  handleStartStream(isOwn ? 'own' : (ownStream ? focusedSourceIdx - 1 : focusedSourceIdx))
                }}
            />
        ) : playerLoading ? (
            <LoadingScreen />
        ) : playerError ? (
            <ErrorScreen onRetry={() => { setPlayerError(false); setHasInteracted(false) }} />
        ) : activeUrl ? (
            isDirectStream(activeUrl) ? (
                <ClapprPlayer url={activeUrl} poster={thumbnail} />
            ) : (
                <iframe
                    ref={iframeRef}
                    key={activeUrl}
                    src={activeUrl}
                    className="w-full h-full border-0"
                    allowFullScreen
                    allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                    /* Fuentes externas: se permite el reproductor pero se bloquean los
                       popups y la navegación del marco superior (así es como las webs
                       piratas abren anuncios o te sacan de la app). El canal propio es
                       de confianza. Ver también MainActivity.onCreateWindow. */
                    sandbox={activeSource === 'own' ? undefined : 'allow-scripts allow-same-origin allow-presentation allow-forms'}
                />
            )
        ) : null}

        {/* Source Selector - shown when interacted */}
        {hasInteracted && !playerLoading && !playerError && (
            <div className={cn(
                // Por encima de la barra de control del reproductor (abajo del todo).
                'absolute bottom-20 left-8 right-8 rounded-2xl bg-gradient-to-t from-black/85 via-black/60 to-transparent p-6 transition-opacity duration-300',
                !chromeVisible && 'opacity-0 pointer-events-none'
            )}>
              <div className="text-lg font-bold text-white/60 uppercase tracking-widest mb-4">
                Fuentes disponibles
              </div>
              <div className="flex gap-3 overflow-x-auto pb-4 scrollbar-hide">
                {/* Own Stream */}
                {ownStream && (
                    <SourceButton
                        label={ownStream.name || 'Oficial'}
                        quality="HD"
                        isActive={activeSource === 'own'}
                        isLoading={sourceStatuses['own'] === 'loading'}
                        isError={sourceStatuses['own'] === 'error'}
                        subtitle="Canal oficial"
                        onClick={() => handleStartStream('own')}
                    />
                )}

                {/* Fallback Sources */}
                {fallbackSources?.map((source, idx) => {
                  const isActive = activeSource === idx
                  const streams = resolvedSources[idx] ?? []

                  return (
                      <SourceButton
                          key={idx}
                          label={getSourceLabel(source.source, idx + (ownStream ? 2 : 1))}
                          quality={getSourceQuality(source.source)}
                          isActive={isActive}
                          isLoading={sourceStatuses[String(idx)] === 'loading'}
                          isError={sourceStatuses[String(idx)] === 'error'}
                          streamCount={streams.length}
                          activeStreamIdx={isActive ? activeStreamIdx : undefined}
                          onClick={() => handleStartStream(idx)}
                      />
                  )
                })}
              </div>

              {/* Servidores del canal oficial (↑/↓ del mando) */}
              {activeSource === 'own' && usableServers.length > 1 && (
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <span className="mr-2 text-base font-bold uppercase tracking-widest text-white/50">Servidor</span>
                    {usableServers.map((s) => (
                        <span
                            key={s.index}
                            className={cn(
                                'flex items-center gap-2 rounded-lg px-4 py-2 text-base font-medium',
                                s.index === activeServer ? 'border border-primary bg-primary/30 text-white' : 'border border-white/10 bg-white/5 text-white/70'
                            )}
                        >
                          {s.premium && <span className="text-amber-400">★</span>}
                          {s.label}
                          {s.viewers != null && <span className="text-sm text-white/50">{s.viewers}</span>}
                        </span>
                    ))}
                  </div>
              )}

              {/* Una sola línea de ayuda con las teclas del mando (antes había
                  varias que se solapaban entre sí y con la barra del reproductor). */}
              <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-base text-white/60">
                <span><kbd className="rounded bg-white/10 px-2 py-0.5">← →</kbd> Fuente</span>
                {(activeSource === 'own' ? usableServers.length > 1 : activeSource !== null && (resolvedSources[activeSource]?.length ?? 0) > 1) && (
                    <span><kbd className="rounded bg-white/10 px-2 py-0.5">↑ ↓</kbd> {activeSource === 'own' ? 'Servidor' : 'Stream'}</span>
                )}
                {externalIframe && (
                    <span><kbd className="rounded bg-white/10 px-2 py-0.5">OK</kbd> Tocar el reproductor (si no arranca)</span>
                )}
                <span><kbd className="rounded bg-white/10 px-2 py-0.5">Atrás</kbd> Volver</span>
              </div>

              {/* Stream Selector (if multiple streams in active source) */}
              {activeSource !== null && activeSource !== 'own' && (
                  <StreamSelector
                      streams={resolvedSources[activeSource] ?? []}
                      activeIdx={activeStreamIdx}
                      onSelect={handleSwitchStream}
                  />
              )}
            </div>
        )}

        {/* Source Info Overlay */}
        {hasInteracted && activeUrl && !playerLoading && (
            <div className={cn(
                // Arriba a la derecha: a la izquierda está el botón "Volver".
                'absolute top-8 right-8 flex items-center gap-4 transition-opacity duration-300',
                !chromeVisible && 'opacity-0 pointer-events-none'
            )}>
              <div className="flex items-center gap-2 px-4 py-2 bg-black/80 rounded-lg">
            <span className="relative flex h-2.5 w-2.5">
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-primary"></span>
            </span>
                <span className="text-lg font-bold text-white">EN VIVO</span>
              </div>
              <div className="px-4 py-2 bg-black/80 rounded-lg">
            <span className="text-lg text-white font-medium">
              {activeSource === 'own'
                  ? `${ownStream?.name || 'Oficial'}${usableServers.length > 1 ? ` · ${servers.find((s) => s.index === activeServer)?.label ?? ''}` : ''}`
                  : fallbackSources?.[activeSource as number]
                      ? `${getSourceLabel(fallbackSources[activeSource as number].source, (activeSource as number) + (ownStream ? 2 : 1))} - Stream ${activeStreamIdx + 1}`
                      : ''
              }
            </span>
              </div>
            </div>
        )}

      </div>
  )
}

function PlayScreen({ thumbnail, totalSources, selectedIdx, selectedLabel, onPlay }: {
  thumbnail?: string
  totalSources: number
  selectedIdx: number
  selectedLabel: string
  onPlay: () => void
}) {
  const { ref, focused } = useFocusable({ focusKey: 'play-btn', row: 0, col: 0 })

  return (
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        {thumbnail && (
            <ProxyImage src={thumbnail} alt="" className="absolute inset-0 w-full h-full object-cover opacity-20 blur-md" />
        )}
        <div className="absolute inset-0 bg-gradient-radial from-transparent via-black/50 to-black" />
        <div className="relative z-10 flex flex-col items-center">
          <button
              ref={ref}
              onClick={onPlay}
              className={cn(
                  'w-24 h-24 rounded-full bg-primary flex items-center justify-center',
                  'transition-all duration-200',
                  focused && 'scale-110 shadow-[0_0_60px_rgba(230,34,34,0.6)]'
              )}
          >
            <svg className="w-10 h-10 text-white ml-1" fill="currentColor" viewBox="0 0 24 24">
              <path d="M8 5v14l11-7z" />
            </svg>
          </button>
          <div className="mt-6 text-xl font-bold text-white/80 uppercase tracking-widest">
            Ver en vivo
          </div>
          {/* Fuente elegida con ←/→ antes de reproducir (antes cambiaba sin que se viera). */}
          {totalSources > 0 && (
            <div className="mt-5 flex items-center gap-4 rounded-xl bg-black/50 px-5 py-3 text-xl text-white">
              <span className={cn('text-2xl', selectedIdx === 0 ? 'text-white/20' : 'text-white/70')}>‹</span>
              <span className="font-bold">{selectedLabel || 'Fuente'}</span>
              <span className="text-white/50">{selectedIdx + 1} / {totalSources}</span>
              <span className={cn('text-2xl', selectedIdx >= totalSources - 1 ? 'text-white/20' : 'text-white/70')}>›</span>
            </div>
          )}
          {totalSources > 1 && <div className="mt-2 text-base text-white/40">← → para elegir fuente · OK para ver</div>}
        </div>
      </div>
  )
}

function LoadingScreen() {
  return (
      <div className="absolute inset-0 flex flex-col items-center justify-center bg-black">
        <div className="w-12 h-12 border-3 border-muted border-t-primary rounded-full animate-spin" />
        <div className="mt-4 text-lg font-bold text-white/60 uppercase tracking-widest">
          Conectando...
        </div>
      </div>
  )
}

function ErrorScreen({ onRetry }: { onRetry: () => void }) {
  const { ref, focused } = useFocusable({ focusKey: 'retry-btn', row: 0, col: 0, onEnterPress: onRetry })
  // Sin esto el foco seguía en el Play ya desmontado y OK no hacía nada.
  useEffect(() => {
    const t = setTimeout(() => setFocus('retry-btn'), 0)
    return () => clearTimeout(t)
  }, [])

  return (
      <div className="absolute inset-0 flex flex-col items-center justify-center bg-black gap-4">
        <svg className="w-16 h-16 text-primary/50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
        <div className="text-2xl font-bold text-white">Señal no disponible</div>
        <div className="text-lg text-white/50">Prueba con otra fuente</div>
        <button
            ref={ref}
            onClick={onRetry}
            className={cn(
                'mt-4 px-8 py-3 rounded-full bg-primary text-white font-bold uppercase tracking-wide',
                'transition-all duration-200',
                focused && 'scale-105 shadow-[0_0_40px_rgba(230,34,34,0.6)]'
            )}
        >
          Volver
        </button>
      </div>
  )
}

interface SourceButtonProps {
  label: string
  subtitle?: string
  quality: string
  isActive: boolean
  isLoading: boolean
  isError: boolean
  streamCount?: number
  activeStreamIdx?: number
  onClick: () => void
}

function SourceButton({ label, subtitle, quality, isActive, isLoading, isError, streamCount, activeStreamIdx, onClick }: SourceButtonProps) {
  return (
      <button
          onClick={onClick}
          disabled={isLoading || isError}
          className={cn(
              'flex items-center gap-3 px-5 py-3 rounded-xl border-2 transition-all duration-200 min-w-fit',
              'bg-white/5 border-white/10',
              isActive && 'bg-primary/20 border-primary',
              isError && 'opacity-40 cursor-not-allowed',
              !isActive && !isError && 'hover:bg-white/10 hover:border-white/20'
          )}
      >
        <div className={cn(
            'w-9 h-9 rounded-lg flex items-center justify-center',
            isActive ? 'bg-primary' : 'bg-white/10'
        )}>
          {isLoading ? (
              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
          ) : isActive ? (
              <svg className="w-4 h-4 text-white" fill="currentColor" viewBox="0 0 24 24">
                <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z" />
              </svg>
          ) : isError ? (
              <svg className="w-4 h-4 text-white/50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01" />
              </svg>
          ) : (
              <svg className="w-4 h-4 text-white/70" fill="currentColor" viewBox="0 0 24 24">
                <path d="M8 5v14l11-7z" />
              </svg>
          )}
        </div>
        <div className="text-left">
          <div className="text-lg font-semibold text-white">{label}</div>
          <div className="text-sm text-white/50">
            {isActive && streamCount && streamCount > 1
                ? `Stream ${(activeStreamIdx ?? 0) + 1} de ${streamCount}`
                : isError ? 'No disponible' : subtitle ?? 'Señal alternativa'
            }
          </div>
        </div>
        <div className={cn(
            'px-2 py-1 rounded text-xs font-bold',
            isActive ? 'bg-primary text-white' : 'bg-white/10 text-white/50'
        )}>
          {quality}
        </div>
      </button>
  )
}

interface StreamSelectorProps {
  streams: Stream[]
  activeIdx: number
  onSelect: (idx: number) => void
}

function StreamSelector({ streams, activeIdx, onSelect }: StreamSelectorProps) {
  if (streams.length <= 1) return null

  return (
      <div className="mt-4 flex gap-2">
        {streams.map((stream, idx) => (
            <button
                key={idx}
                onClick={() => onSelect(idx)}
                className={cn(
                    'flex items-center gap-2 px-4 py-2 rounded-lg transition-all duration-200',
                    idx === activeIdx
                        ? 'bg-primary/30 border border-primary'
                        : 'bg-white/5 border border-white/10 hover:bg-white/10'
                )}
            >
              <div className={cn(
                  'w-2 h-2 rounded-full',
                  idx === activeIdx ? 'bg-primary' : 'bg-white/30'
              )} />
              <span className="text-base font-medium text-white">Stream {idx + 1}</span>
              {stream.viewers > 0 && (
                  <span className="text-sm text-white/50">{stream.viewers}</span>
              )}
              <span className={cn(
                  'px-1.5 py-0.5 rounded text-xs font-bold',
                  stream.hd ? 'bg-primary/20 text-primary' : 'bg-white/10 text-white/50'
              )}>
            {stream.hd ? 'HD' : 'SD'}
          </span>
            </button>
        ))}
      </div>
  )
}

// Clappr Player Component
function ClapprPlayer({ url, poster }: { url: string; poster?: string }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<any>(null)
  const idRef = useRef(`clappr-${Math.random().toString(36).substr(2, 9)}`)

  useEffect(() => {
    let destroyed = false

    const loadClappr = async () => {
      // Load Clappr if not already loaded
      if (!(window as any).Clappr) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script')
          // Versión fijada: @latest podría romper el reproductor en cualquier momento.
          script.src = 'https://cdn.jsdelivr.net/npm/@clappr/player@0.14.7/dist/clappr.min.js'
          script.onload = () => resolve()
          script.onerror = reject
          document.head.appendChild(script)
        })
      }

      if (destroyed || !containerRef.current) return

      const container = containerRef.current
      const { width, height } = container.getBoundingClientRect()

      playerRef.current = new (window as any).Clappr.Player({
        source: url,
        parentId: `#${idRef.current}`,
        poster: poster || '',
        autoPlay: true,
        width: Math.round(width),
        height: Math.round(height),
        playback: { playInline: true, hlsMinimumDvrSize: 60 },
        mediacontrol: { seekbar: '#e62222', buttons: '#fff' },
      })

      const ro = new ResizeObserver(([entry]) => {
        if (!playerRef.current) return
        const { width: w, height: h } = entry.contentRect
        try {
          playerRef.current.resize({ width: Math.round(w), height: Math.round(h) })
        } catch {}
      })
      ro.observe(container)
      ;(playerRef.current as any)._ro = ro
    }

    loadClappr().catch(console.error)

    return () => {
      destroyed = true
      try { (playerRef.current as any)?._ro?.disconnect() } catch {}
      try { playerRef.current?.destroy() } catch {}
      playerRef.current = null
    }
  }, [url, poster])

  return (
      <div ref={containerRef} className="absolute inset-0 w-full h-full overflow-hidden">
        <div id={idRef.current} className="w-full h-full" />
      </div>
  )
}
