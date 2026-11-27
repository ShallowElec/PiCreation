import { createElement, useState } from 'react'
import { label } from './label.js'

/** A count kept with a hook, which a second copy of React in the page would break, and doubled by the plugin's process. */
export function Counter({ api }) {
  const [count, setCount] = useState(0)
  const [doubled, setDoubled] = useState(null)
  const add = () => {
    setCount(count + 1)
    void api.call('double', count + 1).then(setDoubled)
  }
  return createElement(
    'div',
    null,
    createElement('button', { onClick: add }, `${label}（${count}）`),
    doubled !== null && createElement('output', null, `插件进程答：${doubled}`),
  )
}

export function Broken() {
  throw new Error('this component always fails')
}
