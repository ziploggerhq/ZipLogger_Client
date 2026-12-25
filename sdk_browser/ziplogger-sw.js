/*
 * ZipLogger push notifications. Serve this file from your own site, at the top level (https://example.com/ziplogger-sw.js),
 * or add importScripts('/ziplogger-sw.js') to the service worker you already have and pass its address to attachEngage:
 * attachEngage(zl, { serviceWorker: '/sw.js' }). Without that option this file is registered and replaces yours.
 */
'use strict'
;(() => {
  const web = (url) => { try { const u = new URL(url, self.location.origin); return u.protocol === 'https:' || u.origin === self.location.origin || (u.protocol === 'http:' && u.hostname === 'localhost') ? u.href : null } catch { return null } }
  // Counting never keeps a notification from showing or opening.
  const tell = (track, what) => { const u = track && web(track); return u ? fetch(`${u}/${what}`, { method: 'POST', mode: 'cors', credentials: 'omit' }).catch(() => {}) : Promise.resolve() }

  self.addEventListener('push', (event) => {
    let d = null
    try { d = event.data && event.data.json() } catch { /* not ours */ }
    if (!d || d.zl !== 1) return
    event.waitUntil(Promise.all([
      self.registration.showNotification(d.title || '', { body: d.body || undefined, icon: (d.icon && web(d.icon)) || undefined, image: (d.image && web(d.image)) || undefined, tag: `zl-${d.id}`, data: { zl: 1, url: d.url, track: d.track } }),
      tell(d.track, 'shown'),
    ]))
  })

  self.addEventListener('notificationclick', (event) => {
    const d = event.notification.data
    if (!d || d.zl !== 1) return
    event.notification.close()
    const url = web(d.url || '/')
    event.waitUntil(Promise.all([
      tell(d.track, 'clicked'),
      (async () => {
        if (!url) return
        const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        const same = open.find((c) => c.url === url)
        if (same) await same.focus(); else await self.clients.openWindow(url)
      })(),
    ]))
  })
})()
