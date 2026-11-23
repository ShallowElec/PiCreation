import '@picreation/starry/tokens.css'
import './shell.css'
import { StarField } from '@picreation/starry'
import { StrictMode, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'

function Sky() {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!canvas.current) return
    const field = new StarField(canvas.current)
    return () => field.destroy()
  }, [])
  return <canvas ref={canvas} className="sky" />
}

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root element')
createRoot(root).render(
  <StrictMode>
    <Sky />
  </StrictMode>,
)
