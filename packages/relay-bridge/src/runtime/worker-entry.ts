const handlerUrl = process.argv[2];
if (!handlerUrl || !process.send) process.exit(1);

process.on('disconnect', () => process.exit(0));
const { default: handle } = await import(handlerUrl);
if (typeof handle !== 'function') process.exit(1);

process.on('message', async (message: { id: number; input: unknown }) => {
  try {
    const value: unknown = await handle(message.input);
    process.send?.({ id: message.id, ok: true, value }, error => { if (error) process.exit(1); });
  } catch {
    process.send?.({ id: message.id, ok: false }, error => { if (error) process.exit(1); });
  }
});
process.send({ ready: true });
