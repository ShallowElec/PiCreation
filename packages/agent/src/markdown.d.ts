// Vite, which builds the kernel and runs the tests, turns a file imported with `?raw` into its text.
declare module '*.md?raw' {
  const text: string
  export default text
}
