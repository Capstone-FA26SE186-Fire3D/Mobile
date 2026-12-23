const store = new Map();
export const control = {
  fail: null,
  before: null,
  reset() {
    store.clear();
    this.fail = null;
    this.before = null;
  },
};
export async function getItemAsync(key) {
  if (control.before) await control.before('get', key);
  control.fail?.('get', key);
  return store.get(key) ?? null;
}
export async function setItemAsync(key, value) {
  if (control.before) await control.before('set', key);
  control.fail?.('set', key);
  store.set(key, value);
}
export async function deleteItemAsync(key) {
  if (control.before) await control.before('delete', key);
  control.fail?.('delete', key);
  store.delete(key);
}
