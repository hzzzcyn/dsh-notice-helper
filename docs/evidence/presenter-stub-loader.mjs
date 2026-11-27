// Resolve hook: redirect lib/presenter.js to the stub, nothing else.
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url.endsWith('/lib/presenter.js')) {
    return { url: new URL('./presenter-stub.mjs', import.meta.url).href, shortCircuit: true };
  }
  return resolved;
}
