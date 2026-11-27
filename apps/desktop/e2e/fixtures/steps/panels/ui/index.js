import { createElement } from 'react'

/** A step's panel of the plugin's own, drawn with the app's controls from `kit`. */
export function StepPanel({ settings, onChange, kit }) {
  return createElement(
    kit.Field,
    { label: '插件自己的强度' },
    createElement(kit.Slider, { value: settings.strength, min: 0, max: 1, step: 0.1, onCommit: (strength) => onChange({ strength }) }),
  )
}

export function Broken() {
  throw new Error('this panel always fails')
}
