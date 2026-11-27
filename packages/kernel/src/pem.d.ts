// Vite, which builds the kernel and runs the tests, turns a file imported with `?raw` into its text.
declare module '*.pem?raw' {
  const text: string
  export default text
}
