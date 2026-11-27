'use client'

import { memo, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useFocusable } from '@/hooks/use-tv-navigation'
import { fetchChannels } from '@/lib/api'
import { cn } from '@/lib/utils'
import type { Channel } from '@/lib/types'

// Sección «Canales» (como /channels en la web): los canales 24/7 en una rejilla
// que se recorre con el mando. Primero los que emiten y tienen gente, luego el
// resto por nombre.

const PER_ROW = 5
/** La fila 0 es la del hero en la portada; los canales empiezan en la 1. */
const FIRST_ROW = 1

export function ChannelsGrid() {
  const [channels, setChannels] = useState<Channel[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    fetchChannels()
      .then((list) => alive && setChannels(list))
      .catch(() => alive && setFailed(true))
    return () => {
      alive = false
    }
  }, [])

  const sorted = useMemo(
    () =>
      [...(channels ?? [])].sort(
        (a, b) =>
          Number(b.is_streaming) - Number(a.is_streaming) ||
          b.viewers - a.viewers ||
          a.name.localeCompare(b.name, 'es'),
      ),
    [channels],
  )

  if (failed) {
    return <p className="px-16 py-24 text-center text-2xl text-muted-foreground">No se pudieron cargar los canales.</p>
  }
  if (!channels) {
    return (
      <div className="flex justify-center py-24">
        <div className="h-14 w-14 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    )
  }

  return (
    <section className="space-y-6 px-4 py-8 md:px-8 lg:px-16">
      <div className="flex items-center gap-3 lg:gap-4">
        <span className="h-6 w-1 rounded-full bg-primary lg:h-10 lg:w-1.5" />
        <h2 className="text-xl font-black tracking-tight text-foreground md:text-2xl lg:text-4xl">Canales</h2>
        <span className="text-sm font-semibold text-muted-foreground lg:text-xl">{channels.length} canales</span>
      </div>
      <div className="grid grid-cols-5 gap-4 lg:gap-6">
        {sorted.map((c, i) => (
          <ChannelCard key={c.id} channel={c} row={FIRST_ROW + Math.floor(i / PER_ROW)} col={i % PER_ROW} />
        ))}
      </div>
    </section>
  )
}

const ChannelCard = memo(function ChannelCard({ channel, row, col }: { channel: Channel; row: number; col: number }) {
  const router = useRouter()
  const open = () => router.push(`/watch/?channel=${channel.id}`)
  const { ref, focused } = useFocusable({ focusKey: `channel-${channel.id}`, row, col, onEnterPress: open })

  return (
    <div
      ref={ref as React.Ref<HTMLDivElement>}
      tabIndex={-1}
      onClick={open}
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 140px' }}
      className={cn(
        'relative flex h-32 cursor-pointer flex-col justify-between rounded-xl border-2 bg-secondary p-4 outline-none transition-transform duration-150 lg:h-40 lg:rounded-2xl lg:border-4 lg:p-5',
        focused ? 'z-20 scale-105 border-primary' : 'border-transparent',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="line-clamp-2 text-lg font-bold leading-tight text-foreground lg:text-2xl">{channel.name}</span>
        {channel.is_premium && <span className="text-xl text-amber-400 lg:text-2xl">★</span>}
      </div>
      <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground lg:text-lg">
        <span className="truncate">{channel.category || 'Canal'}</span>
        {channel.is_streaming ? (
          <span className="flex flex-shrink-0 items-center gap-1.5 font-semibold text-foreground">
            <span className="h-2.5 w-2.5 rounded-full bg-primary" />
            {channel.viewers > 0 ? channel.viewers : 'En vivo'}
          </span>
        ) : (
          <span className="flex-shrink-0">Sin señal</span>
        )}
      </div>
    </div>
  )
})
