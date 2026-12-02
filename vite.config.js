import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
    build: {
        rollupOptions: {
            input: { main: 'index.html', anilistCallback: 'anilist-callback.html' }
        }
    },
    plugins: [
        VitePWA({
            registerType: 'autoUpdate',
            injectRegister: 'inline',
            workbox: {
                globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
                globIgnores: ['**/privacy.html'],
                navigateFallbackDenylist: [/^\/privacy(?:\.html|\/)?(?:\?.*)?$/, /^\/anilist-callback(?:\.html)?\/?$/],
                runtimeCaching: [
                    {
                        urlPattern: /^https:\/\/image\.tmdb\.org\/.*/i,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'downloaded-thumbnails-v1',
                        },
                    }
                ],
            },
            manifest: {
                "name": "Theama",
                "short_name": "Theama",
                "description": "Your cloud media, unblocked.",
                "start_url": "/",
                "display": "standalone",
                "background_color": "#10131b",
                "theme_color": "#10131b",
                "orientation": "any",
                "icons": [
                    {
                        "src": "/pwa-icon.png",
                        "sizes": "192x192",
                        "type": "image/png",
                        "purpose": "any maskable"
                    },
                    {
                        "src": "/pwa-icon.png",
                        "sizes": "512x512",
                        "type": "image/png",
                        "purpose": "any maskable"
                    }
                ]
            }
        })
    ]
});
