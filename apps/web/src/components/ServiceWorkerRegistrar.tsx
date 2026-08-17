'use client';

import { useEffect } from 'react';

/**
 * Registers the service worker that makes the app installable.
 *
 * The worker caches the shell only. Device data is deliberately never cached:
 * a stale "CPU 4%, battery 100%" panel served from disk is worse than an
 * offline notice, because it looks current.
 */
export function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!('serviceWorker' in navigator)) return;
    // A worker registered against a dev server caches half-built assets and
    // then serves them after a rebuild.
    if (process.env.NODE_ENV !== 'production') return;

    const register = () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
        // Registration failing costs installability, not function. The app
        // works normally without it, so this stays silent.
      });
    };

    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }, []);

  return null;
}
