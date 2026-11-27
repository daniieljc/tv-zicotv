'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { App } from '@capacitor/app'
import { cn } from '@/lib/utils'

// Botón Atrás (y Salir/Esc) del mando, en toda la app.
//
// Antes, sin oyente propio, Capacitor llevaba Atrás al historial del WebView, y
// "Volver" desde un partido abría la portada como página NUEVA: el historial
// crecía con cada partido y Atrás nunca llegaba a cerrar la app. En un box sin
// botón de inicio había que reiniciarlo para salir.
//
// Ahora: desde cualquier pantalla, Atrás lleva a la portada (sustituyendo la
// entrada, sin apilar); en la portada pregunta "¿Salir de ZicoTV?".

function isHome(pathname: string | null): boolean {
  return !pathname || pathname === '/' || pathname === '/index.html'
}

export function BackHandler() {
  const router = useRouter()
  const pathname = usePathname()
  const [asking, setAsking] = useState(false)
  const askingRef = useRef(false)
  askingRef.current = asking

  const back = useCallback(() => {
    if (askingRef.current) {
      setAsking(false)
      return
    }
    if (isHome(pathname)) setAsking(true)
    else router.replace('/')
  }, [pathname, router])

  // Atrás/Esc tomados por la parte nativa (MainActivity.dispatchKeyEvent, desde la
  // 1.2.9): llama aquí esté donde esté el foco. En la Shield el aviso de Capacitor
  // no llegaba y Atrás no hacía nada.
  useEffect(() => {
    const w = window as Window & { __ztBack?: () => void }
    w.__ztBack = back
    return () => {
      if (w.__ztBack === back) delete w.__ztBack
    }
  }, [back])

  // Botón Atrás nativo (KEYCODE_BACK) por Capacitor: APKs sin lo de arriba.
  useEffect(() => {
    let remove: (() => void) | undefined
    let cancelled = false
    App.addListener('backButton', back)
      .then((h) => {
        if (cancelled) h.remove()
        else remove = () => h.remove()
      })
      .catch(() => {
        /* navegador de escritorio: sin plugin nativo */
      })
    return () => {
      cancelled = true
      remove?.()
    }
  }, [back])

  // Esc / Retroceso: teclados y los mandos cuyo botón "Salir" llega como Esc.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.key !== 'Backspace' && e.key !== 'GoBack') return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.defaultPrevented) return
      e.preventDefault()
      back()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [back])

  if (!asking) return null
  return <ExitDialog onCancel={() => setAsking(false)} />
}

// Flechas y OK por nombre y por código: hay mandos (una Smart TV TCL) cuyo WebView
// no da e.key, y el aviso salía pero no respondía.
const ARROWS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Left', 'Right', 'Up', 'Down'])
const ARROW_CODES = new Set([37, 38, 39, 40, 19, 20, 21, 22])
const isArrow = (e: KeyboardEvent) => ARROWS.has(e.key) || ARROW_CODES.has(e.keyCode)
const isOk = (e: KeyboardEvent) =>
  e.key === 'Enter' || e.key === 'Select' || e.key === 'Accept' || e.keyCode === 13 || e.keyCode === 23 || e.keyCode === 66

function ExitDialog({ onCancel }: { onCancel: () => void }) {
  // 0 = Salir, 1 = Cancelar. Empieza en Cancelar: un OK de más no cierra la app.
  const [choice, setChoice] = useState(1)
  const choiceRef = useRef(choice)
  choiceRef.current = choice
  const buttons = useRef<(HTMLButtonElement | null)[]>([])

  // Foco de verdad en el botón elegido: si el mando manda el OK como clic (y no
  // como tecla), pulsa ese botón.
  useEffect(() => {
    buttons.current[choice]?.focus()
  }, [choice])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // En captura y sin propagar: mientras se pregunta, el resto de la pantalla
      // no recibe las flechas ni el OK.
      if (isArrow(e)) {
        e.preventDefault()
        e.stopPropagation()
        setChoice((c) => (c === 0 ? 1 : 0))
      } else if (isOk(e)) {
        e.preventDefault()
        e.stopPropagation()
        if (choiceRef.current === 0) exitApp()
        else onCancel()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onCancel])

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80">
      <div className="flex flex-col items-center gap-8 rounded-3xl border border-border bg-secondary px-14 py-10">
        <p className="text-3xl font-bold text-foreground">¿Salir de ZicoTV?</p>
        <div className="flex gap-6">
          <DialogButton ref={(el) => { buttons.current[0] = el }} label="Salir" focused={choice === 0} onClick={exitApp} onFocus={() => setChoice(0)} />
          <DialogButton ref={(el) => { buttons.current[1] = el }} label="Cancelar" focused={choice === 1} onClick={onCancel} onFocus={() => setChoice(1)} />
        </div>
      </div>
    </div>
  )
}

function DialogButton({
  ref,
  label,
  focused,
  onClick,
  onFocus,
}: {
  ref: (el: HTMLButtonElement | null) => void
  label: string
  focused: boolean
  onClick: () => void
  onFocus: () => void
}) {
  return (
    <button
      ref={ref}
      onFocus={onFocus}
      onClick={onClick}
      className={cn(
        'min-w-40 rounded-2xl border-4 px-8 py-4 text-2xl font-bold outline-none transition-transform',
        focused ? 'scale-105 border-white bg-primary text-primary-foreground' : 'border-transparent bg-muted text-muted-foreground',
      )}
    >
      {label}
    </button>
  )
}

function exitApp() {
  App.exitApp().catch(() => {
    /* navegador de escritorio */
  })
}
