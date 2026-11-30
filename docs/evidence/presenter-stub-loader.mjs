// Resolve hook: redirect lib/presenter.js to the stub, and lib/card.js only for
// the router-sim graph that opts in with a `?card-spy` query on index.js.
// The hook runs on Node's loader thread, so the opt-in has to travel in the
// module graph (parentURL), not through a main-thread global.
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url.endsWith('/lib/presenter.js')) {
    return { url: new URL('./presenter-stub.mjs', import.meta.url).href, shortCircuit: true };
  }
  if (resolved.url.endsWith('/lib/card.js') && String(context.parentURL || '').includes('card-spy')) {
    return { url: new URL('./card-stub.mjs', import.meta.url).href, shortCircuit: true };
  }
  return resolved;
}
