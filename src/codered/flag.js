// Only 1/true/on/yes (case-insensitive) enable the emitter. Anything else, including unset, is OFF.
const ENABLED = new Set(['1', 'true', 'on', 'yes']);

export function isCoderedEmitterEnabled(env = process.env) {
  if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'coderedEmitterEnabled')) {
    if (typeof env.coderedEmitterEnabled === 'boolean') return env.coderedEmitterEnabled;
    return ENABLED.has(String(env.coderedEmitterEnabled ?? '').trim().toLowerCase());
  }
  const raw = env && typeof env === 'object'
    ? env.MERDIENZ_CODERED_EMITTER_ENABLED
    : undefined;
  return ENABLED.has(String(raw ?? '').trim().toLowerCase());
}
