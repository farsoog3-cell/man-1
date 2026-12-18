/*
 * Game Brain - multiplayer coordination layer for the browser RTS.
 * One authoritative host per room publishes the canonical world.
 * Firebase Realtime Database is the transport; this file does not replace Firebase.
 */
(function (global) {
  'use strict';
  class GameBrain {
    constructor(options) {
      this.db = options.db;
      this.roomRef = options.roomRef;
      this.role = options.role;
      this.uid = options.uid;
      this.getSnapshot = options.getSnapshot;
      this.applySnapshot = options.applySnapshot;
      this.onCommand = options.onCommand;
      this.status = options.status || function () {};
      this.worldRef = this.roomRef.child('world');
      this.commandsRef = this.roomRef.child('commands');
      this.timer = null;
      this.worldHandler = null;
      this.commandHandler = null;
      this.lastRevision = 0;
      this.seenCommands = new Set();
      this.destroyed = false;
    }
    startHost(intervalMs) {
      if (this.role !== 'host' || this.destroyed) return;
      this.stopTimer();
      const tick = () => {
        if (this.destroyed) return;
        try {
          const snapshot = this.getSnapshot();
          if (!snapshot) return;
          snapshot.brain = { revision: ++this.lastRevision, publishedAt: this.db.ServerValue.TIMESTAMP, authority: this.uid };
          this.worldRef.set(snapshot).catch(e => this.status('World sync error: ' + e.message, true));
        } catch (e) { this.status('World snapshot error: ' + e.message, true); }
      };
      tick();
      this.timer = setInterval(tick, Math.max(100, Number(intervalMs) || 300));
    }
    listenGuestWorld() {
      if (this.role !== 'guest' || this.destroyed) return;
      this.worldHandler = snap => {
        if (!snap.exists()) return;
        const value = snap.val();
        const revision = Number(value && value.brain && value.brain.revision) || 0;
        if (revision && revision <= this.lastRevision) return;
        if (revision) this.lastRevision = revision;
        this.applySnapshot(value);
      };
      this.worldRef.on('value', this.worldHandler, error => this.status('World receive error: ' + error.message, true));
    }
    listenCommands() {
      if (this.role !== 'host' || this.destroyed) return;
      this.commandHandler = snap => {
        const command = snap.val();
        if (!command || command.from === this.uid || this.seenCommands.has(snap.key)) return;
        this.seenCommands.add(snap.key);
        // Bound memory while retaining duplicate protection for recent commands.
        if (this.seenCommands.size > 2000) this.seenCommands.delete(this.seenCommands.values().next().value);
        Promise.resolve().then(() => this.onCommand(command)).catch(e => this.status('Command execution error: ' + e.message, true)).finally(() => {
          snap.ref.remove().catch(e => this.status('Command acknowledgement error: ' + e.message, true));
        });
      };
      this.commandsRef.on('child_added', this.commandHandler, error => this.status('Command receive error: ' + error.message, true));
    }
    sendCommand(command) {
      if (this.destroyed || !command || !this.uid) return Promise.resolve(false);
      return this.commandsRef.push({ ...command, from: this.uid, clientCommandId: this.uid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), at: this.db.ServerValue.TIMESTAMP })
        .then(() => true).catch(e => { this.status('Command sync failed: ' + e.message, true); return false; });
    }
    stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = null; }
    destroy() {
      this.destroyed = true; this.stopTimer();
      if (this.worldHandler) this.worldRef.off('value', this.worldHandler);
      if (this.commandHandler) this.commandsRef.off('child_added', this.commandHandler);
    }
  }
  global.GameBrain = GameBrain;
})(window);
