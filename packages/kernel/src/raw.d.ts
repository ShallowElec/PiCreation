// Vite bundles the checked Colab requirements into the kernel as text.
declare module '*.txt?raw' {
  const text: string
  export default text
}
