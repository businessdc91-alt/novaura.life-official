// Tor-tab content may reach a cloud AI provider only after the user confirms a warning.
// "Don't ask again" is module memory: it ends when Sovereign restarts and is never stored.

let allowed = false;

export const torCloudWarning = (provider) => `This sends the page address and text to ${provider} over your normal connection, not Tor. ${provider} will see what you're reading.`;

/** confirm(provider) -> Promise<{ send: boolean, dontAskAgain: boolean }>; returns a chat `beforeCloud`. */
export function makeTorBeforeCloud(confirm) {
  return async (provider) => {
    if (allowed) return true;
    const answer = await confirm(provider);
    if (!answer?.send) return false;
    if (answer.dontAskAgain) allowed = true;
    return true;
  };
}

export function resetTorCloudConsent() {
  allowed = false;
}
