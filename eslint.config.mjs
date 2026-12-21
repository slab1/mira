import tseslint from 'typescript-eslint'
export default tseslint.config(
  {
    ignores: [
      'dist/**',
      '**/dist/**',
      'packages/vscode-mira/out/**',
      'node_modules/**',
      '**/node_modules/**',
      '.turbo/**',
      'scripts/**',
      'platforms/**',
      'shared/**',
      'eval-results/**',
      '**/public/**',
      '**/*.d.ts',
      '**/shim/**',
      '*.config.js',
      '*.config.mjs',
      '*.config.ts',
      '**/drizzle.config.ts',
      'fix-vite-bin.js',
      '**/scripts/**',
      '**/e2e/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            '*.ts',
            '*.js',
            '*.tsx',
            'packages/tui/test/*.ts',
            'packages/vscode-mira/test/*.ts',
          ],
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 32,
        },
      },
    },
    rules: {
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'prefer-const': 'warn',
      '@typescript-eslint/no-unused-expressions': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
)
