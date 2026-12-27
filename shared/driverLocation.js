export const locationLifetime = 60_000;
export function liveFix(value, now = Date.now()) {
  const age = now - Date.parse(value?.updatedAt);
  return age >= 0 && age < locationLifetime;
}
