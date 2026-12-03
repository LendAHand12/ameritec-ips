import path from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// The face page (public/verify/index.html) is outside the React app and loads its files by relative
// path; /app sends the browser there, keeping the query. This does it for the dev and preview
// servers; a production web server in front of the app must do the same.
const redirectFacePage = (req, res, next) => {
  if (req.url !== '/app' && !req.url.startsWith('/app?')) return next()
  res.writeHead(302, { Location: `/verify/index.html${req.url.slice(4)}` })
  res.end()
}
const facePage = {
  name: 'face-page',
  // Braces: a function returned from these hooks is run by Vite as a post hook, and use() returns
  // the middleware stack, itself a function
  configureServer: (server) => { server.middlewares.use(redirectFacePage) },
  configurePreviewServer: (server) => { server.middlewares.use(redirectFacePage) },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), facePage],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:5000',
      '/uploads': 'http://localhost:5000',
      // The face check: its sealed routes, the server's public keys and the face page's session calls
      '/v1': 'http://localhost:5000',
      '/gateway-keys': 'http://localhost:5000',
      '/auth': 'http://localhost:5000',
    },
  },
})
