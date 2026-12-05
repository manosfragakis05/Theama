/** @type {import('tailwindcss').Config} */
export default {
  content: ["./*.{html,js}",
    "./pages/**/*.{html,js}",
    "./services/**/*.{html,js}",
    "./metadata/**/*.js",
    "./user-data/**/*.js",
    "./user-addons/**/*.js",
    "./streaming/**/*.{html,js}"],
  theme: {
    extend: {
      colors: {
        slate: {
          950: 'rgb(var(--rgb-canvas) / <alpha-value>)',
          900: 'rgb(var(--rgb-base) / <alpha-value>)',
          800: 'rgb(var(--rgb-surface) / <alpha-value>)',
          700: 'rgb(var(--rgb-border) / <alpha-value>)',
          600: 'rgb(var(--rgb-elevated) / <alpha-value>)',
          500: 'rgb(var(--rgb-text-subtle) / <alpha-value>)',
          400: 'rgb(var(--rgb-text-muted) / <alpha-value>)',
          300: 'rgb(var(--rgb-text-secondary) / <alpha-value>)',
          200: 'rgb(var(--rgb-text-primary) / <alpha-value>)',
          100: 'rgb(var(--rgb-text-primary) / <alpha-value>)',
        },
        blue: {
          700: 'rgb(var(--rgb-accent) / <alpha-value>)',
          600: 'rgb(var(--rgb-accent) / <alpha-value>)',
          500: 'rgb(var(--rgb-accent-hover) / <alpha-value>)',
          400: 'rgb(var(--rgb-accent-soft) / <alpha-value>)',
          300: 'rgb(var(--rgb-accent-soft) / <alpha-value>)',
          200: 'rgb(var(--rgb-accent-soft) / <alpha-value>)',
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif'],
      },
    },
  },
  plugins: [],
}
