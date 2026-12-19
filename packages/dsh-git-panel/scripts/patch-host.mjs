#!/usr/bin/env node
/**
 * Patches the installed DSH client bundles so the Git panel can share the Chat
 * View's aside with the host's Session panel.
 *
 * The shipped aside slot is `single`, so only the Session panel can occupy it.
 * The Git panel's old aside design needs the host to provide:
 *
 *   - `conversation.chat.aside` declared as a list, with the Session panel's
 *     registration carrying `id: session-panel` and `order: -10`;
 *   - a `sessionPanelFace` service exposing the Session panel's visibility,
 *     dockability and a `hide()` that closes it without unmounting its probe.
 *
 * Those two host packages are bundled browser code, so this script edits the
 * served bundles in place. The running Host watches their mtime and reloads
 * the browser plugins; a page refresh is enough if that watcher is not active.
 *
 * Usage:
 *   node scripts/patch-host.mjs [--dsh <@deepseek-ai/dsh package directory>]
 *
 * The DSH install is resolved from `--dsh`, then `$DSH_INSTALL_DIR`, then the
 * `dsh` executable on PATH. Backups are written under
 * `$DSH_HOME/backups/dsh-host-patch-<timestamp>` before anything changes.
 * A DSH upgrade replaces these client bundles, so rerun this script after it.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'

const CHAT_RELATIVE = 'node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js'
const PANEL_RELATIVE = 'node_modules/@deepseek-ai/dsh-client-ui-session-panel/lib/client.js'

/** The aside slot's build-time declaration changes from one occupant to a list. */
const CHAT_FROM = '"conversation.chat.aside":{kind:`single`,scope:`session`}'
const CHAT_TO = '"conversation.chat.aside":{kind:`list`,scope:`session`}'

/** The Session panel's list-slot entry needs an identity and its display order. */
const PANEL_REGISTER_FROM = 'register({name:`conversation.chat.aside`,locale:NS,'
const PANEL_REGISTER_TO = 'register({id:`session-panel`,order:-10,name:`conversation.chat.aside`,locale:NS,'

/** The Session panel face needs a way to close itself without unloading its probe. */
const PANEL_HIDE_FROM = 'closeOverlay(sessionId){if(this.overlay.getSnapshot()===sessionId)this.setOverlay(null)}dispose(){'
const PANEL_HIDE_TO = 'closeOverlay(sessionId){if(this.overlay.getSnapshot()===sessionId)this.setOverlay(null)}hide(){this.pinned.set(false);this.setOverlay(null)}dispose(){'

/** Expose visibility, dockability and hide() as the `sessionPanelFace` service. */
const PANEL_FACE_FROM = 'const state=new SessionPanelState;ctx.effect(()=>()=>{state.dispose()},`ui-session-panel: overlay follower and dock probes`);'
const PANEL_FACE_TO = PANEL_FACE_FROM
  + 'const disposeSessionPanelFace=ctx.reflect.provide(`sessionPanelFace`,{visibility:state.visibility,dockable:state.dockable,hide:()=>{state.hide()}});'
  + 'ctx.effect(()=>()=>{disposeSessionPanelFace()},`ui-session-panel: session panel face`);'

/**
 * Read the package directory named by `--dsh`, or find the installed one.
 * @returns {string} absolute path to `@deepseek-ai/dsh`.
 */
function dshInstall() {
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--dsh' && args[index + 1] !== undefined) return resolve(args[index + 1])
    if (arg.startsWith('--dsh=')) return resolve(arg.slice('--dsh='.length))
  }
  if (process.env.DSH_INSTALL_DIR !== undefined && process.env.DSH_INSTALL_DIR !== '') return resolve(process.env.DSH_INSTALL_DIR)
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory === '') continue
    const binary = join(directory, 'dsh')
    if (!existsSync(binary)) continue
    try {
      // <prefix>/bin/dsh -> <prefix>/lib/node_modules/@deepseek-ai/dsh/lib/bin.js
      const root = resolve(dirname(realpathSync(binary)), '..')
      if (existsSync(join(root, CHAT_RELATIVE))) return root
    } catch {
      // A broken PATH entry is not the running install; keep looking.
    }
  }
  throw new Error('cannot find the DSH install; pass --dsh <path to @deepseek-ai/dsh> or set DSH_INSTALL_DIR')
}

/**
 * Apply one textual patch, or leave an already patched bundle alone.
 * @param {string} source - current bundle text.
 * @param {string} from - exact unpatched text.
 * @param {string} to - replacement text.
 * @param {string} label - patch name for error messages.
 * @returns {string} patched or unchanged text.
 */
function patchText(source, from, to, label) {
  if (source.includes(to)) return source
  const count = source.split(from).length - 1
  if (count !== 1) {
    throw new Error(`${label}: expected one unpatched marker, found ${count}; this DSH build changed and the host patch needs updating`)
  }
  return source.replace(from, to)
}

const root = dshInstall()
const chatPath = join(root, CHAT_RELATIVE)
const panelPath = join(root, PANEL_RELATIVE)
for (const file of [chatPath, panelPath]) {
  if (!existsSync(file)) throw new Error(`missing client bundle: ${file}`)
}

const chatBefore = readFileSync(chatPath, 'utf8')
const panelBefore = readFileSync(panelPath, 'utf8')
const chatAfter = patchText(chatBefore, CHAT_FROM, CHAT_TO, 'conversation.chat.aside slot')
let panelAfter = patchText(panelBefore, PANEL_REGISTER_FROM, PANEL_REGISTER_TO, 'Session panel aside registration')
panelAfter = patchText(panelAfter, PANEL_HIDE_FROM, PANEL_HIDE_TO, 'Session panel hide()')
panelAfter = patchText(panelAfter, PANEL_FACE_FROM, PANEL_FACE_TO, 'sessionPanelFace service')

const changed = chatAfter !== chatBefore || panelAfter !== panelBefore
if (!changed) {
  console.log(`host patch already applied: ${root}`)
  process.exit(0)
}

const dshHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
const backup = join(dshHome, 'backups', `dsh-host-patch-${stamp}`)
mkdirSync(backup, { recursive: true })
if (chatAfter !== chatBefore) copyFileSync(chatPath, join(backup, 'dsh-client-ui-chat.client.js'))
if (panelAfter !== panelBefore) copyFileSync(panelPath, join(backup, 'dsh-client-ui-session-panel.client.js'))

if (chatAfter !== chatBefore) writeFileSync(chatPath, chatAfter)
if (panelAfter !== panelBefore) writeFileSync(panelPath, panelAfter)

console.log(`patched DSH install: ${root}`)
console.log(`backup: ${backup}`)
console.log('reload the page if the client plugin watcher does not reload chat and session-panel automatically')
console.log('rerun this script after any DSH upgrade, which replaces the patched client bundles')
