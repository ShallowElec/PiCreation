// Vite, which runs the tests, turns a file imported with `?raw` into its text, so a test can check how sources are laid out.
declare module '*.ts?raw' {
  const text: string
  export default text
}
