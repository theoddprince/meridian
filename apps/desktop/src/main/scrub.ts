import { homedir, userInfo } from 'node:os'

const home = homedir()
const user = (() => {
  try {
    return userInfo().username
  } catch {
    return ''
  }
})()

/** Removes what could identify the user or their data from a piece of text. */
export function scrub(text: string): string {
  let out = text
  if (home) out = out.split(home).join('~')
  if (user && user.length > 2)
    out = out.replace(new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '<user>')
  return out.replace(/(password|pwd|secret|token|key)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&]+)/gi, '$1$2<redacted>')
}
