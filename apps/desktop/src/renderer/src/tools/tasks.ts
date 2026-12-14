import { create } from 'zustand'
import type { TaskProgress } from '@meridian/ipc-contract'
import { on } from '../api'

/** Progress of running tasks, by task id, as the DB worker reports it. */
export const useTasks = create<{ progress: Record<string, TaskProgress> }>()(() => ({ progress: {} }))

on('task:progress', (p) => useTasks.setState((s) => ({ progress: { ...s.progress, [p.taskId]: p } })))

let seq = 0
export const newTaskId = (): string => `task-${Date.now().toString(36)}-${++seq}`

export function clearTask(taskId: string): void {
  useTasks.setState((s) => {
    const progress = { ...s.progress }
    delete progress[taskId]
    return { progress }
  })
}

/** "1,234 of 5,000 rows" style text and a 0–1 fraction when the total is known. */
export function progressText(p: TaskProgress | undefined, unit = 'rows'): { text: string; fraction?: number } {
  if (!p) return { text: 'Starting…' }
  const done = p.done.toLocaleString()
  if (p.total)
    return {
      text: `${p.phase}: ${done} of ${p.total.toLocaleString()} ${unit}`,
      fraction: Math.min(1, p.done / p.total)
    }
  return { text: `${p.phase}: ${done} ${unit}` }
}
