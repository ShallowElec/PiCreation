import { sockets, type Socket } from '@picreation/kernel/shared/image'
import { useEffect, useState, type MouseEvent, type PointerEvent, type RefObject } from 'react'
import * as act from '../../actions'
import type { Store } from '../../store'

/** An input port of a card: the picture's node and the role it takes there, or its description. */
export interface Port {
  node: string
  role: Socket
}

/**
 * The popover of an empty input port and the picking it starts. A click on an empty port opens its popover; its
 * 从画布选 turns the canvas into a crosshair, where a left click on a card connects that card to the port. Escape puts
 * either away. While picking, a press that pans (another button, Space held, the pan tool) still pans, so the picture
 * to pick can be out of view.
 */
export function usePortPick(store: Store, space: RefObject<boolean>, mayEdit: boolean) {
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
    /** Opens the popover of the empty input port clicked, if it was one. */
    click(e: MouseEvent) {
      const port = (e.target as Element).closest('[data-port-in]')
      const node = port?.closest('[data-node]')?.getAttribute('data-node')
      const role = sockets.find((r) => r === port?.getAttribute('data-port-in'))
      if (node && role && mayEdit) setOpen({ node, role })
    },
    /**
     * Takes a press on the canvas: one away from the popover closes it, and while picking, a left press picks the card
     * under it, or on anything else puts picking away. False when the press is the canvas's own to handle.
     */
    press(e: PointerEvent): boolean {
      const over = e.target as Element
      if (open && !over.closest('.port-pop')) setOpen(null)
      if (!picking || e.button !== 0 || space.current || store.state.tool === 'pan') return false
      e.preventDefault()
      const id = over.closest('[data-node]')?.getAttribute('data-node')
      if (id && id !== picking.node) void act.connect(store, id, picking.node, picking.role)
      setPicking(null)
      return true
    },
    close: () => setOpen(null),
    /** Starts picking a picture for the port whose popover is open. */
    pick() {
      setPicking(open)
      setOpen(null)
    },
  }
}
