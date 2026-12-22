// Vite `?raw` imports: the file's text, used by tests for fixture files.
declare module "*?raw" {
  const text: string;
  export default text;
}
