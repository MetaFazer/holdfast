import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: '#F8F7F4',
        surface: '#FFFFFF',
        border: '#E5E2DC',
        ink: '#161614',
        secondary: '#68665E',
        delivered: '#15803D',
        retrying: '#B45309',
        failing: '#B91C1C',
        action: '#1D4ED8',
      },
      fontFamily: {
        sans: ['var(--font-inter)', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['var(--font-jetbrains-mono)', 'JetBrains Mono', 'ui-monospace', 'monospace'],
      },
    },
  },
  plugins: [],
};

export default config;
