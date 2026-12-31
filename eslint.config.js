import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'local-data/**', '.workbuddy/**'] },
  ...tseslint.configs.recommended,
];
