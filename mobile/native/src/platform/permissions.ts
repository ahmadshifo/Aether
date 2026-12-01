// Permission dialogs emit inactive -> active on iOS and background -> active on Android.
// Never treat that transition as account loss or cancel the user's Start.
let prompts = 0;
let previous: Promise<unknown> = Promise.resolve();

// True while a permission dialog is open (so the app does not pause itself).
export const permissionPending = () => prompts > 0;

// Runs a permission request and marks it as open meanwhile.
export function duringPermission<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  prompts++;
  const next = previous.catch(() => {}).then(() => {
    if (signal?.aborted) throw Error('cancelled');
    return request();
  }).finally(() => { prompts--; });
  previous = next;
  return next;
}
