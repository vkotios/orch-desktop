/**
 * Ask the user to confirm an action. In the desktop app the Tauri dialog plugin replaces
 * `window.confirm` with an async function, so its result must be awaited: the bare call is
 * a Promise, which always counts as true. A dialog that cannot open counts as a refusal.
 */
export async function confirmAction(message: string): Promise<boolean> {
  try {
    return (await window.confirm(message)) === true;
  } catch (error) {
    console.error("The confirmation dialog could not open", error);
    return false;
  }
}
