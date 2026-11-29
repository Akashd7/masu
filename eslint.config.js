// SPDX-License-Identifier: GPL-2.0-or-later
// GNOME Shell's own lint rules (tools/eslint.config.js in gnome-shell), applied to Masu.
// Run: npm install && npx eslint .

import {defineConfig} from '@eslint/config-helpers';
import gnome from 'eslint-config-gnome';

export default defineConfig([
    gnome.configs.recommended,
    gnome.configs.jsdoc,
    {
        ignores: ['build', 'dist', 'node_modules'],
    }, {
        rules: {
            camelcase: ['error', {properties: 'never'}],
            'consistent-return': 'error',
            'eqeqeq': ['error', 'smart'],
            'key-spacing': ['error', {mode: 'minimum', beforeColon: false, afterColon: true}],
            'prefer-arrow-callback': 'error',
            'prefer-const': ['error', {destructuring: 'all'}],
            'jsdoc/require-param-description': 'off',
            'jsdoc/require-jsdoc': ['error', {exemptEmptyFunctions: true, publicOnly: {esm: true}}],
        },
    }, {
        files: ['extension/extension.js', 'tests/shot-helper/**'],
        languageOptions: {
            globals: {global: 'readonly'},
        },
    },
]);
