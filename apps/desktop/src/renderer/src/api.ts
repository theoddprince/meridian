import type { EventChannel, EventChannels, InvokeChannel, InvokeChannels } from '@meridian/ipc-contract'

/** Typed IPC call that strips Electron's "Error invoking remote method …" prefix from errors. */
export async function call<C extends InvokeChannel>(
  channel: C,
  ...args: InvokeChannels[C]['args']
): Promise<InvokeChannels[C]['result']> {
  try {
    return await window.meridian.invoke(channel, ...args)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(msg.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ''), { cause: e })
  }
}

export function on<E extends EventChannel>(channel: E, listener: (...args: EventChannels[E]) => void): () => void {
  return window.meridian.on(channel, listener)
}

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
