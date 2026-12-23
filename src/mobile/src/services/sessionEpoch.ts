/**
 * A session epoch, the same idea as `MemoryApi.assertCurrent` and `ConsentLedgerEpoch`: work that started in one
 * session (one signed-in user, one chat) must never touch the screen of a later one.
 *
 * A boolean "still mounted" flag cannot do this: the effect of the new session sets it back to true, and the answer
 * of the old one, arriving a moment later, finds it true. A ticket remembers WHICH session it belongs to.
 */
export type SessionTicket = {
  readonly epoch: number;
  /** True while the session that handed out this ticket is still the current one. */
  readonly alive: () => boolean;
};

export class SessionEpoch {
  private value = 0;

  get current(): number { return this.value; }

  /** A new session begins (login, logout, another user, unmount): every ticket handed out before is dead. */
  advance(): number { return ++this.value; }

  ticket(): SessionTicket {
    const epoch = this.value;
    return { epoch, alive: () => this.value === epoch };
  }
}
