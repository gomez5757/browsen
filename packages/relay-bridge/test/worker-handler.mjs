let count = 0;
export default async function handle(input) {
  if (input === 'loop') {
    await new Promise(resolve => setImmediate(resolve));
    while (true) { /* Simulate a blocked event loop after yielding. */ }
  }
  return ++count;
}
