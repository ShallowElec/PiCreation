import type { ProjectDocument } from '@picreation/core'
import { connectBlocker, sockets, type Offering, type Socket } from '@picreation/kernel/shared/image'
import { useEffect, useState, type MouseEvent, type PointerEvent, type RefObject } from 'react'
import type { Store } from '../../store'

/** An input port of a card: the picture's node and the role it takes there, or its description. */
export interface Port {
  node: string
  role: Socket
}

/**
 * The nodes of `doc` that can feed `port`, pictures and texts alike: the ones picking may connect, which stay bright
 * while the others step back.
 */
export function sourcesFor(doc: ProjectDocument, port: Port, backend: Offering): Set<string> {
  return new Set(Object.keys(doc.nodes).filter((id) => !connectBlocker(doc, id, port.node, port.role, backend)))
}

/**
 * The popover of an input port and the picking it starts. A click on an empty port, or on a connected 参考 port, which
 * takes more, opens its popover; its 从画布选 turns the canvas into a crosshair under a banner, where a left click on a
 * card hands that card to `connect` for the port. Escape or the banner's 取消 puts either away. While picking, a press
 * that pans (another button, Space held, the pan tool) still pans, so the picture to pick can be out of view.
 */
export function usePortPick(store: Store, space: RefObject<boolean>, mayEdit: boolean, connect: (from: string, to: Port) => void) {
  const [open, setOpen] = useState<Port | null>(null)
  const [picking, setPicking] = useState<Port | null>(null)
  useEffect(() => {
    if (!open && !picking) return
    // Before the canvas's own keys, for which Escape would also drop the selection.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(null)
      setPicking(null)
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [open, picking])

  return {
    open,
    picking,
    /** Opens the popover of the port clicked, if it was one that opens one. */
    click(e: MouseEvent) {
      const port = (e.target as Element).closest('[data-port-in]')
      const node = port?.closest('[data-node]')?.getAttribute('data-node')
      const role = sockets.find((r) => r === port?.getAttribute('data-port-in'))
      if (node && role && mayEdit) setOpen({ node, role })
    },
    /**
     * Opens the popover of `port`, as a click on it does where the canvas took the press to pick up the port's line and
     * so hears the click itself.
     */
    show(port: Port) {
      if (mayEdit) setOpen(port)
    },
    /**
     * Takes a press on the canvas: one away from the popover closes it, and while picking, a left press picks the card
     * under it, or on anything but the banner puts picking away. False when the press is the canvas's own to handle.
     */
    press(e: PointerEvent): boolean {
      const over = e.target as Element
      if (open && !over.closest('.port-pop')) setOpen(null)
      if (!picking || e.button !== 0 || space.current || store.state.tool === 'pan') return false
      // The banner's 取消 puts picking away as it is clicked; a press elsewhere on it does nothing.
      if (over.closest('.pick-banner')) return true
      e.preventDefault()
      const id = over.closest('[data-node]')?.getAttribute('data-node')
      if (id && id !== picking.node) connect(id, picking)
      setPicking(null)
      return true
    },
    close: () => setOpen(null),
    /** Starts picking a picture for the port whose popover is open. */
    pick() {
      setPicking(open)
      setOpen(null)
    },
    /** Puts picking away, as Escape does. */
    cancel: () => setPicking(null),
  }
}
