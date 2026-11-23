import path from 'node:path'
import { defineConfig } from 'vitest/config'

// The mappings import their entity classes from `../types`, which `subql
// codegen` generates (and git ignores). Tests swap that module for an
// in-memory stub so they run offline, without codegen and without a database.
export default defineConfig({
  plugins: [
    {
      name: 'stub-generated-entity-types',
      enforce: 'pre',
      resolveId(source: string, importer?: string) {
        if (
          source === '../types' &&
          importer &&
          /[\\/]src[\\/]mappings[\\/]/.test(importer)
        ) {
          return path.resolve(__dirname, 'src/__tests__/helpers/typesStub.ts')
        }
        return null
      },
    },
  ],
  test: {
    include: ['src/**/*.test.ts'],
  },
})
