import { defineConfig } from 'vite'
import preact from '@preact/preset-vite'

// Relative paths, so the build works at username.github.io/<any-repo>/.
export default defineConfig({ base: './', plugins: [preact()] })
