import { useStore } from '../store'
import { useBuilder } from './BuilderTab'

/** Tool tabs keep their state in module stores; forget it when the tab closes. */
useStore.subscribe((s) => {
  const open = new Set(s.tabs.map((t) => t.id))
  const builders = useBuilder.getState().tabs
  if (Object.keys(builders).some((id) => !open.has(id))) {
    useBuilder.setState({ tabs: Object.fromEntries(Object.entries(builders).filter(([id]) => open.has(id))) })
  }
})
