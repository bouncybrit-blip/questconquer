import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// The player app and the admin page are separate pages sharing the engine packages
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        admin: fileURLToPath(new URL('./admin.html', import.meta.url)),
        feedback: fileURLToPath(new URL('./feedback.html', import.meta.url)),
        testerSignup: fileURLToPath(new URL('./tester-signup.html', import.meta.url))
      }
    }
  },
  server: { port: 8000 }
});
