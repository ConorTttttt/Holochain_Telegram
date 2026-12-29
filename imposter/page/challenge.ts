/** What a page signs to prove its key to the server. It can't be mistaken for anything Holochain signs. */
export const liveChallenge = (network: string, nonce: string) => `imposter live sign-in v1\n${network}\n${nonce}`;
