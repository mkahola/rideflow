// fetch() that gives up. A request on a weak mobile connection (a motorway
// between towns) can hang for minutes; every lookup that guards itself with a
// "busy" flag would then never run again. The deadline also covers reading
// the body, so res.json() / res.text() cannot hang either.
export function timedFetch(url, init = {}, ms = 20000) {
  const signal = globalThis.AbortSignal?.timeout?.(ms);
  return fetch(url, signal ? { ...init, signal } : init);
}
