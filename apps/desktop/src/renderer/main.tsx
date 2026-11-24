import '@picreation/starry/tokens.css'
import './shell.css'
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Canvas } from './canvas/Canvas'
import { View } from './canvas/view'
import { Corners } from './chrome/Corners'
import { connect, type Store } from './store'

function App({ store }: { store: Store }) {
  const [view] = useState(() => new View())
  return (
    <>
      <Canvas store={store} view={view} />
      <Corners store={store} view={view} />
    </>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root element')
const store = await connect()
createRoot(root).render(
  <StrictMode>
    <App store={store} />
  </StrictMode>,
)
